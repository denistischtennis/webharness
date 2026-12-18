using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class SbxWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private async Task<bool> VpnRunningAsync(
        string name,
        string pidFile,
        CancellationToken cancellationToken)
    {
        try
        {
            var probe = await ExecRawAsync(
                name, ["sh", "-c", $"test -s {pidFile} && kill -0 $(cat {pidFile})"],
                null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
            return probe.ExitCode == 0;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            return false;
        }
    }

    private async Task<bool> VpnConnectedAsync(
        string name,
        string pidFile,
        CancellationToken cancellationToken)
    {
        if (!await VpnRunningAsync(name, pidFile, cancellationToken)) return false;
        try
        {
            var probe = await ExecRawAsync(
                name,
                ["sh", "-c", "ip -4 addr show dev tun0 2>/dev/null | grep -q 'inet '"],
                null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
            return probe.ExitCode == 0;
        }
        catch (CommandTimeoutException)
        {
            return false;
        }
    }

    public async Task WaitUntilReadyAsync(
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        var fresh = FreshHealth(workspaceId);
        if (fresh is not null && RunnerFresh(workspaceId) &&
            fresh.Sessions.Contains(sessionId))
        {
            return;
        }
        var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
        while (DateTimeOffset.UtcNow < deadline)
        {
            try
            {
                var handle = await RequireRunningAsync(
                    workspaceId, cancellationToken);
                var response = await ExecCaptureAsync(
                    handle,
                    ["node", "--experimental-strip-types", Bridge, "GET",
                        "session", workspaceId.ToString("D"), sessionId.ToString("D")],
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
                                var sessions = new HashSet<Guid>(
                                    _health.GetValueOrDefault(workspaceId)?.Sessions
                                        ?? new HashSet<Guid>());
                                sessions.Add(sessionId);
                                Remember(
                                    workspaceId,
                                    new HealthPatch(
                                        Runner: RunnerStatus.Ok, Sessions: sessions));
                                return;
                            }
                        }
                    }
                }
            }
            catch (Exception exception) when (
                exception is WorkspaceConflictException or
                CommandFailedException or
                CommandTimeoutException or
                JsonException or
                InvalidOperationException or
                SbxUnavailableException or
                SbxCommandException or
                IOException)
            {
                // Sandbox and runner startup are eventually consistent; wrong-typed
                // snapshot fields (InvalidOperationException from GetInt32/GetString)
                // also just mean "not ready yet", as in the TS comparisons.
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
        if (RunnerFresh(workspaceId)) return;
        var deadline = DateTimeOffset.UtcNow.AddSeconds(30);
        while (DateTimeOffset.UtcNow < deadline)
        {
            if (await RunnerHealthyAsync(workspaceId, cancellationToken))
            {
                Remember(workspaceId, new HealthPatch(Runner: RunnerStatus.Ok));
                return;
            }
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
        using (await _locks.AcquireAsync(workspaceId, cancellationToken))
            return await StopLockedAsync(workspaceId, cancellationToken);
    }

    private async Task<WorkspaceStatus> StopLockedAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var info = await InspectAsync(workspaceId, cancellationToken);
        if (info?.State == "running")
        {
            await RunSbxAsync(
                ["stop", SandboxName(workspaceId)], cancellationToken);
        }
        Remember(
            workspaceId,
            new HealthPatch(
                Status: WorkspaceStatus.Stopped,
                Runner: RunnerStatus.Stopped,
                Sessions: new HashSet<Guid>()));
        return WorkspaceStatus.Stopped;
    }

    public async Task DeleteAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        using (await _locks.AcquireAsync(workspaceId, cancellationToken))
        {
            try
            {
                await RunSbxAsync(
                    ["rm", "--force", SandboxName(workspaceId)],
                    cancellationToken);
            }
            catch (SbxCommandException)
            {
                var listed = await ListSandboxesAsync(cancellationToken);
                if (listed.Any(entry =>
                    entry.Name == SandboxName(workspaceId)))
                {
                    throw;
                }
            }
            await RemoveScopedRulesAsync(workspaceId, cancellationToken);
            _idle.Remove(workspaceId);
            _registry.Remove(workspaceId);
            _vpnHashes.TryRemove(workspaceId, out _);
            _gatewayEnv.TryRemove(workspaceId, out _);
            _health.TryRemove(workspaceId, out _);
        }
    }

    private async Task RemoveScopedRulesAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        byte[] output;
        try
        {
            output = await RunSbxAsync(
                ["policy", "ls", "--json"], cancellationToken);
        }
        catch (Exception exception) when (
            exception is SbxCommandException or SbxUnavailableException)
        {
            return;
        }
        try
        {
            using var policy = JsonDocument.Parse(output);
            if (!policy.RootElement.TryGetProperty("rules", out var rules))
                return;
            foreach (var rule in rules.EnumerateArray())
            {
                if (!rule.TryGetProperty("id", out var id) ||
                    id.GetString() is not { } ruleId ||
                    !rule.TryGetProperty("applies_to", out var applies) ||
                    applies.GetString() != $"sandbox:{SandboxName(workspaceId)}")
                {
                    continue;
                }
                try
                {
                    await RunSbxAsync(
                        ["policy", "rm", "network", "--force",
                            "--sandbox", SandboxName(workspaceId),
                            "--id", ruleId],
                        cancellationToken);
                }
                catch (SbxCommandException)
                {
                    // The sandbox is already gone; cleanup is best effort.
                }
            }
        }
        catch (JsonException)
        {
            // A missing policy store is equivalent to no scoped rules.
        }
    }

    public async Task<WorkspaceHandle> RequireRunningAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        if (FreshHealth(workspaceId)?.Status == WorkspaceStatus.Running)
        {
            return new WorkspaceHandle(
                SandboxName(workspaceId), workspaceId, "sandbox");
        }
        var info = await InspectAsync(workspaceId, cancellationToken);
        var status = info?.State == "running"
            ? WorkspaceStatus.Running
            : WorkspaceStatus.Stopped;
        Remember(
            workspaceId,
            status == WorkspaceStatus.Running
                ? new HealthPatch(Status: status)
                : new HealthPatch(Status: status, Runner: RunnerStatus.Stopped));
        if (status != WorkspaceStatus.Running)
            throw new WorkspaceConflictException(
                "Start the workspace before chatting.");
        return new WorkspaceHandle(
            SandboxName(workspaceId), workspaceId, "sandbox");
    }

    public async Task<bool> RunnerBusyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        try
        {
            var handle = await RequireRunningAsync(
                workspaceId, cancellationToken);
            var script =
                "const { request } = require(\"node:http\"); " +
                "const q = request({ socketPath: " +
                JsonSerializer.Serialize(RunnerSocket) +
                ", path: \"/api/busy\" }, (r) => { let body = \"\"; " +
                "r.on(\"data\", (chunk) => body += chunk); " +
                "r.on(\"end\", () => { process.stdout.write(body); " +
                "process.exit(r.statusCode === 200 ? 0 : 1); }); }); " +
                "q.on(\"error\", () => process.exit(1)); q.end();";
            var response = await ExecCaptureAsync(
                handle, ["node", "-e", script], null, cancellationToken);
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
            // Anything but a definitive "stopped" answer counts as busy, so the
            // idle sweep fails safe instead of aborting (TS behaviour).
            return true;
        }
    }

    public Task<CommandResult> ExecCaptureAsync(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken) =>
        ExecRawAsync(
            handle.Id, arguments, input, "agent",
            TimeSpan.FromSeconds(120), [], cancellationToken);

    public System.Diagnostics.Process ExecStream(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments)
    {
        var args = new List<string> { "exec", "-i", handle.Id, "--" };
        args.AddRange(arguments);
        try
        {
            return CommandRunner.StartStream(_config.Bin, args);
        }
        catch (CommandUnavailableException)
        {
            throw new SbxUnavailableException();
        }
    }
}
