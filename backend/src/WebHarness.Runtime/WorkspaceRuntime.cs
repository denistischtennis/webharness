using System.Collections.Concurrent;

namespace WebHarness.Runtime;

internal enum WorkspaceStatus
{
    Stopped,
    Running,
}

internal enum RunnerStatus
{
    Ok,
    Unavailable,
    Stopped,
}

internal sealed record RuntimeDiagnostic(
    WorkspaceStatus Status,
    RunnerStatus Runner,
    string? Image,
    string BaseImage,
    string Harness);

internal sealed record WorkspaceRegistration(
    Guid Id,
    string Harness,
    string Isolation,
    bool AutoStop,
    Guid AccountId,
    IReadOnlyList<string> Ports,
    bool VpnEnabled,
    string VpnConfig,
    string VpnAuth);

internal sealed record WorkspaceHandle(string Id, Guid WorkspaceId, string Isolation);

internal sealed record VpnRegistration(bool Enabled, string Config, string Auth);

internal sealed class WorkspaceConflictException(string message) : Exception(message);

internal sealed class SbxUnavailableException()
    : Exception("The sandbox command is not available.");

internal sealed class SbxCommandException(string detail = "")
    : Exception(
        string.IsNullOrWhiteSpace(detail)
            ? "The sandbox command failed."
            : $"The sandbox command failed. {detail.Trim()}");

internal sealed class DockerUnavailableException()
    : Exception("Docker is not available to the workspace runtime.");

internal sealed class DockerCommandException()
    : Exception("The Docker command failed.");

internal interface IWorkspaceRuntime
{
    Task VerifyAsync(CancellationToken cancellationToken);

    Task RegisterAsync(
        WorkspaceRegistration registration,
        CancellationToken cancellationToken);

    Task<WorkspaceStatus> StatusAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task<RuntimeDiagnostic> DiagnosticAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task<WorkspaceStatus> StartAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task WaitUntilReadyAsync(
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken);

    Task WaitUntilRunnerReadyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task<WorkspaceStatus> StopAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task DeleteAsync(Guid workspaceId, CancellationToken cancellationToken);

    Task<WorkspaceHandle> RequireRunningAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task<bool> RunnerBusyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken);

    Task<CommandResult> ExecCaptureAsync(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken);

    System.Diagnostics.Process ExecStream(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments);

    void SetAutoStop(Guid workspaceId, bool enabled);

    void Touch(Guid workspaceId);

    IDisposable Connect(Guid workspaceId, bool passive);

    Task<IReadOnlyList<Guid>> SweepIdleAsync(CancellationToken cancellationToken);

    void Close();

    // --- Migration / upgrade (Batch 8) -----------------------------------
    // Default implementations throw; RoutingWorkspaceRuntime overrides the
    // orchestration methods, and each driver overrides the primitives it
    // supports. Export/import use one interchange format: a gzipped tar of
    // the workspace home directory written to a host-side file.

    Task<MigrationPlan> PlanMigrationAsync(
        Guid workspaceId, CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Migration planning is not supported by this backend.");

    Task MigrateAsync(
        Guid workspaceId, MigrationRequest request, CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Migration is not supported by this backend.");

    Task ExportHomeAsync(
        Guid workspaceId, string archivePath, CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Home export is not supported by this backend.");

    Task ImportHomeAsync(
        Guid workspaceId,
        WorkspaceRegistration registration,
        string archivePath,
        CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Home import is not supported by this backend.");

    Task UpgradeEnvironmentAsync(
        Guid workspaceId, CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Environment upgrade is not supported by this backend.");

    Task<EnvironmentInfo> EnvironmentInfoAsync(
        Guid workspaceId, CancellationToken cancellationToken) =>
        throw new WorkspaceConflictException("Environment info is not supported by this backend.");
}

internal sealed record EnvironmentInfo(string Label, string Name, long HomeBytes);

internal sealed record MigrationRequest(string? TargetIsolation = null);

internal sealed record MigrationPlan(
    string CurrentIsolation,
    string EnvironmentLabel,
    string EnvironmentName,
    long HomeBytes,
    string TargetIsolation,
    IReadOnlyList<string> Steps);

internal sealed class WorkspaceLocks
{
    private readonly object _gate = new();
    private readonly Dictionary<Guid, Gate> _gates = new();

    public async Task<IDisposable> AcquireAsync(
        Guid id,
        CancellationToken cancellationToken)
    {
        var gate = Reserve(id);
        try
        {
            await gate.Semaphore.WaitAsync(cancellationToken);
        }
        catch (OperationCanceledException)
        {
            Unreserve(gate);
            throw;
        }

        return new Releaser(this, gate);
    }

    public void Clear()
    {
        lock (_gate) _gates.Clear();
    }

    private Gate Reserve(Guid id)
    {
        lock (_gate)
        {
            if (!_gates.TryGetValue(id, out var gate))
                _gates[id] = gate = new Gate(id);
            gate.Waiters++;
            return gate;
        }
    }

    private void Unreserve(Gate gate)
    {
        lock (_gate)
        {
            gate.Waiters--;
            if (gate.Waiters == 0 &&
                _gates.TryGetValue(gate.Id, out var current) &&
                ReferenceEquals(current, gate))
            {
                _gates.Remove(gate.Id);
            }
        }
    }

    private sealed class Releaser(WorkspaceLocks owner, Gate gate) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            gate.Semaphore.Release();
            owner.Unreserve(gate);
        }
    }

    private sealed class Gate(Guid id)
    {
        public Guid Id { get; } = id;
        public SemaphoreSlim Semaphore { get; } = new(1, 1);
        public int Waiters { get; set; }
    }
}

internal sealed class IdleTracker(TimeSpan idleStop)
{
    private readonly ConcurrentDictionary<Guid, IdleState> _states = new();
    private readonly ConcurrentDictionary<Guid, bool> _autoStop = new();

    public TimeSpan IdleStop => idleStop;
    public IEnumerable<KeyValuePair<Guid, IdleState>> States => _states;

    public IdleState State(Guid id) =>
        _states.GetOrAdd(id, _ => new IdleState());

    public void SetAutoStop(Guid id, bool enabled)
    {
        var previous = _autoStop.TryGetValue(id, out var value) ? value : true;
        _autoStop[id] = enabled;
        if (enabled && !previous)
            State(id).LastActivity = DateTimeOffset.UtcNow;
    }

    public bool AutoStop(Guid id) =>
        !_autoStop.TryGetValue(id, out var value) || value;

    public void Touch(Guid id) => State(id).LastActivity = DateTimeOffset.UtcNow;

    public IDisposable Connect(Guid id, bool passive)
    {
        var state = State(id);
        if (passive) return EmptyDisposable.Instance;
        state.IncrementConnections();
        state.LastActivity = DateTimeOffset.UtcNow;
        return new Connection(state);
    }

    public void Remove(Guid id)
    {
        _states.TryRemove(id, out _);
        _autoStop.TryRemove(id, out _);
    }

    public void Clear()
    {
        _states.Clear();
        _autoStop.Clear();
    }

    internal sealed class IdleState
    {
        // Kestrel serves requests on threadpool threads (the JS original was
        // single-threaded), so counters and the 16-byte timestamp must go
        // through Interlocked operations.
        private long _lastActivityTicks = DateTimeOffset.UtcNow.UtcTicks;
        private int _connections;

        public DateTimeOffset LastActivity
        {
            get => new(Interlocked.Read(ref _lastActivityTicks), TimeSpan.Zero);
            set => Interlocked.Exchange(ref _lastActivityTicks, value.UtcTicks);
        }

        public int Connections => Volatile.Read(ref _connections);

        public int IncrementConnections() => Interlocked.Increment(ref _connections);

        public int DecrementConnections()
        {
            var value = Interlocked.Decrement(ref _connections);
            if (value < 0)
            {
                Interlocked.Exchange(ref _connections, 0);
                return 0;
            }
            return value;
        }
    }

    private sealed class Connection(IdleState state) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            state.DecrementConnections();
            state.LastActivity = DateTimeOffset.UtcNow;
        }
    }

    private sealed class EmptyDisposable : IDisposable
    {
        public static readonly EmptyDisposable Instance = new();

        public void Dispose()
        {
            // Passive connections do not affect the idle policy.
        }
    }
}
