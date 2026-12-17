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
    private readonly TimeSpan _runnerVerifyDelay;
    private readonly RuntimeMetrics _metrics;

    public RoutingWorkspaceRuntime(
        IWorkspaceRuntime sandboxes,
        IWorkspaceRuntime containers,
        WorkspaceRegistry registry,
        TimeSpan? runnerVerifyDelay = null,
        RuntimeMetrics? metrics = null)
    {
        _sandboxes = sandboxes;
        _containers = containers;
        _registry = registry;
        _runnerVerifyDelay = runnerVerifyDelay ?? TimeSpan.FromSeconds(2);
        _metrics = metrics ?? new RuntimeMetrics();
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

    public async Task<WorkspaceStatus> StartAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var result = await Required(workspaceId).StartAsync(workspaceId, cancellationToken);
        _metrics.RecordStart();
        return result;
    }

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

    public async Task<WorkspaceStatus> StopAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var result = await Required(workspaceId).StopAsync(workspaceId, cancellationToken);
        _metrics.RecordStop();
        return result;
    }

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
        _metrics.RecordDelete();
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
        _metrics.RecordIdleStops(stopped.Count);
        return stopped.ToArray();
    }

    // --- Migration / upgrade (Batch 8) -------------------------------------

    private IWorkspaceRuntime BackendFor(string isolation) =>
        isolation == "container" ? _containers : _sandboxes;

    public async Task<MigrationPlan> PlanMigrationAsync(
        Guid workspaceId, CancellationToken cancellationToken)
    {
        if (!_registry.TryGet(workspaceId, out var registration))
        {
            throw new WorkspaceConflictException("Workspace is not registered.");
        }

        var source = BackendFor(registration.Isolation);
        var targetIsolation = registration.Isolation == "container" ? "sandbox" : "container";
        var target = BackendFor(targetIsolation);
        var current = await source.EnvironmentInfoAsync(workspaceId, cancellationToken);
        var targetInfo = await target.EnvironmentInfoAsync(workspaceId, cancellationToken);
        var steps = new[]
        {
            "Stop the workspace",
            "Export its home directory (files and native harness history)",
            $"Create the {targetIsolation} environment ({targetInfo.Label} {targetInfo.Name})",
            "Import the home directory",
            "Start the workspace and verify the runner",
            "Delete the old environment",
        };
        return new MigrationPlan(
            registration.Isolation,
            current.Label,
            current.Name,
            current.HomeBytes,
            targetIsolation,
            steps);
    }

    public async Task MigrateAsync(
        Guid workspaceId, MigrationRequest request, CancellationToken cancellationToken)
    {
        if (!_registry.TryGet(workspaceId, out var registration))
        {
            throw new WorkspaceConflictException("Workspace is not registered.");
        }

        var targetIsolation = request.TargetIsolation ?? registration.Isolation;
        if (targetIsolation is not ("sandbox" or "container"))
        {
            throw new WorkspaceConflictException(
                "Target isolation must be sandbox or container.");
        }

        var source = BackendFor(registration.Isolation);
        var target = BackendFor(targetIsolation);
        if (targetIsolation == registration.Isolation)
        {
            await source.UpgradeEnvironmentAsync(workspaceId, cancellationToken);
            await VerifyRunnerAsync(source, workspaceId, cancellationToken);
            _metrics.RecordMigration();
            return;
        }

        var tempDirectory = Path.Combine(
            Path.GetTempPath(), "wh-migrate-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDirectory);
        var archive = Path.Combine(tempDirectory, "home.tar.gz");
        var migrated = registration with { Isolation = targetIsolation };
        var imported = false;
        try
        {
            await source.StopAsync(workspaceId, cancellationToken);
            await source.ExportHomeAsync(workspaceId, archive, cancellationToken);
            _registry.Register(migrated);
            await target.ImportHomeAsync(workspaceId, migrated, archive, cancellationToken);
            imported = true;
            await target.StartAsync(workspaceId, cancellationToken);
            await VerifyRunnerAsync(target, workspaceId, cancellationToken);
            try
            {
                await source.DeleteAsync(workspaceId, cancellationToken);
            }
            catch (Exception exception) when (
                exception is not OperationCanceledException)
            {
                Console.Error.WriteLine(
                    $"warning: migrated workspace {workspaceId:D} but deleting the " +
                    $"source {registration.Isolation} environment failed: {exception.Message}");
            }

            // The source driver's delete also removes the shared registry
            // entry; restore the migrated registration afterwards.
            _registry.Register(migrated);
            _metrics.RecordMigration();
        }
        catch
        {
            if (imported || _registry.IsolationOf(workspaceId) == targetIsolation)
            {
                try
                {
                    await target.DeleteAsync(workspaceId, cancellationToken);
                }
                catch (Exception)
                {
                    // Best-effort rollback: the original environment is kept.
                }
            }

            _registry.Register(registration);
            throw;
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
                // Temp cleanup is best-effort; the OS reaps /tmp eventually.
            }
        }
    }

    private async Task VerifyRunnerAsync(
        IWorkspaceRuntime driver, Guid workspaceId, CancellationToken cancellationToken)
    {
        for (var attempt = 0; attempt < 45; attempt++)
        {
            var diagnostic = await driver.DiagnosticAsync(workspaceId, cancellationToken);
            if (diagnostic.Runner == RunnerStatus.Ok) return;
            await Task.Delay(_runnerVerifyDelay, cancellationToken);
        }

        throw new WorkspaceConflictException(
            "The workspace runner did not become ready after migration.");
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
