using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Infrastructure.Accounts;

public sealed record LegacyMigrationReport
{
    public int Accounts { get; init; }
    public int AccountsSkipped { get; init; }
    public int Workspaces { get; init; }
    public int WorkspaceSessions { get; init; }
    public int Vpns { get; init; }
    public int HarnessSettings { get; init; }
    public int Invitations { get; init; }
    public int Sessions { get; init; }
    public int AuditEntries { get; init; }
    public IReadOnlyList<string> Warnings { get; init; } = [];
}

/// <summary>
/// Imports the account-mode SQLite database into the EF Core schema. The
/// importer is idempotent: every insert keeps an existing row, so it can run
/// once per cutover attempt without duplicating accounts or audit history.
/// </summary>
public sealed class LegacyMigration(
    WebHarnessOptions options, WebHarnessDbContext db, ISecretBox box)
{
    private const int MaxWarnings = 50;

    public async Task<LegacyMigrationReport> RunAsync(
        string? sqlitePath,
        CancellationToken cancellationToken)
    {
        var path = Path.GetFullPath(
            sqlitePath ?? Path.Combine(options.StateDir, "accounts.sqlite"));
        if (!File.Exists(path))
        {
            throw new FileNotFoundException(
                $"The legacy SQLite database was not found at {path}.", path);
        }

        var counts = new Counts();
        var warnings = new List<string>();
        var now = DateTimeOffset.UtcNow;

        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await using var source = await OpenAsync(path, cancellationToken);

        var identities = new Dictionary<string, string>(StringComparer.Ordinal);
        var usedUsernames = new HashSet<string>(StringComparer.Ordinal);
        // Seed with Postgres usernames so a derived name colliding with a
        // pre-existing unrelated account gets a suffix instead of a skip.
        foreach (var existing in await db.Accounts.AsNoTracking()
            .Select(account => account.Username)
            .ToListAsync(cancellationToken))
        {
            usedUsernames.Add(existing);
        }
        var accountIds = await ExistingIdsAsync("accounts", cancellationToken);
        await ImportAccountsAsync(
            source, now, counts, warnings, accountIds,
            identities, usedUsernames, cancellationToken);

        var vpnIds = await ExistingIdsAsync("vpns", cancellationToken);
        await ImportVpnsAsync(
            source, counts, warnings, accountIds, vpnIds, cancellationToken);

        var workspaceRows = await ReadWorkspacesAsync(
            source, counts, warnings, accountIds, cancellationToken);
        await ImportDerivedVpnsAsync(
            workspaceRows, counts, warnings, accountIds, vpnIds,
            cancellationToken);
        await ImportWorkspacesAsync(
            workspaceRows, now, counts, warnings, vpnIds,
            cancellationToken);

        var knownWorkspaceIds = await ExistingIdsAsync("workspaces", cancellationToken);
        foreach (var row in workspaceRows) knownWorkspaceIds.Add(row.Id);
        await ImportWorkspaceSessionsAsync(
            source, now, counts, warnings, knownWorkspaceIds, cancellationToken);
        await ImportHarnessSettingsAsync(
            source, counts, warnings, accountIds, cancellationToken);
        await ImportInvitationsAsync(
            source, now, counts, warnings, identities, usedUsernames, cancellationToken);
        await ImportSessionsAsync(
            source, now, counts, warnings, accountIds, cancellationToken);
        await ImportAuditAsync(
            source, now, counts, warnings, identities, cancellationToken);

        await SyncAuditSequenceAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        return new LegacyMigrationReport
        {
            Accounts = counts.Accounts,
            AccountsSkipped = counts.AccountsSkipped,
            Workspaces = counts.Workspaces,
            WorkspaceSessions = counts.WorkspaceSessions,
            Vpns = counts.Vpns,
            HarnessSettings = counts.HarnessSettings,
            Invitations = counts.Invitations,
            Sessions = counts.Sessions,
            AuditEntries = counts.AuditEntries,
            Warnings = warnings,
        };
    }

    private static async Task<SqliteConnection> OpenAsync(
        string path,
        CancellationToken cancellationToken)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadOnly,
            Cache = SqliteCacheMode.Shared,
            DefaultTimeout = 5,
        }.ToString());
        await connection.OpenAsync(cancellationToken);
        return connection;
    }

    private async Task<HashSet<Guid>> ExistingIdsAsync(
        string table,
        CancellationToken cancellationToken)
    {
        var connection = db.Database.GetDbConnection();
        await using var command = connection.CreateCommand();
        command.CommandText = $"SELECT id FROM public.{table}";
        var ids = new HashSet<Guid>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            if (reader.GetValue(0) is Guid id) ids.Add(id);
        }
        return ids;
    }

    /// <summary>
    /// Derives a username from a legacy email identity and reserves it, appending
    /// `-2`, `-3`, … for collisions exactly as the SQLite host did.
    /// </summary>
    public static string LegacyUsername(string identity, ISet<string> used)
    {
        // Mirror the TS legacyUsername exactly: collapse invalid runs to one
        // '-', trim non-alphanumerics from the edges, then suffix without
        // shrinking short names ("bob" -> "bob-2", never "b-2").
        var local = identity.Split('@')[0]!.ToLowerInvariant();
        var stem = new StringBuilder(local.Length);
        var inInvalidRun = false;
        foreach (var character in local)
        {
            if (char.IsAsciiLetterOrDigit(character) || character is '.' or '_' or '-')
            {
                stem.Append(character);
                inInvalidRun = false;
            }
            else if (!inInvalidRun)
            {
                stem.Append('-');
                inInvalidRun = true;
            }
        }

        var stemText = stem.ToString();
        var start = 0;
        while (start < stemText.Length && !char.IsAsciiLetterOrDigit(stemText[start]))
            start++;
        var end = stemText.Length;
        while (end > start &&
            !(char.IsAsciiLetterOrDigit(stemText[end - 1]) ||
              stemText[end - 1] is '.' or '_' or '-'))
        {
            end--;
        }
        var value = stemText[start..end];
        if (value.Length > Limits.UsernameMax) value = value[..Limits.UsernameMax];
        if (value.Length == 0) value = "user";
        var username = value;
        for (var suffix = 2; used.Contains(username); suffix += 1)
        {
            var label = suffix.ToString(CultureInfo.InvariantCulture);
            var keep = Math.Min(value.Length, Limits.UsernameMax - label.Length - 1);
            username = $"{value[..Math.Max(0, keep)]}-{label}";
        }
        used.Add(username);
        return username;
    }

    private async Task ImportAccountsAsync(
        SqliteConnection source,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        Dictionary<string, string> identities,
        HashSet<string> usedUsernames,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "accounts", cancellationToken))
            throw new InvalidOperationException(
                "The legacy SQLite database has no accounts table.");

        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM accounts ORDER BY id";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var id = GuidValue(reader, "id");
            var stored = Text(reader, "username")?.Trim().ToLowerInvariant();
            var email = Text(reader, "email");
            var username = !string.IsNullOrEmpty(stored)
                ? stored
                : string.IsNullOrEmpty(email)
                    ? null
                    : LegacyUsername(email!, usedUsernames);
            if (id is null || string.IsNullOrEmpty(username) ||
                username.Length > Limits.UsernameMax)
            {
                Warn(warnings, $"Skipped account row with invalid id or username '{username}'.");
                counts.AccountsSkipped++;
                continue;
            }

            usedUsernames.Add(username!);
            if (!string.IsNullOrEmpty(email)) identities[email!] = username!;
            var role = Text(reader, "role");
            if (role is not (Roles.Admin or Roles.Owner))
            {
                Warn(warnings, $"Skipped account '{username}' with role '{role}'.");
                counts.AccountsSkipped++;
                continue;
            }
            var salt = Text(reader, "salt");
            var passwordHash = Text(reader, "password_hash");
            if (string.IsNullOrEmpty(salt) || string.IsNullOrEmpty(passwordHash))
            {
                Warn(warnings, $"Skipped account '{username}' without a password hash.");
                counts.AccountsSkipped++;
                continue;
            }

            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.accounts
                    (id, username, role, password_hash, password_scheme, salt,
                     disabled, workspace_limit, created_at)
                VALUES
                    ({id.Value}, {username}, {role}, {passwordHash}, {"scrypt"},
                     {salt}, {Integer(reader, "disabled") is 1},
                     {(int?)Integer(reader, "workspace_limit")}, {now})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0)
            {
                counts.Accounts++;
                accountIds.Add(id.Value);
            }
            else
            {
                counts.AccountsSkipped++;
                var alreadyImported = await db.Accounts.AsNoTracking().AnyAsync(
                    account => account.Id == id.Value &&
                        account.Username == username,
                    cancellationToken);
                if (!alreadyImported)
                {
                    Warn(warnings,
                        $"Account '{username}' conflicts with an existing account; kept the existing row.");
                }
            }
        }
    }

    private async Task ImportVpnsAsync(
        SqliteConnection source,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        HashSet<Guid> vpnIds,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "vpns", cancellationToken)) return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM vpns";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var id = GuidValue(reader, "id");
            var accountId = GuidValue(reader, "account_id");
            if (id is null || accountId is null || !accountIds.Contains(accountId.Value))
            {
                Warn(warnings, "Skipped VPN row without a known account.");
                continue;
            }
            var config = Text(reader, "config");
            if (string.IsNullOrEmpty(config)) continue;
            var name = Truncate(Text(reader, "name"), 80) is { Length: > 0 } value
                ? value
                : "VPN";
            var auth = Text(reader, "auth") ?? "";
            var createdAt = FromUnixMilliseconds(Integer(reader, "created_at"))
                ?? DateTimeOffset.UtcNow;
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.vpns
                    (id, account_id, name, config, auth, created_at)
                VALUES
                    ({id.Value}, {accountId.Value}, {name}, {SealSecret(config)},
                     {SealSecret(auth)}, {createdAt})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0)
            {
                counts.Vpns++;
                vpnIds.Add(id.Value);
            }
        }
    }

    private static async Task<List<WorkspaceRow>> ReadWorkspacesAsync(
        SqliteConnection source,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        CancellationToken cancellationToken)
    {
        var rows = new List<WorkspaceRow>();
        if (!await TableExistsAsync(source, "workspaces", cancellationToken))
            return rows;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM workspaces";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var id = GuidValue(reader, "id");
            var ownerId = GuidValue(reader, "owner_id");
            if (id is null || ownerId is null || !accountIds.Contains(ownerId.Value))
            {
                Warn(warnings, "Skipped workspace row without a known owner.");
                counts.WorkspacesSkipped++;
                continue;
            }
            var isolation = Text(reader, "isolation") is { Length: > 0 } value
                ? value
                : Isolations.Sandbox;
            if (isolation is not (Isolations.Sandbox or Isolations.Container))
            {
                Warn(warnings, $"Skipped workspace {id:D} with isolation '{isolation}'.");
                counts.WorkspacesSkipped++;
                continue;
            }
            var harness = Text(reader, "harness") is { Length: > 0 } harnessValue
                ? harnessValue
                : HarnessIds.Omp;
            if (harness is not (HarnessIds.Omp or HarnessIds.Grok))
            {
                Warn(warnings, $"Skipped workspace {id:D} with harness '{harness}'.");
                counts.WorkspacesSkipped++;
                continue;
            }

            rows.Add(new WorkspaceRow
            {
                Id = id.Value,
                OwnerId = ownerId.Value,
                Name = Truncate(Text(reader, "name"), 80) is { Length: > 0 } name
                    ? name
                    : "Workspace",
                Harness = harness,
                Isolation = isolation,
                AutoStop = Integer(reader, "auto_stop") is not 0,
                PortsJson = NormalizePorts(Text(reader, "ports"), warnings, id.Value),
                VpnId = GuidValue(reader, "vpn_id"),
                VpnEnabled = Integer(reader, "vpn_enabled") is not 0,
                VpnConfig = Text(reader, "vpn_config") ?? "",
                VpnAuth = Text(reader, "vpn_auth") ?? "",
                ProvisioningState = NormalizeProvisioningState(
                    Text(reader, "provisioning_state"), warnings, id.Value),
                ProvisioningPhase = Truncate(Text(reader, "provisioning_phase"), 32) is
                { Length: > 0 } phase
                    ? phase
                    : ProvisioningPhases.Ready,
                ProvisioningError = Truncate(
                    Text(reader, "provisioning_error"), 500),
            });
        }
        return rows;
    }

    private async Task ImportDerivedVpnsAsync(
        List<WorkspaceRow> rows,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        HashSet<Guid> vpnIds,
        CancellationToken cancellationToken)
    {
        foreach (var row in rows)
        {
            if (row.VpnId is not null || row.VpnConfig.Length == 0 ||
                !accountIds.Contains(row.OwnerId)) continue;
            var id = DeterministicVpnId(row.OwnerId, row.VpnConfig, row.VpnAuth);
            if (!vpnIds.Add(id)) continue;
            var name = Truncate(
                GatewayName(row.VpnConfig) is { Length: > 0 } gateway
                    ? gateway
                    : $"{row.Name} VPN",
                80) is { Length: > 0 } label
                ? label
                : "VPN";
            var createdAt = DateTimeOffset.UtcNow;
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.vpns
                    (id, account_id, name, config, auth, created_at)
                VALUES
                    ({id}, {row.OwnerId}, {name}, {SealSecret(row.VpnConfig)},
                     {SealSecret(row.VpnAuth)}, {createdAt})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0)
            {
                counts.Vpns++;
            }
            else
            {
                vpnIds.Remove(id);
            }
        }
        foreach (var row in rows)
        {
            if (row.VpnId is null && row.VpnConfig.Length > 0)
            {
                var id = DeterministicVpnId(row.OwnerId, row.VpnConfig, row.VpnAuth);
                if (vpnIds.Contains(id)) row.VpnId = id;
            }
        }
        foreach (var row in rows)
        {
            if (row.VpnId is not null && !vpnIds.Contains(row.VpnId.Value))
            {
                Warn(warnings,
                    $"Workspace {row.Id:D} referenced a VPN that does not exist; detached it.");
                row.VpnId = null;
            }
        }
    }

    private async Task ImportWorkspacesAsync(
        List<WorkspaceRow> rows,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> vpnIds,
        CancellationToken cancellationToken)
    {
        foreach (var row in rows)
        {
            if (row.VpnId is not null && !vpnIds.Contains(row.VpnId.Value))
                row.VpnId = null;
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.workspaces
                    (id, owner_id, name, harness, isolation, auto_stop, ports,
                     vpn_id, vpn_enabled, provisioning_state, provisioning_phase,
                     provisioning_error, created_at)
                VALUES
                    ({row.Id}, {row.OwnerId}, {row.Name}, {row.Harness},
                     {row.Isolation}, {row.AutoStop}, CAST({row.PortsJson} AS jsonb),
                     {row.VpnId}, {row.VpnEnabled}, {row.ProvisioningState},
                     {row.ProvisioningPhase}, {row.ProvisioningError}, {now})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.Workspaces++;
        }
    }

    private async Task ImportWorkspaceSessionsAsync(
        SqliteConnection source,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> knownWorkspaceIds,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "workspace_sessions", cancellationToken))
            return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM workspace_sessions";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var id = GuidValue(reader, "id");
            var workspaceId = GuidValue(reader, "workspace_id");
            if (id is null || workspaceId is null ||
                !knownWorkspaceIds.Contains(workspaceId.Value))
            {
                // Orphaned sessions (workspace skipped above) would FK-abort the
                // whole import transaction; skip with a warning like siblings do.
                Warn(warnings, "Skipped workspace session with an invalid id.");
                continue;
            }
            var createdAt = FromUnixMilliseconds(Integer(reader, "created_at"))
                ?? now;
            var archivedAt = FromUnixMilliseconds(Integer(reader, "archived_at"));
            var name = Truncate(Text(reader, "name"), 80) is { Length: > 0 } label
                ? label
                : "Session 1";
            var folder = Truncate(Text(reader, "folder"), 1024) ?? "";
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.workspace_sessions
                    (id, workspace_id, name, created_at, archived_at, folder)
                VALUES
                    ({id.Value}, {workspaceId.Value}, {name}, {createdAt},
                     {archivedAt}, {folder})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.WorkspaceSessions++;
        }
    }

    private async Task ImportHarnessSettingsAsync(
        SqliteConnection source,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "account_harness_settings", cancellationToken))
            return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM account_harness_settings";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var accountId = GuidValue(reader, "account_id");
            var harness = Text(reader, "harness");
            if (accountId is null || !accountIds.Contains(accountId.Value) ||
                string.IsNullOrEmpty(harness) || harness.Length > 32)
            {
                Warn(warnings, "Skipped harness settings without a known account.");
                continue;
            }
            var settings = Text(reader, "settings") ?? "";
            try
            {
                using var document = JsonDocument.Parse(settings);
            }
            catch (JsonException)
            {
                Warn(warnings,
                    $"Replaced invalid settings JSON for account {accountId:D}, harness '{harness}'.");
                settings = "{}";
            }
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.account_harness_settings
                    (account_id, harness, settings)
                VALUES
                    ({accountId.Value}, {harness}, CAST({settings} AS jsonb))
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.HarnessSettings++;
        }
    }

    private async Task ImportInvitationsAsync(
        SqliteConnection source,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        Dictionary<string, string> identities,
        HashSet<string> usedUsernames,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "invitations", cancellationToken)) return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM invitations";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var digest = Text(reader, "digest");
            var stored = Text(reader, "username");
            var email = Text(reader, "email");
            var username = !string.IsNullOrEmpty(stored)
                ? stored.Trim().ToLowerInvariant()
                : email is { Length: > 0 } invitationEmail
                    ? identities.GetValueOrDefault(invitationEmail)
                        ?? LegacyUsername(invitationEmail, usedUsernames)
                    : null;
            var role = Text(reader, "role");
            var expiresAt = FromUnixMilliseconds(Integer(reader, "expires_at"));
            if (string.IsNullOrEmpty(digest) || digest.Length > 64 ||
                string.IsNullOrEmpty(username) || username.Length > 64 ||
                role is not (Roles.Admin or Roles.Owner) || expiresAt is null)
            {
                Warn(warnings, "Skipped an invalid invitation row.");
                continue;
            }
            if (expiresAt <= now) continue;
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.invitations
                    (token_hash, username, role, expires_at)
                VALUES
                    ({digest}, {username}, {role}, {expiresAt.Value})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.Invitations++;
        }
    }

    private async Task ImportSessionsAsync(
        SqliteConnection source,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        HashSet<Guid> accountIds,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "sessions", cancellationToken)) return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM sessions";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var digest = Text(reader, "digest");
            var accountId = GuidValue(reader, "account_id");
            var expiresAt = FromUnixMilliseconds(Integer(reader, "expires_at"));
            if (string.IsNullOrEmpty(digest) || digest.Length > 64 ||
                accountId is null ||
                !accountIds.Contains(accountId.Value) || expiresAt is null)
            {
                Warn(warnings, "Skipped an invalid login session row.");
                continue;
            }
            if (expiresAt <= now) continue;
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.account_sessions
                    (token_hash, account_id, expires_at)
                VALUES
                    ({digest}, {accountId.Value}, {expiresAt.Value})
                ON CONFLICT DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.Sessions++;
        }
    }

    private async Task ImportAuditAsync(
        SqliteConnection source,
        DateTimeOffset now,
        Counts counts,
        List<string> warnings,
        Dictionary<string, string> identities,
        CancellationToken cancellationToken)
    {
        if (!await TableExistsAsync(source, "audit", cancellationToken)) return;
        await using var command = source.CreateCommand();
        command.CommandText = "SELECT * FROM audit";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
        {
            var id = Integer(reader, "id");
            if (id is null or < 1)
            {
                Warn(warnings, "Skipped an audit row with an invalid id.");
                continue;
            }
            var at = DateTimeOffset.TryParse(
                Text(reader, "at"),
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal,
                out var parsed)
                ? parsed
                : now;
            var actorEmail = Text(reader, "actor_email");
            var actor = Truncate(
                Text(reader, "actor_username")
                    ?? (actorEmail is { Length: > 0 } email
                        ? identities.GetValueOrDefault(email)
                            ?? LegacyUsername(email, new HashSet<string>(StringComparer.Ordinal))
                        : null),
                64) ?? "unknown";
            var action = Truncate(Text(reader, "action"), 100) ?? "";
            var target = Truncate(Text(reader, "target"), 200) ?? "";
            var rawOutcome = Text(reader, "outcome");
            var outcome = rawOutcome is "success" or "denied" or "failed"
                ? rawOutcome
                : "failed";
            var inserted = await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO public.audit
                    (id, at, actor_username, action, target, outcome)
                OVERRIDING SYSTEM VALUE
                VALUES
                    ({id.Value}, {at}, {actor}, {action}, {target}, {outcome})
                ON CONFLICT (id) DO NOTHING
                """, cancellationToken);
            if (inserted > 0) counts.AuditEntries++;
        }
    }

    private async Task SyncAuditSequenceAsync(CancellationToken cancellationToken)
    {
        await db.Database.ExecuteSqlRawAsync("""
            SELECT setval(
                pg_get_serial_sequence('public.audit', 'id'),
                COALESCE((SELECT MAX(id) FROM public.audit), 1),
                EXISTS (SELECT 1 FROM public.audit))
            """, cancellationToken);
    }

    private static async Task<bool> TableExistsAsync(
        SqliteConnection connection,
        string table,
        CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText =
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name";
        command.Parameters.AddWithValue("$name", table);
        return await command.ExecuteScalarAsync(cancellationToken) is not null;
    }

    private static int? Ordinal(SqliteDataReader reader, string name)
    {
        for (var index = 0; index < reader.FieldCount; index++)
        {
            if (reader.GetName(index).Equals(name, StringComparison.OrdinalIgnoreCase))
                return index;
        }
        return null;
    }

    private static string? Text(SqliteDataReader reader, string name)
    {
        var index = Ordinal(reader, name);
        if (index is null || reader.IsDBNull(index.Value)) return null;
        return reader.GetValue(index.Value) switch
        {
            string text => text,
            byte[] bytes => Encoding.UTF8.GetString(bytes),
            var value => Convert.ToString(value, CultureInfo.InvariantCulture),
        };
    }

    private static long? Integer(SqliteDataReader reader, string name)
    {
        var index = Ordinal(reader, name);
        if (index is null || reader.IsDBNull(index.Value)) return null;
        return reader.GetValue(index.Value) switch
        {
            long value => value,
            int value => value,
            string text when long.TryParse(
                text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) =>
                parsed,
            var value => Convert.ToInt64(value, CultureInfo.InvariantCulture),
        };
    }

    private static Guid? GuidValue(SqliteDataReader reader, string name) =>
        Guid.TryParse(Text(reader, name), out var value) ? value : null;

    private static DateTimeOffset? FromUnixMilliseconds(long? value) =>
        value is > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(value.Value) : null;

    private static string NormalizePorts(
        string? raw,
        List<string> warnings,
        Guid workspaceId)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "[]";
        try
        {
            using var document = JsonDocument.Parse(raw);
            if (document.RootElement.ValueKind != JsonValueKind.Array)
                throw new JsonException();
            var ports = document.RootElement.EnumerateArray()
                .Where(item => item.ValueKind == JsonValueKind.String)
                .Select(item => item.GetString())
                .Where(item => !string.IsNullOrEmpty(item))
                .ToList();
            return JsonSerializer.Serialize(ports);
        }
        catch (JsonException)
        {
            Warn(warnings,
                $"Ignored invalid ports JSON on workspace {workspaceId:D}.");
            return "[]";
        }
    }

    private static string NormalizeProvisioningState(
        string? raw,
        List<string> warnings,
        Guid workspaceId)
    {
        if (raw is ProvisioningStates.Provisioning or ProvisioningStates.Ready
            or ProvisioningStates.Failed)
            return raw;
        if (!string.IsNullOrEmpty(raw))
        {
            Warn(warnings,
                $"Reset unknown provisioning state '{raw}' on workspace {workspaceId:D}.");
        }
        return ProvisioningStates.Ready;
    }

    private static string GatewayName(string config) =>
        config.Split('\n')
            .Select(line => line.TrimStart())
            .Select(line => line.Split(
                (char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .Where(parts => parts.Length > 1 && parts[0] == "remote")
            .Select(parts => parts[1])
            .FirstOrDefault() ?? "";

    private static Guid DeterministicVpnId(Guid ownerId, string config, string auth)
    {
        var hash = System.Security.Cryptography.SHA256.HashData(
            Encoding.UTF8.GetBytes($"{ownerId:D}\0{config}\0{auth}"));
        hash[6] = (byte)((hash[6] & 0x0F) | 0x50);
        hash[8] = (byte)((hash[8] & 0x3F) | 0x80);
        return new Guid(hash.AsSpan(0, 16));
    }

    private string SealSecret(string value) =>
        value.Length == 0 ? value : box.Seal(value);

    private static string? Truncate(string? value, int length)
    {
        if (value is null || value.Length <= length) return value;
        // UTF-16 slice could split an astral character into a lone surrogate,
        // which PostgreSQL rejects; cut on a Rune boundary instead.
        var count = 0;
        var index = 0;
        foreach (var rune in value.EnumerateRunes())
        {
            if (index + rune.Utf16SequenceLength > length) break;
            index += rune.Utf16SequenceLength;
            count++;
        }
        return index == 0 ? "" : value[..index];
    }

    private static void Warn(List<string> warnings, string message)
    {
        if (warnings.Count < MaxWarnings) warnings.Add(message);
    }

    private sealed class Counts
    {
        public int Accounts { get; set; }
        public int AccountsSkipped { get; set; }
        public int Workspaces { get; set; }
        public int WorkspacesSkipped { get; set; }
        public int WorkspaceSessions { get; set; }
        public int Vpns { get; set; }
        public int HarnessSettings { get; set; }
        public int Invitations { get; set; }
        public int Sessions { get; set; }
        public int AuditEntries { get; set; }
    }

    private sealed class WorkspaceRow
    {
        public required Guid Id { get; init; }
        public required Guid OwnerId { get; init; }
        public required string Name { get; init; }
        public required string Harness { get; init; }
        public required string Isolation { get; init; }
        public required bool AutoStop { get; init; }
        public required string PortsJson { get; init; }
        public Guid? VpnId { get; set; }
        public required bool VpnEnabled { get; init; }
        public required string VpnConfig { get; init; }
        public required string VpnAuth { get; init; }
        public required string ProvisioningState { get; init; }
        public required string ProvisioningPhase { get; init; }
        public string? ProvisioningError { get; init; }
    }
}
