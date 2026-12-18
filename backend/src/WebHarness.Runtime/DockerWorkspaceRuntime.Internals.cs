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
}
