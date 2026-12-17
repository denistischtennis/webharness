using System.Diagnostics;

namespace WebHarness.Runtime;

/// <summary>
/// Stable per-workspace backend choice, resolved from the shared
/// <see cref="WorkspaceRegistry"/> (recovered from its persisted snapshot on
/// startup, refreshed by API registrations). An unknown workspace is a bug
/// or a provisioning race; only observational calls fall back to the sandbox
/// backend for compatibility with legacy ids.
/// </summary>
internal sealed class RoutingWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private readonly IWorkspaceRuntime _sandboxes;
    private readonly IWorkspaceRuntime _containers;
    private readonly WorkspaceRegistry _registry;

    public RoutingWorkspaceRuntime(
        IWorkspaceRuntime sandboxes,
        IWorkspaceRuntime containers,
        WorkspaceRegistry registry)
    {
        _sandboxes = sandboxes;
        _containers = containers;
        _registry = registry;
    }

    public Task VerifyAsync(CancellationToken cancellationToken) =>
        _sandboxes.VerifyAsync(cancellationToken);

    public Task RegisterAsync(
        WorkspaceRegistration registration,
        CancellationToken cancellationToken)
    {
        var backend = registration.Isolation == "container"
            ? _containers
            : _sandboxes;
        return RegisterCoreAsync(
            backend, registration, cancellationToken);
    }

    private static async Task RegisterCoreAsync(
        IWorkspaceRuntime backend,
        WorkspaceRegistration registration,
        CancellationToken cancellationToken)
    {
        // Drivers store the registration in the shared registry (which
        // persists changes), so routing resolves from the same source.
        await backend.RegisterAsync(registration, cancellationToken);
    }

    private IWorkspaceRuntime Required(Guid workspaceId) =>
        _registry.IsolationOf(workspaceId) switch
        {
            null => throw new WorkspaceConflictException("Workspace is not registered."),
            "container" => _containers,
            _ => _sandboxes,
        };

    private IWorkspaceRuntime Optional(Guid workspaceId) =>
        _registry.IsolationOf(workspaceId) == "container"
            ? _containers
            : _sandboxes;

    public Task<WorkspaceStatus> StatusAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Optional(workspaceId).StatusAsync(workspaceId, cancellationToken);

    public Task<RuntimeDiagnostic> DiagnosticAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Optional(workspaceId).DiagnosticAsync(workspaceId, cancellationToken);

    public Task<WorkspaceStatus> StartAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Required(workspaceId).StartAsync(workspaceId, cancellationToken);

    public Task WaitUntilReadyAsync(
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken) =>
        Required(workspaceId).WaitUntilReadyAsync(
            workspaceId, sessionId, cancellationToken);

    public Task WaitUntilRunnerReadyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Required(workspaceId).WaitUntilRunnerReadyAsync(
            workspaceId, cancellationToken);

    public Task<WorkspaceStatus> StopAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Required(workspaceId).StopAsync(workspaceId, cancellationToken);

    public async Task DeleteAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        if (_registry.IsolationOf(workspaceId) is { } isolation)
        {
            await (isolation == "container" ? _containers : _sandboxes)
                .DeleteAsync(workspaceId, cancellationToken);
        }
        else
        {
            Exception? first = null;
            var any = false;
            try
            {
                await _sandboxes.DeleteAsync(workspaceId, cancellationToken);
                any = true;
            }
            catch (Exception exception)
            {
                first = exception;
            }
            try
            {
                await _containers.DeleteAsync(workspaceId, cancellationToken);
                any = true;
            }
            catch (Exception exception) when (first is null)
            {
                first = exception;
            }
            if (!any && first is not null) throw first;
        }
        _registry.Remove(workspaceId);
    }

    public Task<WorkspaceHandle> RequireRunningAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        Required(workspaceId).RequireRunningAsync(
            workspaceId, cancellationToken);

    public Task<bool> RunnerBusyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        _registry.IsolationOf(workspaceId) is not { } isolation
            ? Task.FromResult(false)
            : (isolation == "container" ? _containers : _sandboxes)
                .RunnerBusyAsync(workspaceId, cancellationToken);

    public Task<CommandResult> ExecCaptureAsync(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments,
        string? input,
        CancellationToken cancellationToken) =>
        Required(handle.WorkspaceId).ExecCaptureAsync(
            handle, arguments, input, cancellationToken);

    public Process ExecStream(
        WorkspaceHandle handle,
        IReadOnlyList<string> arguments) =>
        Required(handle.WorkspaceId).ExecStream(handle, arguments);

    public void SetAutoStop(Guid workspaceId, bool enabled) =>
        Required(workspaceId).SetAutoStop(workspaceId, enabled);

    public void Touch(Guid workspaceId) =>
        Optional(workspaceId).Touch(workspaceId);

    public IDisposable Connect(Guid workspaceId, bool passive) =>
        Optional(workspaceId).Connect(workspaceId, passive);

    public async Task<IReadOnlyList<Guid>> SweepIdleAsync(
        CancellationToken cancellationToken)
    {
        var stopped = new HashSet<Guid>(
            await _sandboxes.SweepIdleAsync(cancellationToken));
        try
        {
            stopped.UnionWith(
                await _containers.SweepIdleAsync(cancellationToken));
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            // Container sweep failures must not keep sandbox workspaces awake.
        }
        return stopped.ToArray();
    }

    public void Dispose() => Close();

    public void Close()
    {
        _sandboxes.Close();
        _containers.Close();
        // The shared registry is intentionally not cleared: its persisted
        // snapshot is the recovery source for the next runtime start.
    }
}
