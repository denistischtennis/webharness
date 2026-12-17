using System.Diagnostics;
using System.Text.Json;

namespace WebHarness.Runtime.Tests;

public sealed class WorkspaceRegistryTests : IDisposable
{
    private readonly string _directory =
        Path.Combine(Path.GetTempPath(), $"wh-registry-{Guid.NewGuid():N}");
    private readonly string _path;

    public WorkspaceRegistryTests()
    {
        Directory.CreateDirectory(_directory);
        _path = Path.Combine(_directory, "registrations.json");
    }

    public void Dispose() => Directory.Delete(_directory, recursive: true);

    private static WorkspaceRegistration Registration(
        Guid id,
        string isolation = "container",
        IReadOnlyList<string>? ports = null,
        bool vpnEnabled = true) =>
        new(
            id,
            "omp",
            isolation,
            true,
            Guid.NewGuid(),
            ports ?? ["8080:80"],
            vpnEnabled,
            "client\nremote se.example.net 443\n",
            "user\npass");

    [Fact]
    public void RegisterStoresAndProjectsRegistrationFields()
    {
        var registry = new WorkspaceRegistry();
        var id = Guid.NewGuid();
        var registration = Registration(id);

        Assert.True(registry.Register(registration));
        Assert.False(registry.Register(registration));

        Assert.True(registry.TryGet(id, out var stored));
        Assert.Equal(registration, stored);
        Assert.Equal("omp", registry.HarnessOf(id));
        Assert.Equal(registration.AccountId, registry.AccountOf(id));
        Assert.Equal(["8080:80"], registry.PortsOf(id));
        Assert.Equal("container", registry.IsolationOf(id));
        var vpn = registry.VpnOf(id);
        Assert.NotNull(vpn);
        Assert.True(vpn.Enabled);
        Assert.Equal("client\nremote se.example.net 443\n", vpn.Config);
        Assert.Equal("user\npass", vpn.Auth);
    }

    [Fact]
    public void UnknownWorkspacesFallBackLikeTheDriversDid()
    {
        var registry = new WorkspaceRegistry();
        var id = Guid.NewGuid();

        Assert.Equal("omp", registry.HarnessOf(id));
        Assert.Null(registry.AccountOf(id));
        Assert.Empty(registry.PortsOf(id));
        Assert.Null(registry.VpnOf(id));
        Assert.Null(registry.IsolationOf(id));
        Assert.False(registry.Remove(id));
    }

    [Fact]
    public void ChangedRegistrationsAreDetectedByValue()
    {
        var registry = new WorkspaceRegistry();
        var id = Guid.NewGuid();
        var registration = Registration(id);
        registry.Register(registration);

        var sameButNewList = registration with { Ports = ["8080:80"] };
        Assert.False(registry.Register(sameButNewList));

        var changedPorts = registration with { Ports = ["9090:80"] };
        Assert.True(registry.Register(changedPorts));

        var changedVpn = changedPorts with { VpnEnabled = false };
        Assert.True(registry.Register(changedVpn));
    }

    [Fact]
    public void SnapshotRoundTripsThroughDiskAndRemovalPersists()
    {
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var registry = new WorkspaceRegistry(_path);
        registry.Register(Registration(first));
        registry.Register(Registration(second, isolation: "sandbox", ports: []));

        var reloaded = new WorkspaceRegistry(_path);
        Assert.Equal(2, reloaded.Load());
        Assert.Equal("container", reloaded.IsolationOf(first));
        Assert.Equal("sandbox", reloaded.IsolationOf(second));
        Assert.Empty(reloaded.PortsOf(second));

        Assert.True(reloaded.Remove(first));
        var again = new WorkspaceRegistry(_path);
        Assert.Equal(1, again.Load());
        Assert.False(again.Contains(first));
        Assert.Contains("\"isolation\":\"sandbox\"", File.ReadAllText(_path));
    }

    [Fact]
    public void SnapshotIsWrittenOwnerOnly()
    {
        if (!OperatingSystem.IsLinux())
        {
            return;
        }

        var registry = new WorkspaceRegistry(_path);
        registry.Register(Registration(Guid.NewGuid()));

        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite,
            File.GetUnixFileMode(_path));
    }

    [Fact]
    public void LoadTightensPermissionsOnALegacyReadableSnapshot()
    {
        if (!OperatingSystem.IsLinux())
        {
            return;
        }

        var registry = new WorkspaceRegistry(_path);
        registry.Register(Registration(Guid.NewGuid()));
        File.SetUnixFileMode(
            _path,
            UnixFileMode.UserRead | UnixFileMode.UserWrite |
            UnixFileMode.GroupRead | UnixFileMode.OtherRead);

        var reloaded = new WorkspaceRegistry(_path);
        Assert.Equal(1, reloaded.Load());
        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite,
            File.GetUnixFileMode(_path));
    }

    [Fact]
    public void LoadReturnsZeroForMissingSnapshotAndThrowsForCorruptOne()
    {
        Assert.Equal(0, new WorkspaceRegistry(_path).Load());

        File.WriteAllText(_path, "{not json");
        Assert.Throws<JsonException>(() => new WorkspaceRegistry(_path).Load());
    }

    [Fact]
    public async Task RoutingRecoversBackendChoiceFromPersistedRegistryWithoutReregistering()
    {
        var containerId = Guid.NewGuid();
        var sandboxId = Guid.NewGuid();
        var firstRegistry = new WorkspaceRegistry(_path);
        var firstSandboxes = new FakeRuntime(firstRegistry);
        var firstContainers = new FakeRuntime(firstRegistry);
        var firstRouter = new RoutingWorkspaceRuntime(
            firstSandboxes, firstContainers, firstRegistry);
        await firstRouter.RegisterAsync(
            Registration(containerId, isolation: "container"), CancellationToken.None);
        await firstRouter.RegisterAsync(
            Registration(sandboxId, isolation: "sandbox"), CancellationToken.None);

        // Simulate a runtime restart: fresh drivers and router, same snapshot.
        var restoredRegistry = new WorkspaceRegistry(_path);
        Assert.Equal(2, restoredRegistry.Load());
        var sandboxes = new FakeRuntime(restoredRegistry);
        var containers = new FakeRuntime(restoredRegistry);
        using var router = new RoutingWorkspaceRuntime(sandboxes, containers, restoredRegistry);

        await router.StatusAsync(containerId, CancellationToken.None);
        await router.StatusAsync(sandboxId, CancellationToken.None);
        Assert.Equal([containerId], containers.StatusCalls);
        Assert.Equal([sandboxId], sandboxes.StatusCalls);

        await Assert.ThrowsAsync<WorkspaceConflictException>(() =>
            router.StartAsync(Guid.NewGuid(), CancellationToken.None));
        Assert.False(await router.RunnerBusyAsync(Guid.NewGuid(), CancellationToken.None));
    }

    private sealed class FakeRuntime(WorkspaceRegistry registry) : IWorkspaceRuntime
    {
        public List<Guid> StatusCalls { get; } = [];

        public Task VerifyAsync(CancellationToken cancellationToken) => Task.CompletedTask;

        public Task RegisterAsync(
            WorkspaceRegistration registration, CancellationToken cancellationToken)
        {
            // Real drivers store the registration in the shared registry.
            registry.Register(registration);
            return Task.CompletedTask;
        }

        public Task<WorkspaceStatus> StatusAsync(
            Guid workspaceId, CancellationToken cancellationToken)
        {
            StatusCalls.Add(workspaceId);
            return Task.FromResult(WorkspaceStatus.Running);
        }

        public Task<RuntimeDiagnostic> DiagnosticAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task<WorkspaceStatus> StartAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task WaitUntilReadyAsync(
            Guid workspaceId, Guid sessionId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task WaitUntilRunnerReadyAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task<WorkspaceStatus> StopAsync(
            Guid workspaceId, CancellationToken cancellationToken) =>
            throw new NotImplementedException();

        public Task DeleteAsync(Guid workspaceId, CancellationToken cancellationToken) =>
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
}
