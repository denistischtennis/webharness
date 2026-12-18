using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class SbxWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private async Task<SandboxInfo?> InspectAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        try
        {
            var output = await RunSbxAsync(
                ["inspect", SandboxName(workspaceId), "--json"],
                cancellationToken);
            using var document = JsonDocument.Parse(output);
            var root = document.RootElement;
            return new SandboxInfo(
                root.TryGetProperty("state", out var state) ? state.GetString() ?? "stopped" : "stopped",
                root.TryGetProperty("image", out var image) ? image.GetString() : null,
                root.TryGetProperty("image_digest", out var digest) ? digest.GetString() : null);
        }
        catch (SbxCommandException)
        {
            IReadOnlyList<SandboxListing> listed;
            try
            {
                listed = await ListSandboxesAsync(cancellationToken);
            }
            catch (SbxUnavailableException)
            {
                throw;
            }
            if (listed.Any(entry => entry.Name == SandboxName(workspaceId)))
                throw;
            return null;
        }
    }

    private async Task<byte[]> RunSbxAsync(
        IReadOnlyList<string> arguments,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        try
        {
            return await CommandRunner.RunAsync(
                _config.Bin,
                arguments,
                null,
                timeout ?? TimeSpan.FromSeconds(120),
                CommandKind.Sbx,
                cancellationToken);
        }
        catch (CommandUnavailableException)
        {
            throw new SbxUnavailableException();
        }
        catch (CommandFailedException exception)
        {
            Console.Error.WriteLine(
                $"[runtime:sbx] {_config.Bin} {DescribeArguments(arguments)} failed.");
            throw new SbxCommandException(exception.Message);
        }
    }

    // Renders argv for diagnostics without leaking the values behind every
    // "--env KEY=VALUE" pair; the gateway key lives in there.
    private static string DescribeArguments(IReadOnlyList<string> arguments)
    {
        var described = new List<string>(arguments.Count);
        for (var index = 0; index < arguments.Count; index++)
        {
            var argument = arguments[index];
            if (argument.Equals("--env", StringComparison.Ordinal) &&
                index + 1 < arguments.Count)
            {
                var pair = arguments[index + 1];
                var separator = pair.IndexOf('=');
                if (separator > 0)
                {
                    described.Add(argument);
                    described.Add($"{pair[..separator]}=<redacted>");
                    index++;
                    continue;
                }
            }

            described.Add(argument);
        }

        return string.Join(' ', described);
    }

    private async Task<CommandResult> ExecRawAsync(
        string name,
        IReadOnlyList<string> arguments,
        string? input,
        string user,
        TimeSpan timeout,
        IReadOnlyList<string> environment,
        CancellationToken cancellationToken)
    {
        var args = new List<string> { "exec" };
        if (user == "root") args.AddRange(["-u", "root"]);
        foreach (var value in environment)
            args.AddRange(["--env", value]);
        args.AddRange(["-i", name, "--"]);
        args.AddRange(arguments);
        try
        {
            return await CommandRunner.CaptureAsync(
                _config.Bin, args, input, timeout, CommandKind.Sbx,
                cancellationToken);
        }
        catch (CommandUnavailableException)
        {
            throw new SbxUnavailableException();
        }
        catch (CommandFailedException)
        {
            throw new SbxCommandException();
        }
        catch (CommandTimeoutException)
        {
            throw new SbxCommandException();
        }
    }

    private static string SandboxName(Guid workspaceId) => $"wh-{workspaceId:D}";

    private static string WorkspaceGatewayKey(string secret, Guid workspaceId)
    {
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secret));
        var digest = hmac.ComputeHash(
            Encoding.UTF8.GetBytes(workspaceId.ToString("D")));
        return $"wh_{workspaceId:D}_{Base64Url(digest)}";
    }

    private static string Base64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');

    private static string ToolArchiveStamp(IReadOnlyList<ToolArchiveFile> files) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(
            string.Join('\n', files
                .OrderBy(file => file.Name, StringComparer.Ordinal)
                .Select(file => $"{file.Name}:{file.Size}:{file.MtimeNs}")))));

    private WorkspaceHealth? FreshHealth(Guid id) =>
        _health.TryGetValue(id, out var entry) &&
        DateTimeOffset.UtcNow - entry.CheckedAt < TimeSpan.FromMilliseconds(HealthTtlMs)
            ? entry
            : null;

    private bool RunnerFresh(Guid id) =>
        _health.TryGetValue(id, out var entry) &&
        entry.Runner == RunnerStatus.Ok &&
        DateTimeOffset.UtcNow - entry.RunnerCheckedAt <
            TimeSpan.FromMilliseconds(HealthTtlMs);

    private void Remember(Guid id, HealthPatch patch)
    {
        // Read-modify-write must be atomic across threads: concurrent patches
        // (status vs runner/sessions) otherwise revert each other.
        lock (_healthGate)
        {
            var existing = _health.GetValueOrDefault(id);
            var now = DateTimeOffset.UtcNow;
            _health[id] = new WorkspaceHealth
            {
                CheckedAt = now,
                RunnerCheckedAt = patch.Runner is null
                    ? existing?.RunnerCheckedAt ?? DateTimeOffset.MinValue
                    : now,
                Status = patch.Status ?? existing?.Status ?? WorkspaceStatus.Stopped,
                Runner = patch.Runner ?? existing?.Runner ?? RunnerStatus.Stopped,
                Sessions = patch.Sessions ?? existing?.Sessions ?? new HashSet<Guid>(),
            };
        }
    }

    private static string StripIpFamily(string? protocol) =>
        protocol?.TrimEnd('4', '6') ?? "tcp";

    private sealed record SandboxInfo(string State, string? Image, string? ImageDigest);

    private sealed record SandboxListing(string? Name, bool Detached);

    private sealed record PortMapping(int HostPort, int SandboxPort, string Protocol);

    private sealed record PublishedPort(
        string? HostIp, int? HostPort, int? SandboxPort, string? Protocol);

    private sealed record ToolArchiveFile(string Name, long Size, long MtimeNs);

    private sealed record HealthPatch(
        WorkspaceStatus? Status = null,
        RunnerStatus? Runner = null,
        IReadOnlySet<Guid>? Sessions = null);

    private sealed class WorkspaceHealth
    {
        public DateTimeOffset CheckedAt { get; init; }
        public DateTimeOffset RunnerCheckedAt { get; init; }
        public WorkspaceStatus Status { get; init; }
        public RunnerStatus Runner { get; init; }
        public IReadOnlySet<Guid> Sessions { get; init; } = new HashSet<Guid>();
    }

    [GeneratedRegex(@"^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?$")]
    private static partial Regex PortPattern();
}
