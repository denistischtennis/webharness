using System.Diagnostics;

namespace WebHarness.Runtime.Tests;

public sealed class RoutingMigrationTests
{
    private static WorkspaceRegistration Registration(Guid id) =>
        new(id, "omp", "container", true, Guid.NewGuid(), [], true, "", "");

    private sealed class FakeBackend(WorkspaceRegistry registry, string label) : IWorkspaceRuntime
    {
        public List<string> Calls { get; } = [];
        public RunnerStatus DiagnosticRunner { get; set; } = RunnerStatus.Ok;
        public bool FailImport { get; set; }

        public Task VerifyAsync(CancellationToken cancellationToken) => Task.CompletedTask;

        public Task RegisterAsync(
            WorkspaceRegistration registration, CancellationToken cancellationToken)
        {
            registry.Register(registration);
            return Task.CompletedTask;
        }

        public Task<WorkspaceStatus> StatusAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            Task.FromResult(WorkspaceStatus.Running);

        public Task<RuntimeDiagnostic> DiagnosticAsync(
            Guid workspaceId, CancellationToken cancellationToken)
        {
            Calls.Add("diagnostic");
            return Task.FromResult(new RuntimeDiagnostic(
                WorkspaceStatus.Running, DiagnosticRunner, null, "img", "omp"));
        }

        public Task<WorkspaceStatus> StartAsync(
            Guid workspaceId, CancellationToken cancellationToken)
        {
            Calls.Add("start");
            return Task.FromResult(WorkspaceStatus.Running);
        }

        public Task<WorkspaceStatus> StopAsync(
            Guid workspaceId, CancellationToken cancellationToken)
        {
            Calls.Add("stop");
            return Task.FromResult(WorkspaceStatus.Stopped);
        }

        public Task DeleteAsync(Guid workspaceId, CancellationToken cancellationToken)
        {
            Calls.Add("delete");
            registry.Remove(workspaceId);
            return Task.CompletedTask;
        }

        public Task ExportHomeAsync(
            Guid workspaceId, string archivePath, CancellationToken cancellationToken)
        {
            Calls.Add("export");
            File.WriteAllText(archivePath, "archive-bytes");
            return Task.CompletedTask;
        }

        public Task ImportHomeAsync(
            Guid workspaceId,
            WorkspaceRegistration registration,
            string archivePath,
            CancellationToken cancellationToken)
        {
            Calls.Add("import");
            if (FailImport)
            {
                throw new WorkspaceConflictException("import failed");
            }

            if (!File.Exists(archivePath))
            {
                throw new WorkspaceConflictException("archive missing");
            }

            return Task.CompletedTask;
        }

        public Task UpgradeEnvironmentAsync(
            Guid workspaceId, CancellationToken cancellationToken)
        {
            Calls.Add("upgrade");
            return Task.CompletedTask;
        }

        public Task<EnvironmentInfo> EnvironmentInfoAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            Task.FromResult(new EnvironmentInfo(label, "fixture-env", 1234));

        public Task WaitUntilReadyAsync(
            Guid workspaceId, Guid sessionId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task WaitUntilRunnerReadyAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task<WorkspaceHandle> RequireRunningAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task<bool> RunnerBusyAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            Task.FromResult(false);

        public Task<CommandResult> ExecCaptureAsync(
            WorkspaceHandle handle,
            IReadOnlyList<string> arguments,
            string? input,
            CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Process ExecStream(WorkspaceHandle handle, IReadOnlyList<string> arguments) =>
            throw new NotImplementedException();

        public void SetAutoStop(Guid workspaceId, bool enabled)
        {
        }

        public void Touch(Guid workspaceId)
        {
        }

        public IDisposable Connect(Guid workspaceId, bool passive) =>
            throw new NotImplementedException();

        public Task<IReadOnlyList<Guid>> SweepIdleAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<Guid>>([]);

        public void Close()
        {
        }
    }

    private static (RoutingWorkspaceRuntime Router, FakeBackend Sandboxes, FakeBackend Containers,
        WorkspaceRegistry Registry) CreateRouter()
    {
        var registry = new WorkspaceRegistry();
        var sandboxes = new FakeBackend(registry, "template");
        var containers = new FakeBackend(registry, "image");
        var router = new RoutingWorkspaceRuntime(
            sandboxes, containers, registry, TimeSpan.FromMilliseconds(1));
        return (router, sandboxes, containers, registry);
    }

    [Fact]
    public async Task PlanDescribesCurrentAndTargetEnvironments()
    {
        var (router, _, _, registry) = CreateRouter();
        var id = Guid.NewGuid();
        registry.Register(Registration(id));

        var plan = await router.PlanMigrationAsync(id, CancellationToken.None);

        Assert.Equal("container", plan.CurrentIsolation);
        Assert.Equal("image", plan.EnvironmentLabel);
        Assert.Equal("fixture-env", plan.EnvironmentName);
        Assert.Equal(1234, plan.HomeBytes);
        Assert.Equal("sandbox", plan.TargetIsolation);
        Assert.NotEmpty(plan.Steps);
    }

    [Fact]
    public async Task UpgradeDelegatesToTheCurrentBackend()
    {
        var (router, _, containers, registry) = CreateRouter();
        var id = Guid.NewGuid();
        registry.Register(Registration(id));

        await router.MigrateAsync(id, new MigrationRequest(null), CancellationToken.None);

        Assert.Contains("upgrade", containers.Calls);
        Assert.Equal("container", registry.IsolationOf(id));
    }

    [Fact]
    public async Task IsolationMigrationMovesEnvironmentAndFlipsRegistry()
    {
        var (router, sandboxes, containers, registry) = CreateRouter();
        var id = Guid.NewGuid();
        registry.Register(Registration(id));

        await router.MigrateAsync(
            id, new MigrationRequest("sandbox"), CancellationToken.None);

        Assert.Equal("sandbox", registry.IsolationOf(id));
        Assert.Equal(
            ["stop", "export"], containers.Calls.Take(2).ToList());
        Assert.Contains("import", sandboxes.Calls);
        Assert.Contains("start", sandboxes.Calls);
        Assert.Contains("delete", containers.Calls);
    }

    [Fact]
    public async Task FailedImportRollsBackToTheOriginalEnvironment()
    {
        var (router, sandboxes, containers, registry) = CreateRouter();
        var id = Guid.NewGuid();
        registry.Register(Registration(id));
        sandboxes.FailImport = true;

        await Assert.ThrowsAsync<WorkspaceConflictException>(() =>
            router.MigrateAsync(id, new MigrationRequest("sandbox"), CancellationToken.None));

        Assert.Equal("container", registry.IsolationOf(id));
        Assert.Contains("delete", sandboxes.Calls);
        Assert.DoesNotContain("delete", containers.Calls);
    }

    [Fact]
    public async Task UnregisteredWorkspaceCannotMigrate()
    {
        var (router, _, _, _) = CreateRouter();

        await Assert.ThrowsAsync<WorkspaceConflictException>(() =>
            router.MigrateAsync(
                Guid.NewGuid(), new MigrationRequest("sandbox"), CancellationToken.None));
        await Assert.ThrowsAsync<WorkspaceConflictException>(() =>
            router.PlanMigrationAsync(Guid.NewGuid(), CancellationToken.None));
    }
}
