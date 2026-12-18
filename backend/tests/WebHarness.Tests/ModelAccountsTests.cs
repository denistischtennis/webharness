using Microsoft.EntityFrameworkCore;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

[Collection(DatabaseCollectionDefinition.Name)]
public sealed class ModelAccountsTests : IAsyncLifetime
{
    private static readonly GatewayConfig Gateway = new(
    [
        new ProviderDefinition(
            "fixture",
            "Fixture",
            "http://127.0.0.1:4399",
            "api_key",
            "openai",
            [
                new ModelDefinition(
                    "free",
                    "Free model",
                    "free-upstream",
                    false,
                    [],
                    false,
                    128_000,
                    4096,
                    0,
                    0),
                new ModelDefinition(
                    "paid",
                    "Paid model",
                    "paid-upstream",
                    false,
                    [],
                    false,
                    128_000,
                    4096,
                    1,
                    2),
            ]),
        new ProviderDefinition(
            "anthropic-fixture",
            "Anthropic fixture",
            "http://127.0.0.1:4399",
            "api_key",
            "anthropic",
            [
                new ModelDefinition(
                    "claude",
                    "Claude model",
                    "claude-upstream",
                    false,
                    [],
                    false,
                    128_000,
                    4096,
                    1,
                    2),
            ]),
    ]);

    private readonly PostgresFixture _postgres;
    private WebHarnessDbContext _db = null!;
    private ModelAccountsService _models = null!;
    private readonly Guid _accountId = Guid.NewGuid();
    private readonly Guid _workspaceId = Guid.NewGuid();

    public ModelAccountsTests(PostgresFixture postgres) => _postgres = postgres;

    public async Task InitializeAsync()
    {
        var connection = await _postgres.CreateDatabaseAsync();
        _db = PostgresFixture.CreateContext(connection);
        await _db.Database.MigrateAsync();
        _models = new ModelAccountsService(
            _db,
            Gateway,
            new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes"),
            TimeProvider.System,
            new WebHarnessOptions
            {
                GatewaySecret = "test-gateway-secret-with-at-least-32-bytes!",
                CredentialKey = "test-credential-key-with-at-least-32-bytes",
            });
        await _models.EnsureAccountAsync(_accountId, CancellationToken.None);
        _db.Accounts.Add(new Account { Id = _accountId, Username = "owner" });
        _db.Workspaces.Add(new Workspace
        {
            Id = _workspaceId,
            OwnerId = _accountId,
            Harness = "grok",
        });
        await _db.SaveChangesAsync();
        await _models.RegisterWorkspaceAsync(
            _accountId,
            _workspaceId,
            "grok",
            CancellationToken.None);
    }

    public async Task DisposeAsync() => await _db.DisposeAsync();

    [Fact]
    public async Task WorkspaceCredentialsGrantOnlyCompatibleHarnesses()
    {
        var key = _models.WorkspaceKey(_workspaceId);

        var access = await _models.AuthenticateAsync(key, CancellationToken.None);

        Assert.Equal(_workspaceId, access.WorkspaceId);
        Assert.Equal(_accountId, access.AccountId);
        Assert.Equal("fixture/free", access.Model);
        Assert.Equal(["fixture/free", "fixture/paid"], access.Models);
    }

    [Fact]
    public async Task PreviousGatewaySecretIsAcceptedDuringRotationOverlap()
    {
        var rotated = new ModelAccountsService(
            _db,
            Gateway,
            new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes"),
            TimeProvider.System,
            new WebHarnessOptions
            {
                GatewaySecret = "rotated-gateway-secret-with-32-bytes!",
                GatewaySecretPrevious = "test-gateway-secret-with-at-least-32-bytes!",
                CredentialKey = "test-credential-key-with-at-least-32-bytes",
            });

        // Keys signed with the previous secret keep working during overlap...
        var oldKey = _models.WorkspaceKey(_workspaceId);
        Assert.Equal(
            _workspaceId,
            (await rotated.AuthenticateAsync(oldKey, CancellationToken.None)).WorkspaceId);
        // ...new keys are signed with the current secret...
        var newKey = rotated.WorkspaceKey(_workspaceId);
        Assert.Equal(
            _workspaceId,
            (await rotated.AuthenticateAsync(newKey, CancellationToken.None)).WorkspaceId);
        // ...and unrelated secrets are still rejected.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            rotated.AuthenticateAsync(
                Tokens.WorkspaceKey("unrelated-secret-with-32-bytes!!", _workspaceId),
                CancellationToken.None));

        Assert.Throws<InvalidOperationException>(() => new ModelAccountsService(
            _db,
            Gateway,
            new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes"),
            TimeProvider.System,
            new WebHarnessOptions
            {
                GatewaySecret = "rotated-gateway-secret-with-32-bytes!",
                GatewaySecretPrevious = "rotated-gateway-secret-with-32-bytes!",
                CredentialKey = "test-credential-key-with-at-least-32-bytes",
            }));
    }

    [Fact]
    public async Task WorkspaceCredentialsRejectWrongKeysAndRevokedAccounts()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _models.AuthenticateAsync("wh_not-a-key", CancellationToken.None));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _models.AuthenticateAsync(
                _models.WorkspaceKey(Guid.NewGuid()), CancellationToken.None));

        Assert.True(await _models.RevokeAsync(_accountId, CancellationToken.None));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _models.AuthenticateAsync(
                _models.WorkspaceKey(_workspaceId), CancellationToken.None));
    }

    [Fact]
    public async Task UnregisteredWorkspacesCannotUseTheGateway()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _models.AuthenticateAsync(
                _models.WorkspaceKey(Guid.NewGuid()), CancellationToken.None));
    }

    [Fact]
    public async Task BudgetAdmissionCountsSpendAndReservations()
    {
        await _models.SetBudgetAsync(_accountId, 1m, CancellationToken.None);

        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.False(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));

        await _models.SettleAsync(
            _accountId,
            _workspaceId,
            "fixture/paid",
            0.25m,
            0.10m,
            100,
            20,
            CancellationToken.None);

        var profile = await _models.ProfileAsync(_accountId, CancellationToken.None);
        Assert.Equal(0.10m, profile.SpendUsd);
        Assert.Equal(1m, profile.BudgetUsd);
        Assert.Equal(0.10m, await _models.WorkspaceSpendAsync(
            _workspaceId, CancellationToken.None));
        Assert.False(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));

        var usage = await _models.UsageReportAsync(
            _accountId,
            new WebHarness.Contracts.UsageReportRequest(
                null, null, null, null, 10),
            CancellationToken.None);
        var entry = Assert.Single(usage.Entries);
        Assert.Equal("fixture/paid", entry.Model);
        Assert.Equal(100, entry.InputTokens);
        Assert.Equal(20, entry.OutputTokens);
        Assert.Equal(0.10m, entry.CostUsd);
    }

    [Fact]
    public async Task SettlingRemovesTheReservation()
    {
        await _models.SetBudgetAsync(_accountId, 1m, CancellationToken.None);
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));

        await _models.SettleAsync(
            _accountId,
            _workspaceId,
            "fixture/paid",
            0.25m,
            0.30m,
            null,
            null,
            CancellationToken.None);

        var state = await _models.ProfileAsync(_accountId, CancellationToken.None);
        Assert.Equal(0.30m, state.SpendUsd);
        Assert.Equal(1m, state.BudgetUsd);
        Assert.Equal(0.30m, await _models.WorkspaceSpendAsync(
            _workspaceId, CancellationToken.None));
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
        Assert.False(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));
    }

    [Fact]
    public async Task ProviderSecretsRoundTripThroughTheDatabase()
    {
        await _models.ConnectProviderAsync(
            _accountId,
            "fixture",
            "api_key",
            "provider-secret",
            CancellationToken.None);

        var credential = await _models.ProviderCredentialAsync(
            _accountId, "fixture", CancellationToken.None);

        Assert.NotNull(credential);
        Assert.Equal("api_key", credential.Auth);
        Assert.Equal("provider-secret", credential.Secret);
        Assert.Contains(
            "fixture",
            await _models.ConnectedProvidersAsync(_accountId, CancellationToken.None));

        Assert.True(await _models.DisconnectProviderAsync(
            _accountId, "fixture", CancellationToken.None));
        Assert.Null(await _models.ProviderCredentialAsync(
            _accountId, "fixture", CancellationToken.None));
    }

    [Fact]
    public async Task ResetReservationsClearsCrashLeftovers()
    {
        await _models.SetBudgetAsync(_accountId, 1m, CancellationToken.None);
        Assert.True(await _models.ReserveAsync(
            _accountId, 0.25m, CancellationToken.None));

        Assert.Equal(1, await _models.ResetReservationsAsync(CancellationToken.None));

        var state = await _models.ProfileAsync(_accountId, CancellationToken.None);
        Assert.Equal(0m, state.SpendUsd);
        Assert.Equal(1m, state.BudgetUsd);
    }

    [Fact]
    public void FreeModelsDoNotReserveBudget()
    {
        Assert.Equal(0m, ModelAccountsService.ReservationFor(
            Gateway.Providers[0].Models[0]));
        Assert.Equal(0.25m, ModelAccountsService.ReservationFor(
            Gateway.Providers[0].Models[1]));
    }
}
