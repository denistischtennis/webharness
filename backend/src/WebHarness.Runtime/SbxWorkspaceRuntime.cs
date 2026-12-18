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
}
