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
}
