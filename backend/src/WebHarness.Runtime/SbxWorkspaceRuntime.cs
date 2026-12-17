using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class SbxWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private const string RunnerSocket = RuntimePaths.RunnerSocket;
    private const string WorkspacePath = RuntimePaths.Workspace;
    private const string AppDir = RuntimePaths.AppDir;
    private const string Bridge = RuntimePaths.Bridge;
    private const string ToolArchives = RuntimePaths.ToolArchives;
    private const string StateDir = RuntimePaths.StateDir;
    private const int HealthTtlMs = 30_000;

    private Dictionary<string, string> SandboxEnvironment() => new()
    {
        ["HOME"] = RuntimePaths.Home,
        ["WH_WORKSPACE"] = WorkspacePath,
        ["WH_STATE_DIR"] = StateDir,
        ["PI_CODING_AGENT_DIR"] = "/home/node/.omp/agent",
        ["WH_DEFAULT_BUNDLE"] = _config.DefaultBundle,
        ["WH_OMP_BIN"] = "omp",
        ["NODE_PATH"] = "/usr/local/lib/node_modules",
        ["PATH"] = "/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
        ["NO_PROXY"] = "*",
        ["no_proxy"] = "*",
    };

    private readonly SbxOptions _config;
    private readonly bool _allowDefaultEgress;
    private readonly ConcurrentDictionary<Guid, WorkspaceHealth> _health = new();
    private readonly object _healthGate = new();
    private int _sweepRunning;
    private readonly ConcurrentDictionary<Guid, string> _vpnHashes = new();
    private readonly ConcurrentDictionary<Guid, string> _gatewayEnv = new();
    private readonly WorkspaceRegistry _registry;
    private readonly WorkspaceLocks _locks = new();
    private readonly IdleTracker _idle;
    private readonly Timer? _idleTimer;
    private readonly object _verifyGate = new();
    private Task? _verifyTask;
    private string? _templateDigest;

    public SbxWorkspaceRuntime(
        SbxOptions config, bool allowDefaultEgress, WorkspaceRegistry registry)
    {
        _config = config;
        _allowDefaultEgress = allowDefaultEgress;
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
            await RunSbxAsync(["--version"], CancellationToken.None);
            var templatesJson = await RunSbxAsync(
                ["template", "ls", "--json"], CancellationToken.None);
            using var templates = JsonDocument.Parse(templatesJson);
            foreach (var entry in templates.RootElement.EnumerateArray())
            {
                var repository = entry.TryGetProperty("repository", out var repo)
                    ? repo.GetString() ?? ""
                    : "";
                var tag = entry.TryGetProperty("tag", out var tagValue)
                    ? tagValue.GetString() ?? ""
                    : "";
                var name = $"{repository}:{tag}";
                var matches = name == _config.Template ||
                    (_config.Template.Contains('/', StringComparison.Ordinal)
                        ? name.EndsWith(_config.Template, StringComparison.Ordinal)
                        : name.Split('/').LastOrDefault() == _config.Template);
                if (!matches) continue;
                var digest = entry.TryGetProperty("digest", out var value)
                    ? value.GetString()
                    : null;
                if (digest is null) continue;
                _templateDigest = digest;
                break;
            }
            if (_templateDigest is null)
            {
                throw new InvalidOperationException(
                    $"The sandbox template {_config.Template} is not loaded into the sbx image store.");
            }
            await AssertKillSwitchAsync(CancellationToken.None);
        }
        catch
        {
            lock (_verifyGate) _verifyTask = null;
            _templateDigest = null;
            throw;
        }
    }

    private async Task AssertKillSwitchAsync(CancellationToken cancellationToken)
    {
        if (_allowDefaultEgress) return;
        var output = await RunSbxAsync(
            ["policy", "ls", "--json"], cancellationToken);
        using var policy = JsonDocument.Parse(output);
        var denied = policy.RootElement.TryGetProperty("rules", out var rules) &&
            rules.EnumerateArray().Any(rule =>
                rule.TryGetProperty("decision", out var decision) &&
                decision.GetString() == "deny" &&
                rule.TryGetProperty("applies_to", out var applies) &&
                applies.GetString() == "all" &&
                rule.TryGetProperty("resource_type", out var type) &&
                type.GetString() == "network" &&
                rule.TryGetProperty("resources", out var resources) &&
                resources.EnumerateArray().Any(resource =>
                    resource.GetString() == "**"));
        if (!denied)
        {
            throw new InvalidOperationException(
                "The sandbox network policy must deny by default. Run \"sbx policy init deny-all\".");
        }
    }

    public Task RegisterAsync(
        WorkspaceRegistration registration,
        CancellationToken cancellationToken)
    {
        _registry.Register(registration);
        _idle.SetAutoStop(registration.Id, registration.AutoStop);
        return Task.CompletedTask;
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
                continue;
            if (await RunnerBusyAsync(id, cancellationToken))
            {
                state.LastActivity = DateTimeOffset.UtcNow;
                continue;
            }
            var stoppedNow = false;
            using (await _locks.AcquireAsync(id, cancellationToken))
            {
                var current = _idle.State(id);
                if (_idle.AutoStop(id) &&
                    current.Connections == 0 &&
                    DateTimeOffset.UtcNow - current.LastActivity >= _config.IdleStop)
                {
                    if (await RunnerBusyAsync(id, cancellationToken))
                    {
                        current.LastActivity = DateTimeOffset.UtcNow;
                    }
                    else
                    {
                        await StopLockedAsync(id, cancellationToken);
                        stoppedNow = true;
                    }
                }
            }
            if (stoppedNow)
            {
                stopped.Add(id);
                _idle.Remove(id);
            }
        }
        return stopped;
    }

    public void Dispose() => Close();

    public void Close()
    {
        _idleTimer?.Dispose();
        _locks.Clear();
        _idle.Clear();
        _vpnHashes.Clear();
        _gatewayEnv.Clear();
        _health.Clear();
        // Registrations live in the shared WorkspaceRegistry: they survive
        // driver shutdown on purpose (persisted snapshot reloads them).
        lock (_verifyGate)
        {
            _verifyTask = null;
            _templateDigest = null;
        }
    }

    public async Task<WorkspaceStatus> StatusAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var fresh = FreshHealth(workspaceId);
        if (fresh is not null) return fresh.Status;
        using (await _locks.AcquireAsync(workspaceId, cancellationToken))
        {
            var info = await InspectAsync(workspaceId, cancellationToken);
            var status = info?.State == "running"
                ? WorkspaceStatus.Running
                : WorkspaceStatus.Stopped;
            Remember(
                workspaceId,
                status == WorkspaceStatus.Running
                    ? new HealthPatch(Status: status)
                    : new HealthPatch(Status: status, Runner: RunnerStatus.Stopped));
            return status;
        }
    }

    public async Task<RuntimeDiagnostic> DiagnosticAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var harness = _registry.HarnessOf(workspaceId);
        var info = await InspectAsync(workspaceId, cancellationToken);
        var baseImage = info?.ImageDigest ?? _templateDigest;
        if (baseImage is null) throw new SbxCommandException();
        if (info is null)
        {
            return new RuntimeDiagnostic(
                WorkspaceStatus.Stopped, RunnerStatus.Stopped,
                null, baseImage, harness);
        }
        var runner = RunnerStatus.Stopped;
        if (info.State == "running")
        {
            runner = await RunnerRespondsAsync(workspaceId, cancellationToken)
                ? RunnerStatus.Ok
                : RunnerStatus.Unavailable;
        }
        return new RuntimeDiagnostic(
            info.State == "running" ? WorkspaceStatus.Running : WorkspaceStatus.Stopped,
            runner,
            info.Image,
            baseImage,
            harness);
    }

    public async Task<WorkspaceStatus> StartAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        _idle.Touch(workspaceId);
        var fresh = FreshHealth(workspaceId);
        if (fresh?.Status == WorkspaceStatus.Running && RunnerFresh(workspaceId))
            return WorkspaceStatus.Running;
        using (await _locks.AcquireAsync(workspaceId, cancellationToken))
        {
            var current = FreshHealth(workspaceId);
            if (current?.Status == WorkspaceStatus.Running &&
                RunnerFresh(workspaceId))
            {
                return WorkspaceStatus.Running;
            }
            return await StartLockedAsync(workspaceId, cancellationToken);
        }
    }

    private async Task<WorkspaceStatus> StartLockedAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        await VerifyAsync(cancellationToken);
        var info = await EnsureSandboxCreatedAsync(workspaceId, cancellationToken);

        if (info.State != "running" ||
            !await IsDetachedAsync(workspaceId, cancellationToken))
        {
            await EnsureDetachedAsync(
                workspaceId, info.State != "running", cancellationToken);
        }

        await PublishPortsAsync(workspaceId, cancellationToken);
        await SyncNetworkPolicyAsync(workspaceId, cancellationToken);
        await SyncVpnAsync(workspaceId, cancellationToken);
        await SyncToolArchivesAsync(workspaceId, cancellationToken);

        var healthy = await RunnerHealthyAsync(workspaceId, cancellationToken);
        if (!healthy)
        {
            await StartRunnerAsync(workspaceId, cancellationToken);
            Remember(
                workspaceId,
                new HealthPatch(Runner: RunnerStatus.Stopped, Sessions: new HashSet<Guid>()));
            var readyBy = DateTimeOffset.UtcNow.AddSeconds(10);
            while (!await RunnerHealthyAsync(workspaceId, cancellationToken) &&
                   DateTimeOffset.UtcNow < readyBy)
            {
                await Task.Delay(250, cancellationToken);
            }
        }
        Remember(
            workspaceId,
            new HealthPatch(
                Status: WorkspaceStatus.Running,
                Runner: healthy ||
                    await RunnerHealthyAsync(workspaceId, cancellationToken)
                    ? RunnerStatus.Ok
                    : RunnerStatus.Stopped));
        return WorkspaceStatus.Running;
    }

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

        var tempDirectory = Path.Combine(
            Path.GetTempPath(), "wh-upgrade-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDirectory);
        var archive = Path.Combine(tempDirectory, "home.tar.gz");
        try
        {
            await ExportHomeAsync(workspaceId, archive, cancellationToken);
            await DeleteAsync(workspaceId, cancellationToken);
            _registry.Register(registration);
            _idle.SetAutoStop(workspaceId, registration.AutoStop);
            await ImportHomeAsync(workspaceId, registration, archive, cancellationToken);
            await StartAsync(workspaceId, cancellationToken);
        }
        finally
        {
            try
            {
                Directory.Delete(tempDirectory, recursive: true);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                // Temp cleanup is best-effort.
            }
        }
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

    private async Task StartRunnerAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var command =
            $"cd {WorkspacePath} && nohup node --experimental-strip-types " +
            $"{AppDir}/src/runner/main.ts >/tmp/workspace-runner.log 2>&1 &";
        var result = await ExecRawAsync(
            SandboxName(workspaceId),
            ["sh", "-c", command],
            null,
            "agent",
            TimeSpan.FromSeconds(120),
            ModelGatewayValues(workspaceId),
            cancellationToken);
        if (result.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The workspace runner could not be started.");
    }

    private Task<bool> RunnerHealthyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        RunnerRespondsAsync(workspaceId, cancellationToken);

    private async Task<bool> RunnerRespondsAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var script =
            "const { request } = require(\"node:http\"); " +
            "const q = request({ socketPath: " +
            JsonSerializer.Serialize(RunnerSocket) +
            ", path: \"/api/diagnostic\" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); " +
            "q.on(\"error\", () => process.exit(1)); q.end();";
        try
        {
            var probe = await ExecRawAsync(
                SandboxName(workspaceId),
                ["node", "-e", script],
                null,
                "agent",
                TimeSpan.FromSeconds(120),
                [],
                cancellationToken);
            return probe.ExitCode == 0;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            // ExecRawAsync already converts failures; any transport error simply
            // means "not responding" (the TS runnerResponds caught everything).
            return false;
        }
    }

    private async Task PublishPortsAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var desired = _registry.PortsOf(workspaceId)
            .Select(mapping =>
            {
                var match = PortPattern().Match(mapping);
                if (!match.Success ||
                    int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) > 65_535 ||
                    int.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture) > 65_535)
                {
                    throw new WorkspaceConflictException("Invalid workspace port.");
                }
                return new PortMapping(
                    int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture),
                    int.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture),
                    match.Groups[3].Success ? match.Groups[3].Value : "tcp");
            })
            .ToList();
        var name = SandboxName(workspaceId);
        var raw = await RunSbxAsync(
            ["port", "ls", name, "--json"], cancellationToken);
        using var document = JsonDocument.Parse(raw);
        var existing = document.RootElement.EnumerateArray()
            .Select(entry => new PublishedPort(
                entry.TryGetProperty("host_ip", out var hostIp) ? hostIp.GetString() : null,
                entry.TryGetProperty("host_port", out var hostPort) && hostPort.TryGetInt32(out var hp) ? hp : null,
                entry.TryGetProperty("sandbox_port", out var sandboxPort) && sandboxPort.TryGetInt32(out var sp) ? sp : null,
                entry.TryGetProperty("protocol", out var protocol) ? protocol.GetString() : null))
            .ToList();
        var published = new HashSet<string>(StringComparer.Ordinal);
        foreach (var port in existing)
        {
            if (port.HostPort is null || port.SandboxPort is null) continue;
            var protocol = StripIpFamily(port.Protocol);
            var wanted = desired.Any(entry =>
                entry.HostPort == port.HostPort &&
                entry.SandboxPort == port.SandboxPort &&
                entry.Protocol == protocol);
            if (wanted && (port.HostIp is "0.0.0.0" or "" or null))
            {
                published.Add(
                    $"{port.HostPort}:{port.SandboxPort}/{protocol}");
                continue;
            }
            var address = port.HostIp ?? "";
            var prefix = address.Length == 0
                ? ""
                : address.Contains(':', StringComparison.Ordinal)
                    ? $"[{address}]:"
                    : $"{address}:";
            await RunSbxAsync(
                ["port", "unpublish", name,
                    $"{prefix}{port.HostPort}:{port.SandboxPort}/{port.Protocol ?? "tcp"}"],
                cancellationToken);
        }
        foreach (var port in desired)
        {
            var mapping = $"{port.HostPort}:{port.SandboxPort}/{port.Protocol}";
            if (published.Contains(mapping)) continue;
            published.Add(mapping);
            await RunSbxAsync(
                ["port", "publish", name, $"0.0.0.0:{mapping}"],
                cancellationToken);
        }
    }

    private async Task SyncNetworkPolicyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        if (_allowDefaultEgress) return;
        var vpn = _registry.VpnOf(workspaceId);
        var name = SandboxName(workspaceId);
        var enabled = vpn?.Enabled == true;
        var vpnConfig = enabled ? vpn?.Config.Trim() ?? "" : "";
        var tunneled = vpnConfig.Length > 0;
        var endpoints = tunneled ? Vpn.Endpoints(vpnConfig) : [];
        if (tunneled && endpoints.Count == 0)
            throw new WorkspaceConflictException(
                "The VPN profile has no remote endpoint.");
        IReadOnlyList<string> targets = tunneled || !enabled
            ? ["**"]
            : await VpnTargetsAsync([], cancellationToken);
        var wanted = new HashSet<string>(targets, StringComparer.Ordinal);
        var output = await RunSbxAsync(
            ["policy", "ls", "--json"], cancellationToken);
        using var policy = JsonDocument.Parse(output);
        var rules = policy.RootElement.TryGetProperty("rules", out var ruleArray)
            ? ruleArray.EnumerateArray().ToList()
            : [];
        var scoped = rules
            .Where(rule =>
                rule.TryGetProperty("applies_to", out var applies) &&
                applies.GetString() == $"sandbox:{name}" &&
                rule.TryGetProperty("decision", out var decision) &&
                decision.GetString() == "allow" &&
                rule.TryGetProperty("resource_type", out var type) &&
                (type.GetString()?.StartsWith("network", StringComparison.Ordinal) ?? false))
            .ToList();
        var transports = new[] { "net:connect:tcp", "net:connect:udp" };

        bool Current(JsonElement rule)
        {
            var resources = rule.TryGetProperty("resources", out var list)
                ? list.EnumerateArray().Select(item => item.GetString() ?? "").ToList()
                : [];
            var actions = rule.TryGetProperty("actions", out var actionList)
                ? actionList.EnumerateArray().Select(item => item.GetString() ?? "").ToList()
                : [];
            return resources.Count == wanted.Count &&
                resources.All(wanted.Contains) &&
                transports.All(actions.Contains);
        }

        foreach (var rule in scoped)
        {
            if (!rule.TryGetProperty("id", out var id) ||
                id.GetString() is not { } ruleId)
            {
                continue;
            }
            if (targets.Count == 0 || !Current(rule))
            {
                await RunSbxAsync(
                    ["policy", "rm", "network", "--force",
                        "--sandbox", name, "--id", ruleId],
                    cancellationToken);
            }
        }
        if (targets.Count == 0 || scoped.Any(Current)) return;
        await RunSbxAsync(
            ["policy", "allow", "network", "--sandbox", name,
                "--protocol", "tcp,udp", string.Join(',', targets)],
            cancellationToken);
    }

    private async Task<IReadOnlyList<string>> VpnTargetsAsync(
        IReadOnlyList<string> endpoints,
        CancellationToken cancellationToken)
    {
        var hosts = new List<string>(endpoints);
        var gateway = ModelGatewayHost();
        if (gateway is not null) hosts.Add(gateway);
        var targets = new HashSet<string>(StringComparer.Ordinal);
        foreach (var host in hosts)
        {
            targets.Add(host);
            foreach (var address in await Vpn.HostAddressesAsync(
                host, cancellationToken))
            {
                targets.Add(address);
            }
        }
        return targets.Select(Vpn.Pin).ToList();
    }

    private async Task SyncVpnAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        var name = SandboxName(workspaceId);
        var dir = $"{StateDir}/vpn";
        var pidFile = $"{dir}/openvpn.pid";
        var logFile = $"{dir}/openvpn.log";
        var configFile = $"{dir}/config.ovpn";
        var authFile = $"{dir}/auth";
        if (vpn?.Enabled != true || vpn.Config.Trim().Length == 0)
        {
            _vpnHashes.TryRemove(workspaceId, out _);
            try
            {
                await ExecRawAsync(
                    name,
                    ["sh", "-c",
                        $"if [ -s {pidFile} ]; then kill $(cat {pidFile}) 2>/dev/null || true; rm -f {pidFile}; fi; umount /etc/resolv.conf 2>/dev/null || true; printf 'nameserver %s\\n' '{_config.BaseDns}' > /etc/resolv.conf 2>/dev/null || true; chmod 644 /etc/resolv.conf 2>/dev/null || true; grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh || true; mv /etc/hosts.wh /etc/hosts"],
                    null, "root", TimeSpan.FromSeconds(120), [], cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (Exception exception) when (
                exception is not OperationCanceledException)
            {
                // Best-effort teardown, as in TS: a failed cleanup exec must not
                // fail the (already policy-guarded) start.
            }
            return;
        }
        var endpoints = Vpn.Endpoints(vpn.Config);
        if (endpoints.Count == 0)
            throw new WorkspaceConflictException(
                "The VPN profile has no remote endpoint.");
        var pinnedLines = new List<string>();
        foreach (var endpoint in endpoints)
        {
            var addresses = await Vpn.HostAddressesAsync(endpoint, cancellationToken);
            if (addresses.Count == 0)
                throw new WorkspaceConflictException(
                    "The VPN endpoint could not be resolved.");
            pinnedLines.AddRange(addresses.Select(address =>
                $"{address} {endpoint} # webharness-vpn"));
        }
        var gateway = ModelGatewayHost();
        var gatewayAddresses = new List<string>();
        if (gateway is not null)
        {
            gatewayAddresses = (await Vpn.HostAddressesAsync(
                gateway, cancellationToken)).ToList();
            pinnedLines.AddRange(gatewayAddresses.Select(address =>
                $"{address} {gateway} # webharness-vpn"));
        }
        var pinned = string.Join('\n', pinnedLines.Distinct(StringComparer.Ordinal));
        var pinnedResult = await ExecRawAsync(
            name,
            ["sh", "-c",
                "grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh; cat >> /etc/hosts.wh; mv /etc/hosts.wh /etc/hosts"],
            pinned + "\n", "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (pinnedResult.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The VPN endpoint could not be pinned.");
        await PinModelGatewayRouteAsync(
            name, gatewayAddresses, cancellationToken);

        var hash = Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(
                vpn.Config + "\0" + vpn.Auth)));
        if (_vpnHashes.GetValueOrDefault(workspaceId) == hash &&
            await VpnConnectedAsync(name, pidFile, cancellationToken))
        {
            return;
        }

        async Task WriteAsync(string path, string body)
        {
            var result = await ExecRawAsync(
                name, ["sh", "-c", $"umask 077; mkdir -p {dir}; cat > {path}"],
                body, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
            if (result.ExitCode != 0)
                throw new WorkspaceConflictException(
                    "The workspace VPN files could not be written.");
        }

        var auth = vpn.Auth.Trim();
        await WriteAsync(
            configFile, Vpn.RuntimeConfig(vpn.Config, auth.Length > 0 ? authFile : null));
        if (auth.Length > 0) await WriteAsync(authFile, Vpn.AuthFile(auth));
        await ExecRawAsync(
            name,
            ["sh", "-c",
                $"if [ -s {pidFile} ]; then kill $(cat {pidFile}) 2>/dev/null || true; sleep 1; fi; rm -f {pidFile}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        var authArgs = auth.Length > 0 ? $" --auth-user-pass {authFile}" : "";
        var started = await ExecRawAsync(
            name,
            ["sh", "-c",
                $"mkdir -p /dev/net; [ -c /dev/net/tun ] || mknod /dev/net/tun c 10 200; chmod 666 /dev/net/tun; openvpn --cd {dir} --config {configFile}{authArgs} --daemon --writepid {pidFile} --log {logFile}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (started.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The workspace VPN could not be started.");
        for (var attempt = 0; attempt < 40; attempt++)
        {
            if (await VpnConnectedAsync(name, pidFile, cancellationToken))
            {
                var dnsFile = $"{dir}/resolv.conf";
                var dns = await ExecRawAsync(
                    name,
                    ["sh", "-c",
                        $"printf 'nameserver {_config.VpnDns}\\n' > {dnsFile}; umount /etc/resolv.conf 2>/dev/null || true; mount --bind {dnsFile} /etc/resolv.conf 2>/dev/null || mount -o bind {dnsFile} /etc/resolv.conf"],
                    null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
                if (dns.ExitCode != 0)
                    throw new WorkspaceConflictException(
                        "The workspace VPN DNS configuration could not be applied.");
                _vpnHashes[workspaceId] = hash;
                return;
            }
            await Task.Delay(250, cancellationToken);
        }
        throw new WorkspaceConflictException(
            "The workspace VPN did not stay connected.");
    }

    private async Task PinModelGatewayRouteAsync(
        string name,
        IReadOnlyList<string> addresses,
        CancellationToken cancellationToken)
    {
        var targets = addresses.Where(address =>
            System.Net.IPAddress.TryParse(address, out var parsed) &&
            parsed.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            .ToList();
        if (targets.Count == 0) return;
        var routes = string.Join(' ', targets.Select(address =>
            $"ip route replace {address}/32 via \"$gw\" dev \"$dev\" 2>/dev/null || true;"));
        try
        {
            await ExecRawAsync(
                name,
                ["sh", "-c",
                    "gw=$(ip route show default 2>/dev/null | awk 'NR==1 { print $3 }'); dev=$(ip route show default 2>/dev/null | awk 'NR==1 { print $5 }'); if [ -n \"$gw\" ] && [ -n \"$dev\" ]; then " +
                    routes + " fi"],
                null, "root", TimeSpan.FromSeconds(120), [], cancellationToken)
                .ConfigureAwait(false);
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            // Route pinning is best-effort (TS swallowed it the same way); the
            // host-side egress policy still guards the workspace.
        }
    }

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
