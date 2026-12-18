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
}
