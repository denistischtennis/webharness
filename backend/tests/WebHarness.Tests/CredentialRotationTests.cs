using Microsoft.EntityFrameworkCore;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

[Collection(DatabaseCollectionDefinition.Name)]
public sealed class CredentialRotationTests : IAsyncLifetime
{
    private const string OldKey = "old-credential-key-with-at-least-32-bytes!";
    private const string NewKey = "new-credential-key-with-at-least-32-bytes!";

    private readonly PostgresFixture _postgres;
    private string _connectionString = "";
    private WebHarnessDbContext _db = null!;
    private readonly Guid _accountId = Guid.NewGuid();

    public CredentialRotationTests(PostgresFixture postgres) => _postgres = postgres;

    public async Task InitializeAsync()
    {
        _connectionString = await _postgres.CreateDatabaseAsync();
        _db = PostgresFixture.CreateContext(_connectionString);
        await _db.Database.MigrateAsync();
        var (passwordHash, passwordSalt) =
            PasswordService.CreateCredential("rotation-test-password");
        _db.Accounts.Add(new Account
        {
            Id = _accountId,
            Username = "rotator",
            Role = Roles.Owner,
            PasswordHash = passwordHash,
            PasswordScheme = PasswordService.ScryptScheme,
            Salt = passwordSalt,
            CreatedAt = DateTimeOffset.UtcNow,
        });
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
    }

    public async Task DisposeAsync() => await _db.DisposeAsync();

    private async Task SeedAsync(AesGcmSecretBox box)
    {
        _db.ProviderConnections.Add(new ProviderConnection
        {
            AccountId = _accountId,
            ProviderId = "fixture",
            Auth = "api_key",
            Credential = box.Seal("provider-secret-value"),
            CreatedAt = DateTimeOffset.UtcNow,
        });
        _db.Vpns.Add(new Vpn
        {
            Id = Guid.NewGuid(),
            AccountId = _accountId,
            Name = "edge",
            Config = box.Seal("client\nremote se.example.net 443\n"),
            Auth = box.Seal("vpn-user\nvpn-pass"),
            CreatedAt = DateTimeOffset.UtcNow,
        });
        _db.Vpns.Add(new Vpn
        {
            Id = Guid.NewGuid(),
            AccountId = _accountId,
            Name = "no-auth",
            Config = box.Seal("client\nremote ch.example.net 443\n"),
            Auth = "",
            CreatedAt = DateTimeOffset.UtcNow,
        });
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();
    }

    [Fact]
    public async Task RotationResealsProviderAndVpnSecretsWithTheNewKey()
    {
        var oldBox = new AesGcmSecretBox(OldKey);
        var newBox = new AesGcmSecretBox(NewKey);
        await SeedAsync(oldBox);

        var result = await new CredentialRotationService(_db, oldBox, newBox)
            .RotateAsync(CancellationToken.None);

        Assert.Equal(1, result.ProviderCredentials);
        Assert.Equal(3, result.VpnValues);
        _db.ChangeTracker.Clear();

        var connection = await _db.ProviderConnections.SingleAsync();
        Assert.Equal("provider-secret-value", newBox.Open(connection.Credential));
        Assert.ThrowsAny<Exception>(() => oldBox.Open(connection.Credential));

        var vpns = await _db.Vpns.ToListAsync();
        var edge = vpns.Single(vpn => vpn.Name == "edge");
        Assert.StartsWith("v1:", edge.Config);
        Assert.Equal("client\nremote se.example.net 443\n", newBox.Open(edge.Config[3..]));
        Assert.Equal("vpn-user\nvpn-pass", newBox.Open(edge.Auth[3..]));
        var noAuth = vpns.Single(vpn => vpn.Name == "no-auth");
        Assert.Equal("client\nremote ch.example.net 443\n", newBox.Open(noAuth.Config[3..]));
        Assert.Equal("", noAuth.Auth);
    }

    [Fact]
    public async Task RotationAbortsUnchangedWhenAValueDoesNotOpenWithThePreviousKey()
    {
        var oldBox = new AesGcmSecretBox(OldKey);
        var newBox = new AesGcmSecretBox(NewKey);
        var foreignBox = new AesGcmSecretBox("foreign-credential-key-with-32-bytes");
        await SeedAsync(oldBox);
        var foreign = foreignBox.Seal("foreign-secret");
        _db.ProviderConnections.Add(new ProviderConnection
        {
            AccountId = _accountId,
            ProviderId = "foreign",
            Auth = "api_key",
            Credential = foreign,
            CreatedAt = DateTimeOffset.UtcNow,
        });
        await _db.SaveChangesAsync();
        _db.ChangeTracker.Clear();

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            new CredentialRotationService(_db, oldBox, newBox)
                .RotateAsync(CancellationToken.None));

        // Fresh context: nothing was resealed — the abort rolled back.
        var verifyDb = PostgresFixture.CreateContext(_connectionString);
        await using var _ = verifyDb;
        var connection = await verifyDb.ProviderConnections
            .SingleAsync(candidate => candidate.ProviderId == "fixture");
        Assert.Equal("provider-secret-value", oldBox.Open(connection.Credential));
        var foreignRow = await verifyDb.ProviderConnections
            .SingleAsync(candidate => candidate.ProviderId == "foreign");
        Assert.Equal(foreign, foreignRow.Credential);
    }
}
