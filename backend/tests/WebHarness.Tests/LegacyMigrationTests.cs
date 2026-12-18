using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

[Collection(DatabaseCollectionDefinition.Name)]
public sealed class LegacyMigrationTests(PostgresFixture postgres)
{
    private static readonly Guid AdminId =
        Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid OwnerId =
        Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid SandboxWorkspaceId =
        Guid.Parse("33333333-3333-4333-8333-333333333333");
    private static readonly Guid ContainerWorkspaceId =
        Guid.Parse("44444444-4444-4444-8444-444444444444");
    private static readonly Guid ExplicitVpnId =
        Guid.Parse("55555555-5555-4555-8555-555555555555");
    private static readonly Guid SandboxSessionId =
        Guid.Parse("66666666-6666-4666-8666-666666666666");
    private static readonly Guid ContainerSessionId =
        Guid.Parse("77777777-7777-4777-8777-777777777777");
    private static readonly string[] SandboxPorts = ["5173", "8080"];
    private static readonly long[] AuditIds = [7L, 9L];

    [Fact]
    public async Task ImportsAccountsWorkspacesSettingsAndHistoryIdempotently()
    {
        var connectionString = await postgres.CreateDatabaseAsync();
        await using var db = PostgresFixture.CreateContext(connectionString);
        await db.Database.MigrateAsync();

        var stateDir = Path.Combine(
            Path.GetTempPath(), $"wh-legacy-{Guid.NewGuid():N}");
        Directory.CreateDirectory(stateDir);
        var sqlitePath = Path.Combine(stateDir, "accounts.sqlite");
        var now = DateTimeOffset.UtcNow;
        var createdAt = now.AddMinutes(-30);
        var archivedAt = now.AddMinutes(-10);
        var future = now.AddHours(1).ToUnixTimeMilliseconds();
        var past = now.AddHours(-1).ToUnixTimeMilliseconds();

        await CreateLegacyDatabaseAsync(
            sqlitePath, createdAt, archivedAt, future, past);

        var migration = new LegacyMigration(
            new WebHarnessOptions { StateDir = stateDir },
            db,
            new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes"));
        var report = await migration.RunAsync(sqlitePath, CancellationToken.None);

        Assert.Equal(2, report.Accounts);
        Assert.Equal(0, report.AccountsSkipped);
        Assert.Equal(2, report.Workspaces);
        Assert.Equal(2, report.WorkspaceSessions);
        Assert.Equal(2, report.Vpns);
        Assert.Equal(1, report.HarnessSettings);
        Assert.Equal(1, report.Invitations);
        Assert.Equal(1, report.Sessions);
        Assert.Equal(2, report.AuditEntries);
        Assert.Empty(report.Warnings);

        db.ChangeTracker.Clear();
        var admin = await db.Accounts.SingleAsync(x => x.Id == AdminId);
        Assert.Equal("admin", admin.Username);
        Assert.Equal(Roles.Admin, admin.Role);
        Assert.Equal("scrypt", admin.PasswordScheme);
        Assert.Equal("aabbccddeeff00112233445566778899", admin.Salt);
        Assert.Equal(new string('a', 64), admin.PasswordHash);
        Assert.True(admin.Disabled);
        Assert.Equal(3, admin.WorkspaceLimit);

        var sandbox = await db.Workspaces
            .Include(x => x.Sessions)
            .SingleAsync(x => x.Id == SandboxWorkspaceId);
        Assert.Equal("Sandbox workspace", sandbox.Name);
        Assert.Equal(HarnessIds.Omp, sandbox.Harness);
        Assert.Equal(Isolations.Sandbox, sandbox.Isolation);
        Assert.True(sandbox.AutoStop);
        Assert.Equal(SandboxPorts, sandbox.Ports);
        Assert.True(sandbox.VpnEnabled);
        Assert.NotNull(sandbox.VpnId);
        var derivedVpn = await db.Vpns.SingleAsync(x => x.Id == sandbox.VpnId);
        Assert.Equal(OwnerId, derivedVpn.AccountId);
        Assert.Equal("vpn.example.com", derivedVpn.Name);
        // Sealed at rest; the plaintext is only available through the secret box.
        var box = new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes");
        Assert.DoesNotContain("remote vpn.example.com 1194", derivedVpn.Config);
        Assert.StartsWith("v1:", derivedVpn.Config);
        Assert.Contains("remote vpn.example.com 1194", box.Open(derivedVpn.Config[3..]));
        Assert.Equal("certificate", box.Open(derivedVpn.Auth[3..]));
        var session = Assert.Single(sandbox.Sessions);
        Assert.Equal("Imported session", session.Name);
        Assert.Equal(
            createdAt.ToUnixTimeMilliseconds(),
            session.CreatedAt.ToUnixTimeMilliseconds());
        Assert.Equal(
            archivedAt.ToUnixTimeMilliseconds(),
            session.ArchivedAt?.ToUnixTimeMilliseconds());
        Assert.Equal("/workspace/project", session.Folder);

        var container = await db.Workspaces.SingleAsync(x => x.Id == ContainerWorkspaceId);
        Assert.Equal("Container workspace", container.Name);
        Assert.Equal(HarnessIds.Grok, container.Harness);
        Assert.Equal(Isolations.Container, container.Isolation);
        Assert.False(container.AutoStop);
        Assert.Equal(ExplicitVpnId, container.VpnId);
        Assert.False(container.VpnEnabled);
        Assert.Equal(ProvisioningStates.Failed, container.ProvisioningState);
        Assert.Equal(ProvisioningPhases.Runtime, container.ProvisioningPhase);
        Assert.Equal("image missing", container.ProvisioningError);
        Assert.NotNull(await db.Vpns.SingleOrDefaultAsync(x => x.Id == ExplicitVpnId));

        var setting = await db.AccountHarnessSettings.SingleAsync();
        Assert.Equal(OwnerId, setting.AccountId);
        Assert.Equal(HarnessIds.Omp, setting.Harness);
        using var settingsJson = JsonDocument.Parse(setting.Settings);
        Assert.Equal(
            "dark",
            settingsJson.RootElement.GetProperty("theme").GetString());

        var invitation = await db.Invitations.SingleAsync();
        Assert.Equal("invited", invitation.Username);
        Assert.Equal(Roles.Owner, invitation.Role);
        Assert.Equal(future, invitation.ExpiresAt.ToUnixTimeMilliseconds());

        var loginSession = await db.AccountSessions.SingleAsync();
        Assert.Equal(OwnerId, loginSession.AccountId);
        Assert.Equal(new string('b', 64), loginSession.TokenHash);
        Assert.Equal(future, loginSession.ExpiresAt.ToUnixTimeMilliseconds());

        var audit = await db.AuditEntries.OrderBy(x => x.Id).ToListAsync();
        Assert.Equal(AuditIds, audit.Select(x => x.Id));
        Assert.Equal("login", audit[0].Action);
        Assert.Equal("failed", audit[1].Outcome);

        var appended = new AuditEntry
        {
            At = now,
            ActorUsername = "admin",
            Action = "after-import",
            Target = "audit",
            Outcome = "success",
        };
        db.AuditEntries.Add(appended);
        await db.SaveChangesAsync();
        Assert.True(appended.Id > 9);

        db.ChangeTracker.Clear();
        var rerun = await migration.RunAsync(sqlitePath, CancellationToken.None);
        Assert.Equal(0, rerun.Accounts);
        Assert.Equal(2, rerun.AccountsSkipped);
        Assert.Equal(0, rerun.Workspaces);
        Assert.Equal(0, rerun.WorkspaceSessions);
        Assert.Equal(0, rerun.Vpns);
        Assert.Equal(0, rerun.HarnessSettings);
        Assert.Equal(0, rerun.Invitations);
        Assert.Equal(0, rerun.Sessions);
        Assert.Equal(0, rerun.AuditEntries);
        Assert.Equal(2, await db.Accounts.CountAsync());
        Assert.Equal(3, await db.AuditEntries.CountAsync());

        Directory.Delete(stateDir, recursive: true);
    }

    [Fact]
    public async Task SkipsSessionsOfSkippedWorkspacesWithoutAborting()
    {
        var connectionString = await postgres.CreateDatabaseAsync();
        await using var db = PostgresFixture.CreateContext(connectionString);
        await db.Database.MigrateAsync();

        var stateDir = Path.Combine(
            Path.GetTempPath(), $"wh-legacy-orphan-{Guid.NewGuid():N}");
        Directory.CreateDirectory(stateDir);
        var sqlitePath = Path.Combine(stateDir, "accounts.sqlite");
        var now = DateTimeOffset.UtcNow;
        await CreateLegacyDatabaseAsync(
            sqlitePath, now.AddMinutes(-30), now.AddMinutes(-10),
            now.AddHours(1).ToUnixTimeMilliseconds(),
            now.AddHours(-1).ToUnixTimeMilliseconds());

        // A workspace whose owner does not exist (skipped by the importer) plus
        // a session pointing at a workspace that is not there at all: both
        // sessions used to FK-abort the entire cutover transaction.
        var orphanWorkspaceId = Guid.Parse("88888888-8888-4888-8888-888888888888");
        var missingWorkspaceId = Guid.Parse("99999999-9999-4999-8999-999999999999");
        await using (var source = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = sqlitePath,
                Mode = SqliteOpenMode.ReadWrite,
            }.ToString()))
        {
            await source.OpenAsync();
            await using var command = source.CreateCommand();
            command.CommandText = """
                INSERT INTO workspaces (id, owner_id, name, harness, isolation)
                VALUES ($orphanWorkspace, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                        'Orphan workspace', 'omp', 'sandbox');
                INSERT INTO workspace_sessions (id, workspace_id, name, created_at)
                VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', $orphanWorkspace,
                        'Orphan session', $created),
                       ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', $missingWorkspace,
                        'Missing session', $created);
                """;
            command.Parameters.AddWithValue("$orphanWorkspace", orphanWorkspaceId.ToString("D"));
            command.Parameters.AddWithValue("$missingWorkspace", missingWorkspaceId.ToString("D"));
            command.Parameters.AddWithValue(
                "$created", now.AddMinutes(-5).ToUnixTimeMilliseconds());
            await command.ExecuteNonQueryAsync();
        }

        var migration = new LegacyMigration(
            new WebHarnessOptions { StateDir = stateDir },
            db,
            new AesGcmSecretBox("test-credential-key-with-at-least-32-bytes"));
        var report = await migration.RunAsync(sqlitePath, CancellationToken.None);

        Assert.Equal(2, report.Accounts);
        Assert.Equal(2, report.Workspaces);
        Assert.Equal(2, report.WorkspaceSessions);
        Assert.Contains(
            report.Warnings,
            warning => warning.Contains("Skipped workspace session"));
        Assert.Equal(2, await db.WorkspaceSessions.CountAsync());

        Directory.Delete(stateDir, recursive: true);
    }

    private static async Task CreateLegacyDatabaseAsync(
        string path,
        DateTimeOffset createdAt,
        DateTimeOffset archivedAt,
        long future,
        long past)
    {
        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWriteCreate,
        }.ToString();
        await using var source = new SqliteConnection(connectionString);
        await source.OpenAsync();
        await using var command = source.CreateCommand();
        command.CommandText = """
            CREATE TABLE accounts (
              id TEXT PRIMARY KEY,
              username TEXT NOT NULL UNIQUE,
              role TEXT NOT NULL,
              salt TEXT NOT NULL,
              password_hash TEXT NOT NULL,
              disabled INTEGER NOT NULL DEFAULT 0,
              workspace_limit INTEGER
            );
            CREATE TABLE workspaces (
              id TEXT PRIMARY KEY,
              owner_id TEXT NOT NULL,
              name TEXT NOT NULL DEFAULT 'Workspace',
              harness TEXT NOT NULL DEFAULT 'omp',
              isolation TEXT NOT NULL DEFAULT 'sandbox',
              auto_stop INTEGER NOT NULL DEFAULT 1,
              ports TEXT,
              vpn_enabled INTEGER NOT NULL DEFAULT 1,
              vpn_config TEXT,
              vpn_auth TEXT,
              vpn_id TEXT,
              provisioning_state TEXT NOT NULL DEFAULT 'ready',
              provisioning_phase TEXT NOT NULL DEFAULT 'ready',
              provisioning_error TEXT
            );
            CREATE TABLE workspace_sessions (
              id TEXT PRIMARY KEY,
              workspace_id TEXT NOT NULL,
              name TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              archived_at INTEGER,
              folder TEXT
            );
            CREATE TABLE account_harness_settings (
              account_id TEXT NOT NULL,
              harness TEXT NOT NULL,
              settings TEXT NOT NULL,
              PRIMARY KEY (account_id, harness)
            );
            CREATE TABLE vpns (
              id TEXT PRIMARY KEY,
              account_id TEXT NOT NULL,
              name TEXT NOT NULL,
              config TEXT NOT NULL,
              auth TEXT NOT NULL DEFAULT '',
              created_at INTEGER NOT NULL
            );
            CREATE TABLE invitations (
              digest TEXT PRIMARY KEY,
              username TEXT NOT NULL UNIQUE,
              role TEXT NOT NULL,
              expires_at INTEGER NOT NULL
            );
            CREATE TABLE sessions (
              digest TEXT PRIMARY KEY,
              account_id TEXT NOT NULL,
              expires_at INTEGER NOT NULL
            );
            CREATE TABLE audit (
              id INTEGER PRIMARY KEY,
              at TEXT NOT NULL,
              actor_username TEXT NOT NULL,
              action TEXT NOT NULL,
              target TEXT NOT NULL,
              outcome TEXT NOT NULL
            );
            """;
        await command.ExecuteNonQueryAsync();

        command.CommandText = """
            INSERT INTO accounts VALUES
              ('11111111-1111-4111-8111-111111111111', 'admin', 'admin',
               'aabbccddeeff00112233445566778899', $hash, 1, 3),
              ('22222222-2222-4222-8222-222222222222', 'owner', 'owner',
               'ffeeddccbbaa99887766554433221100', $hash, 0, NULL);
            INSERT INTO workspaces VALUES
              ('33333333-3333-4333-8333-333333333333',
               '22222222-2222-4222-8222-222222222222', 'Sandbox workspace',
               'omp', 'sandbox', 1, '["5173","8080"]', 1,
               'client
                dev tun
                remote vpn.example.com 1194', 'certificate', NULL,
               'ready', 'ready', NULL),
              ('44444444-4444-4444-8444-444444444444',
               '22222222-2222-4222-8222-222222222222', 'Container workspace',
               'grok', 'container', 0, '[]', 0, NULL, NULL,
               '55555555-5555-4555-8555-555555555555',
               'failed', 'runtime', 'image missing');
            INSERT INTO workspace_sessions VALUES
              ('66666666-6666-4666-8666-666666666666',
               '33333333-3333-4333-8333-333333333333', 'Imported session',
               $created, $archived, '/workspace/project'),
              ('77777777-7777-4777-8777-777777777777',
               '44444444-4444-4444-8444-444444444444', 'Container session',
               $created, NULL, '');
            INSERT INTO account_harness_settings VALUES
              ('22222222-2222-4222-8222-222222222222', 'omp', '{"theme":"dark"}');
            INSERT INTO vpns VALUES
              ('55555555-5555-4555-8555-555555555555',
               '22222222-2222-4222-8222-222222222222', 'office',
               'client
                remote office.example.com 443', 'secret', $created);
            INSERT INTO invitations VALUES
              ($invitation, 'invited', 'owner', $future),
              ($expiredInvitation, 'expired', 'owner', $past);
            INSERT INTO sessions VALUES
              ($session, '22222222-2222-4222-8222-222222222222', $future),
              ($expiredSession, '22222222-2222-4222-8222-222222222222', $past);
            INSERT INTO audit VALUES
              (7, '2026-12-12T10:00:00.000Z', 'owner', 'login', 'account', 'success'),
              (9, '2026-12-12T10:01:00.000Z', 'admin', 'delete', 'workspace', 'failed');
            """;
        command.Parameters.AddWithValue("$hash", new string('a', 64));
        command.Parameters.AddWithValue(
            "$created", createdAt.ToUnixTimeMilliseconds());
        command.Parameters.AddWithValue(
            "$archived", archivedAt.ToUnixTimeMilliseconds());
        command.Parameters.AddWithValue("$invitation", new string('c', 64));
        command.Parameters.AddWithValue("$expiredInvitation", new string('d', 64));
        command.Parameters.AddWithValue("$session", new string('b', 64));
        command.Parameters.AddWithValue("$expiredSession", new string('e', 64));
        command.Parameters.AddWithValue("$future", future);
        command.Parameters.AddWithValue("$past", past);
        await command.ExecuteNonQueryAsync();
    }
}
