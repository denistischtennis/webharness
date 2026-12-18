using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class SbxWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    /// <summary>
    /// Creates the sandbox from the configured template when absent (the
    /// creation half of StartLockedAsync, shared with migration imports).
    /// </summary>
    private async Task<SandboxInfo> EnsureSandboxCreatedAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        var name = SandboxName(workspaceId);
        var gatewayEnvironment = ModelGatewayEnvironment(workspaceId);
        var gatewayEnv = string.Join('\n', gatewayEnvironment);
        var info = await InspectAsync(workspaceId, cancellationToken);
        if (info is null)
        {
            var arguments = new List<string>
            {
                "create", "--name", name,
                "--cpus", _config.Cpus.ToString(System.Globalization.CultureInfo.InvariantCulture),
                "--memory", _config.Memory,
                "--template", _config.Template,
                "--pull", "never",
                "--env", $"WH_WORKSPACE_ID={workspaceId:D}",
                "--env", $"WH_HARNESS={_registry.HarnessOf(workspaceId)}",
            };
            arguments.AddRange(gatewayEnvironment);
            foreach (var (key, value) in SandboxEnvironment())
                arguments.AddRange(["--env", $"{key}={value}"]);
            arguments.AddRange(["--no-progress", "shell"]);
            await RunSbxAsync(arguments, cancellationToken);
            _gatewayEnv[workspaceId] = gatewayEnv;
            info = await InspectAsync(workspaceId, cancellationToken);
            if (info is null) throw new SbxCommandException();
        }
        else if (_gatewayEnv.TryGetValue(workspaceId, out var previous) &&
                 previous != gatewayEnv)
        {
            Console.Error.WriteLine(
                "[runtime:sbx] The model gateway configuration changed; recreate the workspace sandbox to apply it.");
            _gatewayEnv[workspaceId] = gatewayEnv;
        }

        return info;
    }

    // --- Migration / upgrade primitives (Batch 8) -------------------------

    public async Task ExportHomeAsync(
        Guid workspaceId, string archivePath, CancellationToken cancellationToken)
    {
        if (await InspectAsync(workspaceId, cancellationToken) is null)
        {
            throw new WorkspaceConflictException("Workspace sandbox not found.");
        }

        var staging = Path.Combine(
            Path.GetTempPath(), "wh-export-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        try
        {
            // sbx cp auto-starts a stopped sandbox and copies /home/node to
            // <staging>/node; pack that directory into the interchange tar.
            await RunSbxAsync(
                ["cp", $"{SandboxName(workspaceId)}:/home/node", staging],
                cancellationToken, TimeSpan.FromMinutes(30));
            var copied = Path.Combine(staging, "node");
            if (!Directory.Exists(copied))
            {
                throw new WorkspaceConflictException("Sandbox home export produced no data.");
            }

            MigrationArchive.CreateTarGzip(copied, archivePath);
        }
        finally
        {
            try
            {
                Directory.Delete(staging, recursive: true);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                // Staging cleanup is best-effort.
            }
        }
    }

    public async Task ImportHomeAsync(
        Guid workspaceId,
        WorkspaceRegistration registration,
        string archivePath,
        CancellationToken cancellationToken)
    {
        var info = await EnsureSandboxCreatedAsync(workspaceId, cancellationToken);
        if (info.State != "running" ||
            !await IsDetachedAsync(workspaceId, cancellationToken))
        {
            await EnsureDetachedAsync(
                workspaceId, info.State != "running", cancellationToken);
        }

        var name = SandboxName(workspaceId);
        await RunSbxAsync(
            ["cp", archivePath, $"{name}:/tmp/home.tar.gz"],
            cancellationToken, TimeSpan.FromMinutes(30));
        // Container workspaces run as root, so an imported home is root-owned;
        // the sandbox runner (agent, uid 1000) would refuse its 0700 state
        // directory. Hand the home back to the agent user before starting.
        var extracted = await ExecRawAsync(
            name,
            ["sh", "-c",
             "tar -xzf /tmp/home.tar.gz -C /home/node && rm -f /tmp/home.tar.gz && chown -R 1000:1000 /home/node"],
            null, "root", TimeSpan.FromMinutes(30), [], cancellationToken);
        if (extracted.ExitCode != 0)
        {
            throw new WorkspaceConflictException("Sandbox home import failed.");
        }
    }

    public async Task UpgradeEnvironmentAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        if (!_registry.TryGet(workspaceId, out var registration))
        {
            throw new WorkspaceConflictException("Workspace is not registered.");
        }

        // The exported archive is the only copy of the home once the old
        // sandbox is deleted, so it lives outside temp storage and is kept
        // on failure for operator recovery or a retry (which resumes from
        // it when the sandbox is already gone). It is removed only after
        // import + start + runner verification all succeed.
        var archiveDirectory = Path.Combine(
            UpgradeArchiveRoot(), workspaceId.ToString("D"));
        Directory.CreateDirectory(archiveDirectory);
        var archive = Path.Combine(archiveDirectory, "home.tar.gz");
        var preserved = false;
        try
        {
            var existing = await InspectAsync(workspaceId, cancellationToken);
            if (existing is null && File.Exists(archive))
            {
                // A previous attempt already deleted the sandbox; the
                // preserved archive is the home now — import from it.
                preserved = true;
            }
            else
            {
                await ExportHomeAsync(workspaceId, archive, cancellationToken);
                if (!File.Exists(archive) ||
                    new FileInfo(archive).Length == 0)
                {
                    throw new WorkspaceConflictException(
                        "Sandbox home export produced no archive; " +
                        "the existing sandbox was left untouched.");
                }

                preserved = true;
                await DeleteAsync(workspaceId, cancellationToken);
            }

            _registry.Register(registration);
            _idle.SetAutoStop(workspaceId, registration.AutoStop);
            await ImportHomeAsync(
                workspaceId, registration, archive, cancellationToken);
            await StartAsync(workspaceId, cancellationToken);
            await WaitUntilRunnerReadyAsync(workspaceId, cancellationToken);
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            if (preserved && File.Exists(archive))
            {
                Console.Error.WriteLine(
                    $"wh-upgrade: workspace {workspaceId:D} upgrade failed " +
                    $"after export; preserved archive: {archive}");
                throw new WorkspaceConflictException(
                    $"Sandbox upgrade failed ({exception.Message}) after " +
                    "the home was exported; the exported archive is " +
                    "preserved on the host for recovery (see the runtime " +
                    "log). Retrying the upgrade resumes from it.");
            }

            throw;
        }

        try
        {
            Directory.Delete(archiveDirectory, recursive: true);
        }
        catch (Exception exception) when (
            exception is IOException or UnauthorizedAccessException)
        {
            // Upgrade succeeded; archive cleanup is best-effort.
        }
    }

    /// <summary>
    /// Host directory for preserved upgrade archives: beside the runtime
    /// socket (0700, runtime-owned), falling back to temp storage.
    /// </summary>
    private static string UpgradeArchiveRoot()
    {
        var socket = Environment.GetEnvironmentVariable("WH_RUNTIME_SOCKET");
        var directory = string.IsNullOrWhiteSpace(socket)
            ? null
            : Path.GetDirectoryName(socket);
        return Path.Combine(
            string.IsNullOrWhiteSpace(directory)
                ? Path.GetTempPath()
                : directory,
            "wh-upgrades");
    }

    public async Task<EnvironmentInfo> EnvironmentInfoAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        var bytes = -1L;
        var info = await InspectAsync(workspaceId, cancellationToken);
        if (info is not null && info.State == "running")
        {
            try
            {
                var result = await ExecRawAsync(
                    SandboxName(workspaceId),
                    ["sh", "-c", "du -sb /home/node"],
                    null, "root", TimeSpan.FromSeconds(30), [], cancellationToken);
                if (result.ExitCode == 0 &&
                    long.TryParse(
                        Encoding.UTF8.GetString(result.Stdout)
                            .Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries)[0],
                        out var parsed))
                {
                    bytes = parsed;
                }
            }
            catch (Exception exception) when (
                exception is SbxCommandException or SbxUnavailableException)
            {
                bytes = -1;
            }
        }

        return new EnvironmentInfo("template", _config.Template, bytes);
    }

    private List<string> ModelGatewayValues(Guid workspaceId)
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return [];
        return
        [
            $"WH_MODEL_GATEWAY_URL={_config.ModelGatewayUrl}",
            $"WH_MODEL_GATEWAY_KEY={WorkspaceGatewayKey(_config.ModelGatewaySecret, workspaceId)}",
        ];
    }

    private List<string> ModelGatewayEnvironment(Guid workspaceId) =>
        ModelGatewayValues(workspaceId)
            .SelectMany(value => new[] { "--env", value })
            .ToList();

    private string? ModelGatewayHost()
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return null;
        return Uri.TryCreate(_config.ModelGatewayUrl, UriKind.Absolute, out var uri)
            ? uri.Host.Trim('[', ']')
            : null;
    }

    private async Task<IReadOnlyList<SandboxListing>> ListSandboxesAsync(
        CancellationToken cancellationToken)
    {
        var output = await RunSbxAsync(["ls", "--json"], cancellationToken);
        using var document = JsonDocument.Parse(output);
        return document.RootElement.EnumerateArray()
            .Select(entry => new SandboxListing(
                entry.TryGetProperty("name", out var name) ? name.GetString() : null,
                entry.TryGetProperty("detached", out var detached) &&
                detached.ValueKind == JsonValueKind.True))
            .ToList();
    }

    private async Task<bool> IsDetachedAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var entries = await ListSandboxesAsync(cancellationToken);
        return entries.Any(entry =>
            entry.Name == SandboxName(workspaceId) && entry.Detached);
    }

    private async Task EnsureDetachedAsync(
        Guid workspaceId,
        bool retryOnce,
        CancellationToken cancellationToken)
    {
        var name = SandboxName(workspaceId);
        await RunSbxAsync(["run", "-d", "--name", name], cancellationToken);
        for (var attempt = 0; attempt < 20; attempt++)
        {
            if (await IsDetachedAsync(workspaceId, cancellationToken)) return;
            await Task.Delay(250, cancellationToken);
        }
        if (retryOnce)
        {
            await RunSbxAsync(["run", "-d", "--name", name], cancellationToken);
            for (var attempt = 0; attempt < 20; attempt++)
            {
                if (await IsDetachedAsync(workspaceId, cancellationToken)) return;
                await Task.Delay(250, cancellationToken);
            }
        }
        throw new WorkspaceConflictException(
            "The workspace sandbox did not stay running.");
    }

    private async Task SyncToolArchivesAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        if (_config.ToolArchivesRoot is null ||
            _registry.AccountOf(workspaceId) is not { } account)
        {
            return;
        }
        var source = Path.Combine(_config.ToolArchivesRoot, account.ToString("D"));
        string stamp;
        try
        {
            var files = new DirectoryInfo(source).EnumerateFiles()
                .Select(file => new ToolArchiveFile(
                    file.Name,
                    file.Length,
                    file.LastWriteTimeUtc.Ticks * 100))
                .ToList();
            stamp = ToolArchiveStamp(files);
        }
        catch (Exception exception) when (
            exception is IOException or UnauthorizedAccessException)
        {
            return;
        }
        var name = SandboxName(workspaceId);
        var marker = $"{ToolArchives}/.stamp";
        var current = await ExecRawAsync(
            name, ["sh", "-c", $"cat {marker} 2>/dev/null"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (current.ExitCode == 0 &&
            Encoding.UTF8.GetString(current.Stdout).Trim() == stamp)
        {
            return;
        }
        var cleared = await ExecRawAsync(
            name, ["sh", "-c", $"rm -rf {ToolArchives}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (cleared.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The global tool archives could not be removed.");
        await RunSbxAsync(
            ["cp", source, $"{name}:{ToolArchives}"],
            cancellationToken, TimeSpan.FromMinutes(5));
        var prepared = await ExecRawAsync(
            name,
            ["sh", "-c",
                $"chown -R 1000:1000 {ToolArchives}; chmod -R u+rwX {ToolArchives}; printf '%s\\n' '{stamp}' > {marker}; chown 1000:1000 {marker}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (prepared.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The global tool archives could not be copied.");
    }
}
