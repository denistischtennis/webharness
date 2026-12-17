using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class DockerWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private static readonly TimeSpan InspectCacheTtl = TimeSpan.FromSeconds(10);
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly DockerOptions _config;
    private readonly WorkspaceLocks _locks = new();
    private readonly IdleTracker _idle;
    private readonly Timer? _idleTimer;
    private int _sweepRunning;
    private readonly WorkspaceRegistry _registry;
    private readonly ConcurrentDictionary<Guid, InspectCache> _containerCache = new();
    private readonly ConcurrentDictionary<Guid, InspectCache> _sidecarCache = new();
    private readonly object _verifyGate = new();
    private Task? _verifyTask;
    private string? _imageId;

    public DockerWorkspaceRuntime(DockerOptions config, WorkspaceRegistry registry)
    {
        _config = config;
        _registry = registry;
        _idle = new IdleTracker(config.IdleStop);
        if (config.IdleStop > TimeSpan.Zero)
        {
            var interval = TimeSpan.FromMilliseconds(Math.Clamp(
                config.IdleStop.TotalMilliseconds, 1_000, 60_000));
            _idleTimer = new Timer(
                _ => _ = RunSweepSafelyAsync(),
                null, interval, interval);
        }
    }

    public Task VerifyAsync(CancellationToken cancellationToken)
    {
        Task task;
        lock (_verifyGate)
        {
            _verifyTask ??= VerifyCoreAsync();
            task = _verifyTask;
        }
        return task.WaitAsync(cancellationToken);
    }

    private async Task VerifyCoreAsync()
    {
        try
        {
            await RunDockerAsync(
                ["version", "--format", "{{.Server.Version}}"],
                null, CancellationToken.None);
            _imageId = await FindImageAsync(
                _config.Image, CancellationToken.None);
        }
        catch
        {
            lock (_verifyGate) _verifyTask = null;
            _imageId = null;
            throw;
        }
    }

    public async Task RegisterAsync(
        WorkspaceRegistration registration,
        CancellationToken cancellationToken)
    {
        if (registration.Isolation != "container")
        {
            throw new WorkspaceConflictException(
                "This workspace does not use the container runtime.");
        }
        await VerifyAsync(cancellationToken);
        Invalidate(registration.Id);
        _registry.Register(registration);
        SetAutoStop(registration.Id, registration.AutoStop);
    }

    public void SetAutoStop(Guid workspaceId, bool enabled) =>
        _idle.SetAutoStop(workspaceId, enabled);

    public void Touch(Guid workspaceId) => _idle.Touch(workspaceId);

    public IDisposable Connect(Guid workspaceId, bool passive) =>
        _idle.Connect(workspaceId, passive);

    private async Task RunSweepSafelyAsync()
    {
        if (Interlocked.Exchange(ref _sweepRunning, 1) == 1) return;
        try
        {
            await SweepIdleAsync(CancellationToken.None);
        }
        catch (Exception)
        {
            // Timer callback: never fault the process; the next tick retries.
        }
        finally
        {
            Volatile.Write(ref _sweepRunning, 0);
        }
    }

    public async Task<IReadOnlyList<Guid>> SweepIdleAsync(
        CancellationToken cancellationToken)
    {
        if (_config.IdleStop <= TimeSpan.Zero) return [];
        var stopped = new List<Guid>();
        foreach (var (id, state) in _idle.States)
        {
            if (!_idle.AutoStop(id)) continue;
            if (state.Connections > 0 ||
                DateTimeOffset.UtcNow - state.LastActivity < _config.IdleStop)
            {
                continue;
            }
            if (await RunnerBusyAsync(id, cancellationToken))
            {
                state.LastActivity = DateTimeOffset.UtcNow;
                continue;
            }
            var stoppedNow = await LockAsync(id, async token =>
            {
                var current = _idle.State(id);
                if (!_idle.AutoStop(id) || current.Connections > 0 ||
                    DateTimeOffset.UtcNow - current.LastActivity < _config.IdleStop)
                {
                    return false;
                }
                if (await RunnerBusyAsync(id, token))
                {
                    current.LastActivity = DateTimeOffset.UtcNow;
                    return false;
                }
                await StopLockedAsync(id, token);
                return true;
            }, cancellationToken);
            if (stoppedNow)
            {
                stopped.Add(id);
                _idle.Remove(id);
            }
        }
        return stopped;
    }

    public async Task<WorkspaceStatus> StatusAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        await LockAsync(workspaceId, async token =>
        {
            var container = await InspectAsync(workspaceId, false, token);
            if (container is null) return WorkspaceStatus.Stopped;
            return await IsRunningAsync(workspaceId, container, token)
                ? WorkspaceStatus.Running
                : WorkspaceStatus.Stopped;
        }, cancellationToken);

    public async Task<RuntimeDiagnostic> DiagnosticAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var imageId = await EnsureImageAsync(cancellationToken);
        var harness = _registry.HarnessOf(workspaceId);
        var container = await InspectAsync(workspaceId, false, cancellationToken);
        if (container is null)
        {
            return new RuntimeDiagnostic(
                WorkspaceStatus.Stopped, RunnerStatus.Stopped, null, imageId,
                harness);
        }
        var running = await IsRunningAsync(
            workspaceId, container, cancellationToken);
        var runner = running
            ? await RunnerHealthyAsync(workspaceId, cancellationToken)
                ? RunnerStatus.Ok
                : RunnerStatus.Unavailable
            : RunnerStatus.Stopped;
        return new RuntimeDiagnostic(
            running ? WorkspaceStatus.Running : WorkspaceStatus.Stopped,
            runner,
            container.Config?.Image,
            imageId,
            harness);
    }

    public async Task<WorkspaceStatus> StartAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        _idle.Touch(workspaceId);
        return await LockAsync(
            workspaceId,
            token => StartLockedAsync(workspaceId, token),
            cancellationToken);
    }

    private async Task<WorkspaceStatus> StartLockedAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        Invalidate(workspaceId);
        var imageId = await EnsureImageAsync(cancellationToken);
        var harness = _registry.HarnessOf(workspaceId);
        if (_registry.AccountOf(workspaceId) is not { } accountId)
            throw new WorkspaceConflictException("Workspace is not registered.");
        var name = ContainerName(workspaceId);
        var network = await EnsureNetworkAsync(workspaceId, cancellationToken);
        await EnsureVolumeAsync(workspaceId, cancellationToken);
        var vpn = _registry.VpnOf(workspaceId);
        var killSwitch = vpn?.Enabled ?? false;
        var tunneled = killSwitch && (vpn?.Config.Trim() ?? "").Length > 0;
        var vpnDns = tunneled ? VpnResolver(vpn?.Config) : null;
        var ports = ParsePorts(_registry.PortsOf(workspaceId));
        var envHash = EnvHash(workspaceId, harness);
        var existing = await InspectAsync(workspaceId, true, cancellationToken);
        var existingSidecar = await SidecarAsync(
            workspaceId, true, cancellationToken);
        ContainerInspect? sidecar;
        if (!killSwitch)
        {
            if (existingSidecar is not null)
            {
                // The workspace borrows the sidecar's network namespace. Stop it
                // first so removing that namespace cannot tear down a live workspace.
                if (existing?.State?.Status == "running")
                {
                    await StopContainerAsync(name, cancellationToken);
                    existing.State.Status = "stopped";
                }
                await RemoveStaleSidecarAsync(
                    workspaceId, existingSidecar, cancellationToken);
            }
            sidecar = null;
        }
        else
        {
            var reusable = existingSidecar is null
                ? null
                : await ReusableSidecarAsync(
                    workspaceId, existingSidecar, imageId, tunneled, ports,
                    vpnDns, cancellationToken);
            if (reusable is null)
            {
                if (existing is not null)
                {
                    if (existing.State?.Status == "running")
                        await StopContainerAsync(name, cancellationToken);
                    await RemoveContainerAsync(name, cancellationToken);
                    Invalidate(workspaceId);
                    existing = null;
                }
                sidecar = await CreateSidecarAsync(
                    workspaceId, imageId, harness, accountId, network, ports,
                    tunneled, vpnDns, existingSidecar, cancellationToken);
            }
            else
            {
                sidecar = reusable;
            }
        }
        var attach = sidecar is null ? network : $"container:{sidecar.Id}";
        var volumes = Volumes(workspaceId, accountId);
        IReadOnlyList<string> containerPorts = sidecar is null ? ports : [];
        if (existing is not null)
        {
            if (MatchesConfig(
                    existing, imageId, attach, harness, accountId, envHash,
                    volumes, containerPorts))
            {
                if (existing.State?.Status != "running")
                {
                    await StartContainerAsync(name, cancellationToken);
                    Invalidate(workspaceId);
                }
                if (vpnDns is not null)
                    await WriteResolverAsync(name, vpnDns, cancellationToken);
                return WorkspaceStatus.Running;
            }
            if (existing.State?.Status == "running")
                await StopContainerAsync(name, cancellationToken);
            await RemoveContainerAsync(name, cancellationToken);
            Invalidate(workspaceId);
        }
        await CreateContainerAsync(
            new CreateContainerArgs(
                name,
                workspaceId,
                imageId,
                ContainerLabels(workspaceId, imageId, harness, accountId, envHash),
                attach,
                volumes,
                containerPorts,
                ContainerEnv(workspaceId, harness),
                _config.ShmMb,
                _config.CapAdd,
                _config.Devices,
                _config.User,
                null,
                null,
                _config.SecurityOpts,
                _config.Memory,
                _config.Cpus,
                _config.PidsLimit),
            cancellationToken);
        await StartContainerAsync(name, cancellationToken);
        Invalidate(workspaceId);
        if (vpnDns is not null)
            await WriteResolverAsync(name, vpnDns, cancellationToken);
        return WorkspaceStatus.Running;
    }

    private string? VpnResolver(string? config)
    {
        if (_config.VpnDns is not null) return _config.VpnDns;
        var match = VpnDnsPattern().Match(config ?? "");
        var address = match.Success ? match.Groups[1].Value : null;
        return address is not null && IPAddress.TryParse(address, out var parsed) &&
               parsed.AddressFamily == AddressFamily.InterNetwork
            ? address
            : null;
    }

    private async Task<ContainerInspect?> ReusableSidecarAsync(
        Guid workspaceId,
        ContainerInspect existing,
        string imageId,
        bool tunneled,
        IReadOnlyList<string> ports,
        string? vpnDns,
        CancellationToken cancellationToken)
    {
        var expected = await SidecarHashAsync(
            workspaceId, imageId, tunneled, ports, vpnDns, cancellationToken);
        if (LabelOf(existing.Config?.Labels, "wh.vpnhash") != expected ||
            existing.State?.Status == "removing")
        {
            return null;
        }
        if (existing.State?.Status != "running")
            await StartContainerAsync(SidecarName(workspaceId), cancellationToken);
        return existing;
    }

    private async Task<string> SidecarHashAsync(
        Guid workspaceId,
        string imageId,
        bool tunneled,
        IReadOnlyList<string> ports,
        string? vpnDns,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        var pins = await GatewayAddressesAsync(true, cancellationToken);
        var material = string.Join('\n', new[]
        {
            imageId,
            tunneled ? "on" : "off",
            vpn?.Config ?? "",
            vpn?.Auth ?? "",
            _config.VpnLanSubnets,
            _config.ModelGatewayUrl ?? "",
            vpnDns ?? "",
            string.Join(',', pins),
        }.Concat(ports));
        return Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(material)))[..16];
    }

    private async Task<IReadOnlyList<string>> GatewayAddressesAsync(
        bool requireIpv4,
        CancellationToken cancellationToken)
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return [];
        var host = new Uri(_config.ModelGatewayUrl).Host.Trim('[', ']');
        if (IPAddress.TryParse(host, out var address))
        {
            if (address.AddressFamily == AddressFamily.InterNetwork) return [host];
            if (requireIpv4)
            {
                throw new WorkspaceConflictException(
                    "VPN workspaces require an IPv4 model gateway address.");
            }
            return [];
        }
        string[] addresses;
        try
        {
            addresses = (await Dns.GetHostAddressesAsync(host, cancellationToken))
                .Where(entry => entry.AddressFamily == AddressFamily.InterNetwork)
                .Select(entry => entry.ToString())
                .Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal)
                .ToArray();
        }
        catch (SocketException)
        {
            addresses = [];
        }
        if (requireIpv4 && addresses.Length == 0)
        {
            throw new WorkspaceConflictException(
                "VPN workspaces require an IPv4 model gateway address.");
        }
        return addresses;
    }

    private async Task<ContainerInspect> CreateSidecarAsync(
        Guid workspaceId,
        string imageId,
        string harness,
        Guid accountId,
        string network,
        IReadOnlyList<string> ports,
        bool tunneled,
        string? vpnDns,
        ContainerInspect? existing,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        if (tunneled && vpn is null)
            throw new WorkspaceConflictException("Workspace VPN is not registered.");
        var name = SidecarName(workspaceId);
        if (existing is not null)
        {
            if (existing.State?.Status == "running")
                await StopContainerAsync(name, cancellationToken);
            await RemoveContainerAsync(name, cancellationToken);
        }
        var pins = await GatewayAddressesAsync(true, cancellationToken);
        var labels = new List<string>(ObjectLabels(workspaceId))
        {
            $"wh.image={imageId}",
            $"wh.harness={harness}",
            $"wh.account={accountId:D}",
            "wh.role=vpn",
            $"wh.vpnhash={await SidecarHashAsync(
                workspaceId, imageId, tunneled, ports, vpnDns, cancellationToken)}",
        };
        await CreateContainerAsync(
            new CreateContainerArgs(
                name,
                workspaceId,
                imageId,
                labels,
                network,
                [],
                ports,
                new Dictionary<string, string>
                {
                    ["WH_VPN_PIN"] = string.Join(',', pins),
                    ["WH_VPN_DNS"] = vpnDns ?? "",
                    ["WH_VPN_MODE"] = tunneled ? "on" : "off",
                    ["WH_VPN_LAN_SUBNETS"] = _config.VpnLanSubnets,
                },
                64,
                ["NET_ADMIN"],
                ["/dev/net/tun"],
                "0:0",
                RuntimePaths.AppDir + "/src/runner/vpn-ctl.sh",
                null,
                ["no-new-privileges=true"],
                null,
                null,
                _config.PidsLimit),
            cancellationToken);
        try
        {
            if (tunneled)
            {
                var auth = vpn?.Auth.Trim() ?? "";
                await CopyIntoAsync(
                    name,
                    "/etc/wh-vpn/config.ovpn",
                    VpnConfig(
                        vpn?.Config ?? "",
                        auth.Length > 0 ? "/etc/wh-vpn/auth.txt" : null,
                        tcpFallback: false),
                    cancellationToken);
                await CopyIntoAsync(
                    name,
                    "/etc/wh-vpn/auth.txt",
                    VpnAuthFile(auth),
                    cancellationToken);
            }
            await StartContainerAsync(name, cancellationToken);
        }
        catch
        {
            // A half-created sidecar carries the matching vpnhash label and would
            // be reused without its config; remove it so the next start recreates.
            try
            {
                await RemoveContainerAsync(name, CancellationToken.None);
            }
            catch
            {
                // Best effort: the original failure is the one to surface.
            }
            throw;
        }
        var created = await SidecarAsync(workspaceId, true, cancellationToken);
        return created ?? throw new DockerCommandException();
    }

    private async Task RemoveStaleSidecarAsync(
        Guid workspaceId,
        ContainerInspect? existing,
        CancellationToken cancellationToken)
    {
        var sidecar = existing ?? await SidecarAsync(
            workspaceId, true, cancellationToken);
        if (sidecar is null) return;
        if (sidecar.State?.Status == "running")
            await StopContainerAsync(SidecarName(workspaceId), cancellationToken);
        await RemoveContainerAsync(SidecarName(workspaceId), cancellationToken);
        _sidecarCache.TryRemove(workspaceId, out _);
    }

    private async Task EnsureVolumeAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var name = VolumeName(workspaceId);
        var existing = await LookupVolumeAsync(name, cancellationToken);
        if (existing is null)
        {
            await RunDockerAsync(
                ["volume", "create",
                    .. ObjectLabels(workspaceId).SelectMany(
                        label => new[] { "--label", label }),
                    name],
                null, cancellationToken);
            return;
        }
        AssertOwned("volume", workspaceId, existing.Labels);
    }

    private async Task<string> EnsureNetworkAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var name = NetworkName(workspaceId);
        var existing = await LookupNetworkAsync(name, cancellationToken);
        if (existing is null)
        {
            await RunDockerAsync(
                ["network", "create", "--driver", "bridge", "--ipv6=false",
                    .. ObjectLabels(workspaceId).SelectMany(
                        label => new[] { "--label", label }),
                    name],
                null, cancellationToken);
            return name;
        }
        AssertOwned("network", workspaceId, existing.Labels);
        if (existing.Driver != "bridge")
            throw new WorkspaceConflictException(
                $"The network {name} is not a bridge network.");
        return name;
    }

    private List<string> Volumes(Guid workspaceId, Guid accountId)
    {
        var volumes = new List<string>
        {
            $"{VolumeName(workspaceId)}:{RuntimePaths.Home}",
        };
        var root = _config.ToolArchivesRoot;
        if (root is not null)
        {
            var source = Path.Combine(root, accountId.ToString("D"));
            if (Directory.Exists(source))
                volumes.Add($"{source}:{RuntimePaths.ToolArchives}:ro");
        }
        return volumes;
    }

    private string EnvHash(Guid workspaceId, string harness)
    {
        var material = string.Join('\n',
            new[] { harness }.Concat(GatewayValues(workspaceId)));
        return Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(material)))[..16];
    }

    private Dictionary<string, string> ContainerEnv(Guid workspaceId, string harness)
    {
        var env = new Dictionary<string, string>
        {
            ["WH_HARNESS"] = harness,
            ["WH_ISOLATION"] = "container",
        };
        // Mirror GatewayValues: without a configured gateway URL *and* secret, set
        // neither entry — a key HMACed with "" would be publicly computable.
        if (_config.ModelGatewayUrl is { Length: > 0 } url &&
            _config.ModelGatewaySecret is { Length: > 0 })
        {
            env["WH_MODEL_GATEWAY_URL"] = url;
            env["WH_MODEL_GATEWAY_KEY"] = WorkspaceGatewayKey(workspaceId);
        }
        return env;
    }

    private IReadOnlyList<string> GatewayValues(Guid workspaceId)
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return [];
        return
        [
            $"WH_MODEL_GATEWAY_URL={_config.ModelGatewayUrl}",
            $"WH_MODEL_GATEWAY_KEY={WorkspaceGatewayKey(workspaceId)}",
        ];
    }

    private string WorkspaceGatewayKey(Guid workspaceId)
    {
        using var hmac = new HMACSHA256(
            Encoding.UTF8.GetBytes(_config.ModelGatewaySecret ?? ""));
        var digest = hmac.ComputeHash(
            Encoding.UTF8.GetBytes(workspaceId.ToString("D")));
        return $"wh_{workspaceId:D}_{Base64Url(digest)}";
    }

    public async Task WaitUntilReadyAsync(
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
        while (DateTimeOffset.UtcNow < deadline)
        {
            try
            {
                var handle = await RequireRunningAsync(
                    workspaceId, cancellationToken);
                var response = await ExecCaptureAsync(
                    handle,
                    ["node", "--experimental-strip-types", RuntimePaths.Bridge,
                        "GET", "session", workspaceId.ToString("D"),
                        sessionId.ToString("D")],
                    "{}\n", cancellationToken);
                if (response.ExitCode == 0)
                {
                    var newline = Array.IndexOf(response.Stdout, (byte)'\n');
                    if (newline >= 0)
                    {
                        using var head = JsonDocument.Parse(
                            response.Stdout.AsMemory(0, newline));
                        if (head.RootElement.TryGetProperty("status", out var status) &&
                            status.GetInt32() == 200)
                        {
                            using var body = JsonDocument.Parse(
                                response.Stdout.AsMemory(newline + 1));
                            if (body.RootElement.TryGetProperty("status", out var snapshot) &&
                                snapshot.GetString() != "interrupted")
                            {
                                return;
                            }
                        }
                    }
                }
            }
            catch (Exception exception) when (
                exception is WorkspaceConflictException or
                    CommandFailedException or JsonException or
                    InvalidOperationException or
                    DockerUnavailableException or
                    DockerCommandException or
                    IOException)
            {
                // Container and runner startup are eventually consistent; a
                // timeout inside ExecCaptureAsync surfaces as DockerUnavailable.
            }
            await Task.Delay(200, cancellationToken);
        }
        throw new WorkspaceConflictException(
            "The workspace runner did not become ready.");
    }

    public async Task WaitUntilRunnerReadyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
        while (DateTimeOffset.UtcNow < deadline)
        {
            if (await RunnerHealthyAsync(workspaceId, cancellationToken)) return;
            await Task.Delay(200, cancellationToken);
        }
        throw new WorkspaceConflictException(
            "The workspace runner did not become ready.");
    }

    public async Task<WorkspaceStatus> StopAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        _idle.Touch(workspaceId);
        return await LockAsync(
            workspaceId,
            token => StopLockedAsync(workspaceId, token),
            cancellationToken);
    }

    private async Task<WorkspaceStatus> StopLockedAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        Invalidate(workspaceId);
        var container = await InspectAsync(workspaceId, true, cancellationToken);
        if (container?.State?.Status == "running")
            await StopContainerAsync(ContainerName(workspaceId), cancellationToken);
        var sidecar = await SidecarAsync(workspaceId, true, cancellationToken);
        if (sidecar?.State?.Status == "running")
            await StopContainerAsync(SidecarName(workspaceId), cancellationToken);
        Invalidate(workspaceId);
        return WorkspaceStatus.Stopped;
    }

    public async Task DeleteAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        await LockAsync(workspaceId, async token =>
        {
            Invalidate(workspaceId);
            var container = await InspectAsync(workspaceId, true, token);
            if (container is not null)
                await RemoveContainerAsync(ContainerName(workspaceId), token);
            var sidecar = await SidecarAsync(workspaceId, true, token);
            if (sidecar is not null)
                await RemoveContainerAsync(SidecarName(workspaceId), token);
            var volume = await LookupVolumeAsync(
                VolumeName(workspaceId), token);
            if (volume is not null)
            {
                AssertOwned("volume", workspaceId, volume.Labels);
                await RunDockerAsync(
                    ["volume", "remove", VolumeName(workspaceId)],
                    null, token);
            }
            var network = await LookupNetworkAsync(
                NetworkName(workspaceId), token);
            if (network is not null)
            {
                AssertOwned("network", workspaceId, network.Labels);
                await RunDockerAsync(
                    ["network", "remove", NetworkName(workspaceId)],
                    null, token);
            }
            _idle.Remove(workspaceId);
            _registry.Remove(workspaceId);
            Invalidate(workspaceId);
            return true;
        }, cancellationToken);
    }

    // --- Migration / upgrade primitives (Batch 8) -------------------------

    public async Task ExportHomeAsync(
        Guid workspaceId, string archivePath, CancellationToken cancellationToken)
    {
        if (await LookupVolumeAsync(VolumeName(workspaceId), cancellationToken) is null)
        {
            throw new WorkspaceConflictException("Workspace volume not found.");
        }

        var hostDirectory = Path.GetDirectoryName(archivePath)!;
        Directory.CreateDirectory(hostDirectory);
        // The workspace image's ENTRYPOINT is the runner itself; throwaway
        // utility containers must override it to run tar/du directly.
        await RunDockerAsync(
            ["run", "--rm", "--user", "0:0", "--entrypoint", "tar",
             "-v", $"{VolumeName(workspaceId)}:/data:ro",
             "-v", $"{hostDirectory}:/out",
             _config.Image, "-czf", $"/out/{Path.GetFileName(archivePath)}",
             "-C", "/data", "."],
            null, cancellationToken);
    }

    public async Task ImportHomeAsync(
        Guid workspaceId,
        WorkspaceRegistration registration,
        string archivePath,
        CancellationToken cancellationToken)
    {
        await EnsureVolumeAsync(workspaceId, cancellationToken);
        var hostDirectory = Path.GetDirectoryName(archivePath)!;
        await RunDockerAsync(
            ["run", "--rm", "--user", "0:0", "--entrypoint", "tar",
             "-v", $"{VolumeName(workspaceId)}:/data",
             "-v", $"{hostDirectory}:/in:ro",
             _config.Image, "-xzf", $"/in/{Path.GetFileName(archivePath)}",
             "-C", "/data"],
            null, cancellationToken);
    }

    public async Task UpgradeEnvironmentAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        // Refresh the cached image id so a rebuilt WH_CONTAINER_IMAGE is
        // picked up without a runtime restart, then recreate only the
        // workspace container (volume, network, and sidecar rules carry
        // over; the sidecar is recreated by its image-hash mismatch).
        lock (_verifyGate)
        {
            _verifyTask = null;
            _imageId = null;
        }

        await EnsureImageAsync(cancellationToken);
        var name = ContainerName(workspaceId);
        var existing = await InspectAsync(workspaceId, true, cancellationToken);
        if (existing is not null)
        {
            if (existing.State?.Status == "running")
            {
                await StopContainerAsync(name, cancellationToken);
            }

            await RemoveContainerAsync(name, cancellationToken);
            Invalidate(workspaceId);
        }

        await StartAsync(workspaceId, cancellationToken);
    }

    public async Task<EnvironmentInfo> EnvironmentInfoAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        var bytes = -1L;
        if (await LookupVolumeAsync(VolumeName(workspaceId), cancellationToken) is not null)
        {
            try
            {
                var output = await RunDockerTextAsync(
                    ["run", "--rm", "--user", "0:0", "--entrypoint", "du",
                     "-v", $"{VolumeName(workspaceId)}:/data:ro",
                     _config.Image, "-sb", "/data"],
                    cancellationToken);
                bytes = long.TryParse(
                    output.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries)[0],
                    out var parsed)
                    ? parsed
                    : -1;
            }
            catch (Exception exception) when (
                exception is DockerCommandException or DockerUnavailableException)
            {
                bytes = -1;
            }
        }

        return new EnvironmentInfo("image", _config.Image, bytes);
    }

    public async Task<WorkspaceHandle> RequireRunningAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var container = await InspectAsync(workspaceId, false, cancellationToken);
        if (container is null ||
            !await IsRunningAsync(workspaceId, container, cancellationToken))
        {
            throw new WorkspaceConflictException(
                "Start the workspace before chatting.");
        }
        return new WorkspaceHandle(
            ContainerName(workspaceId), workspaceId, "container");
    }

    private async Task<bool> RunnerHealthyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        try
        {
            var handle = await RequireRunningAsync(
                workspaceId, cancellationToken);
            var response = await ExecCaptureAsync(
                handle,
                ["node", "-e", HealthScript],
                null, cancellationToken);
            return response.ExitCode == 0;
        }
        catch (WorkspaceConflictException)
        {
            return false;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            return false;
        }
    }

    public async Task<bool> RunnerBusyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        try
        {
            var handle = await RequireRunningAsync(
                workspaceId, cancellationToken);
            var response = await ExecCaptureAsync(
                handle, ["node", "-e", BusyScript], null, cancellationToken);
            if (response.ExitCode != 0) return true;
            using var payload = JsonDocument.Parse(response.Stdout);
            return !payload.RootElement.TryGetProperty("busy", out var busy) ||
                busy.ValueKind != JsonValueKind.False;
        }
        catch (WorkspaceConflictException)
        {
            return false;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            return true;
        }
    }

    public async Task<CommandResult> ExecCaptureAsync(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken)
    {
        try
        {
            return await CommandRunner.CaptureAsync(
                _config.Bin,
                ["exec", "-i", handle.Id, .. arguments],
                input,
                _config.CommandTimeout,
                CommandKind.Docker,
                cancellationToken);
        }
        catch (CommandUnavailableException)
        {
            throw new DockerUnavailableException();
        }
        catch (CommandTimeoutException)
        {
            throw new DockerUnavailableException();
        }
    }

    public Process ExecStream(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments)
    {
        try
        {
            return CommandRunner.StartStream(
                _config.Bin, ["exec", "-i", handle.Id, .. arguments]);
        }
        catch (CommandUnavailableException)
        {
            throw new DockerUnavailableException();
        }
    }

    public void Dispose() => Close();

    public void Close()
    {
        _idleTimer?.Dispose();
        _locks.Clear();
        _idle.Clear();
        _containerCache.Clear();
        _sidecarCache.Clear();
        // Registrations live in the shared WorkspaceRegistry: they survive
        // driver shutdown on purpose (persisted snapshot reloads them).
        lock (_verifyGate)
        {
            _verifyTask = null;
            _imageId = null;
        }
    }

    private void Invalidate(Guid workspaceId)
    {
        _containerCache.TryRemove(workspaceId, out _);
        _sidecarCache.TryRemove(workspaceId, out _);
    }

    private async Task<ContainerInspect?> InspectAsync(
        Guid workspaceId,
        bool fresh,
        CancellationToken cancellationToken)
    {
        if (!fresh &&
            _containerCache.TryGetValue(workspaceId, out var cached) &&
            DateTimeOffset.UtcNow - cached.At < InspectCacheTtl)
        {
            return cached.Value;
        }
        var value = await LookupContainerAsync(
            ContainerName(workspaceId), cancellationToken);
        if (value is not null)
            AssertOwned("container", workspaceId, value.Config?.Labels);
        _containerCache[workspaceId] = new InspectCache(
            DateTimeOffset.UtcNow, value);
        return value;
    }

    private async Task<ContainerInspect?> SidecarAsync(
        Guid workspaceId,
        bool fresh,
        CancellationToken cancellationToken)
    {
        if (!fresh &&
            _sidecarCache.TryGetValue(workspaceId, out var cached) &&
            DateTimeOffset.UtcNow - cached.At < InspectCacheTtl)
        {
            return cached.Value;
        }
        var value = await LookupContainerAsync(
            SidecarName(workspaceId), cancellationToken);
        if (value is not null)
            AssertOwned("container", workspaceId, value.Config?.Labels);
        _sidecarCache[workspaceId] = new InspectCache(
            DateTimeOffset.UtcNow, value);
        return value;
    }

    private async Task<bool> IsRunningAsync(
        Guid workspaceId,
        ContainerInspect container,
        CancellationToken cancellationToken)
    {
        if (container.State?.Status != "running") return false;
        var mode = container.HostConfig?.NetworkMode ?? "";
        if (!mode.StartsWith("container:", StringComparison.Ordinal)) return true;
        var sidecar = await SidecarAsync(workspaceId, false, cancellationToken);
        return sidecar?.State?.Status == "running";
    }

    private async Task<string> EnsureImageAsync(
        CancellationToken cancellationToken)
    {
        await VerifyAsync(cancellationToken);
        return _imageId ??
            throw new DockerUnavailableException();
    }

    private async Task<T> LockAsync<T>(
        Guid workspaceId,
        Func<CancellationToken, Task<T>> task,
        CancellationToken cancellationToken)
    {
        using (await _locks.AcquireAsync(workspaceId, cancellationToken))
        {
            return await task(cancellationToken);
        }
    }

    private bool MatchesConfig(
        ContainerInspect container,
        string imageId,
        string network,
        string harness,
        Guid accountId,
        string envHash,
        IReadOnlyList<string> volumes,
        IReadOnlyList<string> ports)
    {
        var labels = container.Config?.Labels;
        if (LabelOf(labels, "wh.image") != imageId ||
            LabelOf(labels, "wh.harness") != harness ||
            LabelOf(labels, "wh.account") != accountId.ToString("D") ||
            LabelOf(labels, "wh.envhash") != envHash ||
            !UserMatches(_config.User, container.Config?.User ?? ""))
        {
            return false;
        }
        var reportedMode = container.HostConfig?.NetworkMode;
        if (reportedMode is null || reportedMode.Length == 0)
        {
            reportedMode = container.NetworkSettings?.Networks?.Keys.FirstOrDefault();
        }
        if (reportedMode != network) return false;
        if (CapKey(container.HostConfig?.CapAdd ?? []) !=
            CapKey(_config.CapAdd))
        {
            return false;
        }
        if (CapKey(container.HostConfig?.CapDrop ?? []) != CapKey(["ALL"]))
            return false;
        if (CapKey(container.HostConfig?.SecurityOpt ?? []) !=
            CapKey(_config.SecurityOpts))
        {
            return false;
        }
        var actualDevices = (container.HostConfig?.Devices ?? [])
            .Select(device => device.PathOnHost)
            .Order(StringComparer.Ordinal)
            .ToArray();
        var expectedDevices = _config.Devices
            .Order(StringComparer.Ordinal)
            .ToArray();
        if (!actualDevices.SequenceEqual(expectedDevices, StringComparer.Ordinal))
            return false;
        if ((container.HostConfig?.Memory ?? 0) != SizeBytes(_config.Memory) ||
            (container.HostConfig?.NanoCpus ?? 0) !=
                Math.Round((_config.Cpus ?? 0) * 1_000_000_000) ||
            (container.HostConfig?.PidsLimit ?? 0) != _config.PidsLimit ||
            (container.HostConfig?.ShmSize ?? 0) !=
                _config.ShmMb * 1024L * 1024L)
        {
            return false;
        }
        var actualBinds = (container.HostConfig?.Binds ?? [])
            .Order(StringComparer.Ordinal).ToArray();
        var expectedBinds = volumes.Order(StringComparer.Ordinal).ToArray();
        if (!actualBinds.SequenceEqual(expectedBinds, StringComparer.Ordinal))
            return false;
        var actualPorts = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (target, bindings) in
                 container.HostConfig?.PortBindings ?? [])
        {
            foreach (var binding in bindings ?? [])
                actualPorts.Add($"{target}:{binding.HostPort ?? ""}");
        }
        var expectedPorts = new HashSet<string>(
            ports.Select(mapping =>
            {
                var parts = mapping.Split(':');
                var host = parts[0];
                var rest = parts.Length > 1 ? parts[1] : "";
                var pieces = rest.Split('/');
                var containerPort = pieces[0];
                var protocol = pieces.Length > 1 ? pieces[1] : "tcp";
                return $"{containerPort}/{protocol}:{host}";
            }),
            StringComparer.Ordinal);
        return actualPorts.SetEquals(expectedPorts);
    }

    private static string[] ParsePorts(
        IReadOnlyList<string> ports) =>
        ports.Select(mapping =>
        {
            var match = PortPattern().Match(mapping);
            if (!match.Success || !ValidPort(match.Groups[1].Value) ||
                !ValidPort(match.Groups[2].Value))
            {
                throw new WorkspaceConflictException("Invalid workspace port.");
            }
            var protocol = match.Groups[3].Success
                ? match.Groups[3].Value
                : "tcp";
            return $"{match.Groups[1].Value}:{match.Groups[2].Value}/{protocol}";
        }).ToArray();

    private static bool ValidPort(string value) =>
        int.Parse(value, System.Globalization.CultureInfo.InvariantCulture) <=
        65_535;

    private static long SizeBytes(string? value)
    {
        if (value is null) return 0;
        var match = SizePattern().Match(value);
        if (!match.Success) return 0;
        var unit = match.Groups[2].Value.ToLowerInvariant();
        var multiplier = unit switch
        {
            "g" => 1024L * 1024 * 1024,
            "m" => 1024L * 1024,
            "k" => 1024L,
            _ => 1L,
        };
        return long.Parse(
            match.Groups[1].Value,
            System.Globalization.CultureInfo.InvariantCulture) * multiplier;
    }

    private static string CapKey(IEnumerable<string> list) =>
        string.Join(',', list
            .Select(capability =>
                Regex.Replace(capability, "^CAP_", "",
                    RegexOptions.IgnoreCase).ToUpperInvariant())
            .Order(StringComparer.Ordinal));

    private static bool UserMatches(string configured, string reported)
    {
        var want = configured.Split(':');
        var have = reported.Split(':');
        return want[0] == have[0] &&
            (want.Length < 2 || want[1].Length == 0 || want[1] == have.Last());
    }

    private static string ContainerName(Guid workspaceId) =>
        $"wh-{workspaceId:D}";

    private static string VolumeName(Guid workspaceId) =>
        ContainerName(workspaceId) + "-data";

    private static string NetworkName(Guid workspaceId) =>
        ContainerName(workspaceId) + "-net";

    private static string SidecarName(Guid workspaceId) =>
        ContainerName(workspaceId) + "-vpn";

    private static string? LabelOf(
        IReadOnlyDictionary<string, string>? labels,
        string key) =>
        labels is not null && labels.TryGetValue(key, out var value)
            ? value
            : null;

    private static void AssertOwned(
        string kind,
        Guid workspaceId,
        IReadOnlyDictionary<string, string>? labels)
    {
        if (LabelOf(labels, "wh.managed") != "true" ||
            LabelOf(labels, "wh.workspace") != workspaceId.ToString("D"))
        {
            throw new WorkspaceConflictException(
                $"The {kind} named for workspace {workspaceId:D} is not managed by this runtime.");
        }
    }

    private static IReadOnlyList<string> ObjectLabels(Guid workspaceId) =>
    [
        "wh.managed=true",
        $"wh.workspace={workspaceId:D}",
        "wh.isolation=container",
    ];

    private static IReadOnlyList<string> ContainerLabels(
        Guid workspaceId,
        string imageId,
        string harness,
        Guid accountId,
        string envHash) =>
    [
        .. ObjectLabels(workspaceId),
        $"wh.image={imageId}",
        $"wh.harness={harness}",
        $"wh.account={accountId:D}",
        $"wh.envhash={envHash}",
        "wh.role=workspace",
    ];

    private static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=')
            .Replace('+', '-').Replace('/', '_');

    private async Task RunDockerAsync(
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken) =>
        _ = await RunDockerBytesAsync(arguments, input, cancellationToken);

    private async Task<byte[]> RunDockerBytesAsync(
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken)
    {
        try
        {
            return await CommandRunner.RunAsync(
                _config.Bin,
                arguments,
                input,
                _config.CommandTimeout,
                CommandKind.Docker,
                cancellationToken);
        }
        catch (CommandUnavailableException)
        {
            throw new DockerUnavailableException();
        }
        catch (CommandFailedException)
        {
            throw new DockerCommandException();
        }
        catch (CommandTimeoutException)
        {
            throw new DockerUnavailableException();
        }
    }

    private async Task<string> RunDockerTextAsync(
        IReadOnlyList<string> arguments,
        CancellationToken cancellationToken) =>
        Encoding.UTF8.GetString(await RunDockerBytesAsync(
            arguments, null, cancellationToken));

    private async Task<CommandResult> RunDockerCaptureAsync(
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken)
    {
        try
        {
            return await CommandRunner.CaptureAsync(
                _config.Bin,
                arguments,
                input,
                _config.CommandTimeout,
                CommandKind.Docker,
                cancellationToken);
        }
        catch (CommandUnavailableException)
        {
            throw new DockerUnavailableException();
        }
        catch (CommandTimeoutException)
        {
            throw new DockerUnavailableException();
        }
        catch (CommandFailedException)
        {
            throw new DockerCommandException();
        }
    }

    private async Task<string?> ListFirstAsync(
        IReadOnlyList<string> lsArguments,
        string filter,
        string format,
        CancellationToken cancellationToken)
    {
        var result = await RunDockerTextAsync(
            [.. lsArguments, "--filter", filter, "--format", format],
            cancellationToken);
        var first = result.Split('\n')[0].Trim();
        return first.Length == 0 ? null : first;
    }

    private async Task<string> FindImageAsync(
        string image,
        CancellationToken cancellationToken)
    {
        var raw = (await RunDockerTextAsync(
            ["image", "inspect", "--format", "{{ .Id }}", image],
            cancellationToken)).Trim();
        var id = raw.StartsWith("sha256:", StringComparison.Ordinal)
            ? raw
            : $"sha256:{raw}";
        if (!ImageIdPattern().IsMatch(id))
            throw new DockerCommandException();
        return id;
    }

    private async Task<ContainerInspect?> LookupContainerAsync(
        string name,
        CancellationToken cancellationToken)
    {
        var id = await ListFirstAsync(
            ["container", "ls", "-a"],
            $"name=^/{name}$",
            "{{ .ID }}",
            cancellationToken);
        if (id is null) return null;
        var json = await RunDockerTextAsync(
            ["container", "inspect", id], cancellationToken);
        return JsonSerializer.Deserialize<ContainerInspect[]>(
            json, JsonOptions)?.FirstOrDefault();
    }

    private async Task<VolumeInspect?> LookupVolumeAsync(
        string name,
        CancellationToken cancellationToken)
    {
        var listed = await ListFirstAsync(
            ["volume", "ls"],
            $"name=^{name}$",
            "{{ .Name }}",
            cancellationToken);
        if (listed is null) return null;
        var json = await RunDockerTextAsync(
            ["volume", "inspect", listed], cancellationToken);
        return JsonSerializer.Deserialize<VolumeInspect[]>(
            json, JsonOptions)?.FirstOrDefault();
    }

    private async Task<NetworkInspect?> LookupNetworkAsync(
        string name,
        CancellationToken cancellationToken)
    {
        string json;
        try
        {
            json = await RunDockerTextAsync(
                ["network", "inspect", name], cancellationToken);
        }
        catch (DockerCommandException)
        {
            return null;
        }
        var raw = JsonSerializer.Deserialize<NetworkInspect[]>(
            json, JsonOptions)?.FirstOrDefault();
        if (raw is null) return null;
        return new NetworkInspect
        {
            Name = raw.Name.Length > 0 ? raw.Name : name,
            Driver = raw.Driver,
            Labels = raw.Labels,
        };
    }

    private async Task<string> CreateContainerAsync(
        CreateContainerArgs args,
        CancellationToken cancellationToken)
    {
        var cli = new List<string>
        {
            "create",
            "--name",
            args.Name,
        };
        if (args.Entrypoint is not null)
            cli.AddRange(["--entrypoint", args.Entrypoint]);
        cli.AddRange(["-e", $"WH_WORKSPACE_ID={args.WorkspaceId:D}"]);
        cli.AddRange(["--user", args.User]);
        cli.AddRange(["--cap-drop", "ALL"]);
        foreach (var capability in args.CapAdd)
            cli.AddRange(["--cap-add", capability]);
        foreach (var option in args.SecurityOpts)
            cli.AddRange(["--security-opt", option]);
        cli.AddRange(["--restart", "no"]);
        cli.AddRange(["--shm-size", $"{args.ShmMb}m"]);
        cli.AddRange(["--pids-limit", args.PidsLimit.ToString(
            System.Globalization.CultureInfo.InvariantCulture)]);
        if (args.Memory is not null) cli.AddRange(["--memory", args.Memory]);
        if (args.Cpus is not null)
        {
            cli.AddRange(["--cpus", args.Cpus.Value.ToString(
                System.Globalization.CultureInfo.InvariantCulture)]);
        }
        cli.AddRange(["--network", args.Network]);
        foreach (var volume in args.Volumes)
            cli.AddRange(["--volume", volume]);
        foreach (var port in args.Ports)
            cli.AddRange(["--publish", port]);
        foreach (var device in args.Devices)
            cli.AddRange(["--device", device]);
        if (args.Environment is not null)
        {
            foreach (var (name, value) in args.Environment)
                cli.AddRange(["-e", $"{name}={value}"]);
        }
        foreach (var label in args.Labels)
            cli.AddRange(["--label", label]);
        cli.Add(args.ImageId);
        if (args.Command is not null) cli.AddRange(args.Command);
        return (await RunDockerTextAsync(cli, cancellationToken)).Trim();
    }

    private async Task CopyIntoAsync(
        string container,
        string path,
        string content,
        CancellationToken cancellationToken)
    {
        var directory = Directory.CreateTempSubdirectory("wh-copy-");
        try
        {
            var file = Path.Combine(directory.FullName, Path.GetFileName(path));
            await File.WriteAllTextAsync(file, content, cancellationToken);
            SetUnixFileMode(
                file,
                UnixFileMode.UserRead | UnixFileMode.UserWrite |
                UnixFileMode.GroupRead | UnixFileMode.OtherRead);
            try
            {
                await RunDockerAsync(
                    ["cp", file, $"{container}:{path}"], null,
                    cancellationToken);
            }
            catch (DockerCommandException)
            {
                var staged = Path.Combine(
                    directory.FullName,
                    Path.GetFileName(Path.GetDirectoryName(path) ?? ""));
                Directory.CreateDirectory(staged);
                SetUnixFileMode(
                    staged,
                    UnixFileMode.UserRead | UnixFileMode.UserWrite |
                    UnixFileMode.UserExecute | UnixFileMode.GroupRead |
                    UnixFileMode.GroupExecute | UnixFileMode.OtherRead |
                    UnixFileMode.OtherExecute);
                File.Delete(file);
                var copied = Path.Combine(staged, Path.GetFileName(path));
                await File.WriteAllTextAsync(
                    copied, content, cancellationToken);
                SetUnixFileMode(
                    copied,
                    UnixFileMode.UserRead | UnixFileMode.UserWrite |
                    UnixFileMode.GroupRead | UnixFileMode.OtherRead);
                await RunDockerAsync(
                    ["cp", staged, $"{container}:{Path.GetDirectoryName(path)}"],
                    null, cancellationToken);
            }
        }
        finally
        {
            try
            {
                Directory.Delete(directory.FullName, true);
            }
            catch (IOException)
            {
                // Best-effort staging cleanup.
            }
        }
    }

    private static void SetUnixFileMode(string path, UnixFileMode mode)
    {
        if (!OperatingSystem.IsLinux()) return;
        File.SetUnixFileMode(path, mode);
    }

    private Task StartContainerAsync(
        string name,
        CancellationToken cancellationToken) =>
        RunDockerAsync(["start", name], null, cancellationToken);

    private Task StopContainerAsync(
        string name,
        CancellationToken cancellationToken) =>
        RunDockerAsync(["stop", "--time", "10", name], null, cancellationToken);

    private Task RemoveContainerAsync(
        string name,
        CancellationToken cancellationToken) =>
        RunDockerAsync(["container", "rm", "--force", name], null,
            cancellationToken);

    private Task WriteResolverAsync(
        string name,
        string nameserver,
        CancellationToken cancellationToken) =>
        RunDockerAsync(
            ["exec", "--user", "0:0", name, "sh", "-c",
                $"printf 'nameserver {nameserver}\\n' > /etc/resolv.conf"],
            null, cancellationToken);

    /// <summary>Port of the legacy OpenVPN profile transformation.</summary>
    private static string VpnConfig(
        string config,
        string? authFile,
        bool tcpFallback) =>
        Vpn.RuntimeConfig(config, authFile, tcpFallback);

    private static string VpnAuthFile(string auth) => Vpn.AuthFile(auth);

    private const string HealthScript =
        "const { request } = require(\"node:http\"); " +
        "const q = request({ socketPath: \"" +
        RuntimePaths.RunnerSocket +
        "\", path: \"/api/diagnostic\" }, (r) => " +
        "process.exit(r.statusCode === 200 ? 0 : 1)); " +
        "q.on(\"error\", () => process.exit(1)); q.end();";

    private const string BusyScript =
        "const { request } = require(\"node:http\"); " +
        "const q = request({ socketPath: \"" +
        RuntimePaths.RunnerSocket +
        "\", path: \"/api/busy\" }, (r) => { let body = \"\"; " +
        "r.on(\"data\", (chunk) => body += chunk); " +
        "r.on(\"end\", () => { process.stdout.write(body); " +
        "process.exit(r.statusCode === 200 ? 0 : 1); }); }); " +
        "q.on(\"error\", () => process.exit(1)); q.end();";

    private sealed record InspectCache(
        DateTimeOffset At,
        ContainerInspect? Value);

    private sealed record CreateContainerArgs(
        string Name,
        Guid WorkspaceId,
        string ImageId,
        IReadOnlyList<string> Labels,
        string Network,
        IReadOnlyList<string> Volumes,
        IReadOnlyList<string> Ports,
        IReadOnlyDictionary<string, string>? Environment,
        int ShmMb,
        IReadOnlyList<string> CapAdd,
        IReadOnlyList<string> Devices,
        string User,
        string? Entrypoint,
        IReadOnlyList<string>? Command,
        IReadOnlyList<string> SecurityOpts,
        string? Memory,
        double? Cpus,
        int PidsLimit);

    private sealed class ContainerInspect
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public ContainerConfig? Config { get; set; }
        public ContainerHostConfig? HostConfig { get; set; }
        public ContainerNetworkSettings? NetworkSettings { get; set; }
        public ContainerState? State { get; set; }
    }

    private sealed class ContainerConfig
    {
        public string? Image { get; set; }
        public string? User { get; set; }
        public Dictionary<string, string>? Labels { get; set; }
        public string[]? Env { get; set; }
    }

    private sealed class ContainerHostConfig
    {
        public string? NetworkMode { get; set; }
        public string[]? CapAdd { get; set; }
        public string[]? CapDrop { get; set; }
        public List<DeviceMapping>? Devices { get; set; }
        public long? Memory { get; set; }
        public long? NanoCpus { get; set; }
        public long? PidsLimit { get; set; }
        public long? ShmSize { get; set; }
        public Dictionary<string, List<PortBinding>?>? PortBindings { get; set; }
        public string[]? Binds { get; set; }
        public string[]? SecurityOpt { get; set; }
    }

    private sealed class DeviceMapping
    {
        public string PathOnHost { get; set; } = "";
        public string PathInContainer { get; set; } = "";
    }

    private sealed class PortBinding
    {
        public string? HostIp { get; set; }
        public string? HostPort { get; set; }
    }

    private sealed class ContainerNetworkSettings
    {
        public Dictionary<string, NetworkEndpoint>? Networks { get; set; }
    }

    private sealed class NetworkEndpoint
    {
        public string? Gateway { get; set; }
    }

    private sealed class ContainerState
    {
        public string? Status { get; set; }
    }

    private sealed class VolumeInspect
    {
        public string Name { get; set; } = "";
        public Dictionary<string, string>? Labels { get; set; }
    }

    private sealed class NetworkInspect
    {
        public string Name { get; set; } = "";
        public string? Driver { get; set; }
        public Dictionary<string, string>? Labels { get; set; }
    }

    [GeneratedRegex(@"^\s*dhcp-option\s+DNS\s+(\S+)\s*$",
        RegexOptions.IgnoreCase | RegexOptions.Multiline)]
    private static partial Regex VpnDnsPattern();

    [GeneratedRegex(@"^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?$")]
    private static partial Regex PortPattern();

    [GeneratedRegex(@"^([1-9][0-9]*)([bkmg]?)$", RegexOptions.IgnoreCase)]
    private static partial Regex SizePattern();

    [GeneratedRegex("^sha256:[0-9a-f]{64}$")]
    private static partial Regex ImageIdPattern();
}
