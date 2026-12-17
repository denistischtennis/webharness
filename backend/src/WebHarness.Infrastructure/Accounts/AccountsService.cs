using System.Security.Cryptography;
using System.Linq.Expressions;
using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Infrastructure.Accounts;

public sealed record RuntimeWorkspace(
    Guid Id,
    string Harness,
    string Isolation,
    bool AutoStop,
    Guid AccountId,
    IReadOnlyList<string> Ports,
    bool VpnEnabled,
    string VpnConfig,
    string VpnAuth);

public sealed record CreateWorkspaceResult(
    PublicWorkspaceDto? Workspace,
    int? LimitReached);

public enum AccountChange
{
    Ok,
    NotFound,
    LastOwner,
}

public enum VpnDelete
{
    Deleted,
    Attached,
    Missing,
}

public sealed partial class AccountsService(
    WebHarnessDbContext db,
    PasswordService passwords,
    ISecretBox box,
    TimeProvider clock)
{
    private static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(12);
    private static readonly TimeSpan InviteLifetime = TimeSpan.FromHours(24);

    public async Task<Actor?> ActorAsync(string? token, CancellationToken cancellationToken)
    {
        if (!Tokens.IsWellFormed(token)) return null;
        var digest = Tokens.Digest(token!);
        var now = clock.GetUtcNow();
        var row = await db.AccountSessions.AsNoTracking()
            .Where(session => session.TokenHash == digest && session.ExpiresAt > now)
            .Join(
                db.Accounts.AsNoTracking().Where(account => !account.Disabled),
                session => session.AccountId,
                account => account.Id,
                (session, account) => new
                {
                    account.Id,
                    account.Username,
                    account.Role,
                    Session = session.TokenHash,
                    session.ExpiresAt,
                })
            .SingleOrDefaultAsync(cancellationToken);
        return row is null
            ? null
            : new Actor(row.Id, row.Username, row.Role, row.Session, row.ExpiresAt);
    }

    public async Task<string?> SignInAsync(
        string username,
        string password,
        CancellationToken cancellationToken)
    {
        var account = await db.Accounts.SingleOrDefaultAsync(
            candidate => candidate.Username == username,
            cancellationToken);
        var (verified, credential) = await Task.Run(
            () =>
            {
                if (account is null)
                {
                    return (!passwords.VerifyUnknown(password),
                        ((string Hash, string Salt)?)null);
                }

                if (!passwords.Verify(account, password, out var needsRehash))
                {
                    return (false, ((string Hash, string Salt)?)null);
                }

                return (true, needsRehash
                    ? PasswordService.CreateCredential(password)
                    : ((string Hash, string Salt)?)null);
            },
            cancellationToken);
        if (account is null || !verified) return null;

        // Re-check Disabled inside a transaction under a per-account advisory
        // lock: an admin disabling the account during password verification
        // must not leave a minted session that revives on re-enable.
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountAsync(account.Id, cancellationToken);
        var freshDisabled = await db.Accounts.AsNoTracking()
            .Where(candidate => candidate.Id == account.Id)
            .Select(candidate => (bool?)candidate.Disabled)
            .SingleOrDefaultAsync(cancellationToken);
        if (freshDisabled is not false)
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }

        if (credential is { } upgraded)
        {
            (account.PasswordHash, account.Salt) = upgraded;
            account.PasswordScheme = PasswordService.ScryptScheme;
        }

        var now = clock.GetUtcNow();
        await db.AccountSessions
            .Where(session => session.ExpiresAt <= now)
            .ExecuteDeleteAsync(cancellationToken);
        var bare = Tokens.Create();
        db.AccountSessions.Add(new AccountSession
        {
            TokenHash = Tokens.Digest(bare),
            AccountId = account.Id,
            ExpiresAt = now + SessionLifetime,
        });
        Audit(account.Username, "account.sign_in", account.Id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return bare;
    }

    public async Task SignOutAsync(Actor actor, CancellationToken cancellationToken)
    {
        await db.AccountSessions
            .Where(session => session.TokenHash == actor.Session)
            .ExecuteDeleteAsync(cancellationToken);
        Audit(actor.Username, "account.sign_out", actor.Id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
    }

    public async Task<InviteResultDto?> BootstrapAdminAsync(
        string username,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountsAsync(cancellationToken);
        // One administrator may exist, and only one pending admin invitation.
        if (await db.Accounts.AnyAsync(
                account => account.Username == username || account.Role == Roles.Admin,
                cancellationToken))
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }

        var code = Tokens.Create();
        var expiresAt = clock.GetUtcNow() + InviteLifetime;
        await db.Invitations
            .Where(invitation => invitation.Role == Roles.Admin)
            .ExecuteDeleteAsync(cancellationToken);
        db.Invitations.Add(new Invitation
        {
            TokenHash = Tokens.Digest(code),
            Username = username,
            Role = Roles.Admin,
            ExpiresAt = expiresAt,
        });

        Audit("local-operator", "account.invite", username);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            await transaction.RollbackAsync(CancellationToken.None);
            return null;
        }
        return new InviteResultDto(code, expiresAt);
    }

    public async Task<InviteResultDto?> InviteAsync(
        Actor actor,
        string username,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountsAsync(cancellationToken);
        if (await db.Accounts.AnyAsync(
                account => account.Username == username,
                cancellationToken))
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }

        var code = Tokens.Create();
        var expiresAt = clock.GetUtcNow() + InviteLifetime;
        var existing = await db.Invitations.SingleOrDefaultAsync(
            invitation => invitation.Username == username,
            cancellationToken);
        if (existing is null)
        {
            db.Invitations.Add(new Invitation
            {
                TokenHash = Tokens.Digest(code),
                Username = username,
                Role = Roles.Owner,
                ExpiresAt = expiresAt,
            });
        }
        else
        {
            existing.TokenHash = Tokens.Digest(code);
            existing.Role = Roles.Owner;
            existing.ExpiresAt = expiresAt;
        }

        Audit(actor.Username, "account.invite", username);
        try
        {
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            await transaction.RollbackAsync(CancellationToken.None);
            return null;
        }
        return new InviteResultDto(code, expiresAt);
    }

    public async Task<string?> RedeemAsync(
        string code,
        string password,
        CancellationToken cancellationToken)
    {
        var digest = Tokens.Digest(code);
        var now = clock.GetUtcNow();

        var (passwordHash, salt) = await Task.Run(
            () => PasswordService.CreateCredential(password), cancellationToken);

        // Re-read the invitation inside the transaction (under the accounts lock
        // that invite rotation also takes): a code rotated or redeemed while the
        // password was hashing must not commit from a stale snapshot.
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountsAsync(cancellationToken);
        var invitation = await db.Invitations
            .SingleOrDefaultAsync(
                candidate => candidate.TokenHash == digest && candidate.ExpiresAt > now,
                cancellationToken);
        if (invitation is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }
        var account = new Account
        {
            Id = Guid.NewGuid(),
            Username = invitation.Username,
            Role = invitation.Role,
            PasswordHash = passwordHash,
            PasswordScheme = PasswordService.ScryptScheme,
            Salt = salt,
            CreatedAt = now,
        };
        db.Accounts.Add(account);
        db.Invitations.Remove(invitation);

        if (invitation.Role == Roles.Owner)
        {
            var workspace = new Workspace
            {
                Id = Guid.NewGuid(),
                OwnerId = account.Id,
                Name = "Workspace",
                Harness = HarnessIds.Omp,
                CreatedAt = now,
            };
            workspace.Sessions.Add(new WorkspaceSession
            {
                Id = workspace.Id,
                WorkspaceId = workspace.Id,
                Name = "Session 1",
                CreatedAt = now,
            });
            db.Workspaces.Add(workspace);
        }

        var bare = Tokens.Create();
        db.AccountSessions.Add(new AccountSession
        {
            TokenHash = Tokens.Digest(bare),
            AccountId = account.Id,
            ExpiresAt = now + SessionLifetime,
        });
        Audit(account.Username, "account.redeem", account.Id.ToString("D"));
        try
        {
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            // Lost a double-redeem race (unique username): a clean "invalid code",
            // not a 500, and the limiter in the endpoint still sees null.
            await transaction.RollbackAsync(CancellationToken.None);
            return null;
        }
        return bare;
    }

    public async Task<IReadOnlyList<AdminAccountRow>> ListAccountsAsync(
        CancellationToken cancellationToken)
    {
        return await db.Accounts.AsNoTracking()
            .OrderBy(account => account.Username)
            .Select(account => new AdminAccountRow(
                account.Id,
                account.Username,
                account.Role,
                account.Disabled,
                account.WorkspaceLimit,
                db.Workspaces.Count(workspace => workspace.OwnerId == account.Id)))
            .ToListAsync(cancellationToken);
    }

    public async Task<AccountChange> SetWorkspaceLimitAsync(
        Actor actor,
        Guid id,
        int? limit,
        CancellationToken cancellationToken)
    {
        var target = await db.Accounts.SingleOrDefaultAsync(
            account => account.Id == id,
            cancellationToken);
        if (target is null || target.Role != Roles.Owner) return AccountChange.NotFound;
        target.WorkspaceLimit = limit;
        Audit(actor.Username, "account.workspace_limit.configure", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return AccountChange.Ok;
    }

    public async Task<AccountChange> DisableAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountsAsync(cancellationToken);
        await LockAccountAsync(id, cancellationToken);
        var target = await db.Accounts.SingleOrDefaultAsync(
            account => account.Id == id,
            cancellationToken);
        if (target is null || target.Role != Roles.Owner || target.Disabled)
        {
            await transaction.RollbackAsync(cancellationToken);
            return AccountChange.NotFound;
        }

        var activeOwners = await db.Accounts.CountAsync(
            account => account.Role == Roles.Owner && !account.Disabled,
            cancellationToken);
        if (activeOwners <= 1)
        {
            await transaction.RollbackAsync(cancellationToken);
            return AccountChange.LastOwner;
        }

        target.Disabled = true;
        await db.AccountSessions
            .Where(session => session.AccountId == id)
            .ExecuteDeleteAsync(cancellationToken);
        Audit(actor.Username, "account.disable", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return AccountChange.Ok;
    }

    public async Task<AccountChange> EnableAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockAccountsAsync(cancellationToken);
        await LockAccountAsync(id, cancellationToken);
        var target = await db.Accounts.SingleOrDefaultAsync(
            account => account.Id == id,
            cancellationToken);
        if (target is null || target.Role != Roles.Owner)
        {
            await transaction.RollbackAsync(cancellationToken);
            return AccountChange.NotFound;
        }
        if (!target.Disabled)
        {
            await transaction.RollbackAsync(cancellationToken);
            return AccountChange.Ok;
        }
        target.Disabled = false;
        Audit(actor.Username, "account.enable", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return AccountChange.Ok;
    }

    // Serializes account-admin invariants (bootstrap/invite/redeem/disable) that
    // the TS version got from BEGIN IMMEDIATE. Must be called inside a transaction.
    private Task LockAccountsAsync(CancellationToken cancellationToken) =>
        AdvisoryLocks.LockAccountsAsync(db, cancellationToken);

    private Task LockAccountAsync(
        Guid accountId, CancellationToken cancellationToken) =>
        AdvisoryLocks.LockAccountAsync(db, accountId, cancellationToken);

    public async Task<IReadOnlyList<RuntimeWorkspace>> AccountWorkspacesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var rows = await RuntimeWorkspaceQuery(accountId).ToListAsync(cancellationToken);
        return rows.Select(ToRuntimeWorkspace).ToList();
    }

    public async Task<IReadOnlyList<RuntimeWorkspace>> RuntimeWorkspacesAsync(
        CancellationToken cancellationToken)
    {
        var rows = await RuntimeRows(
                workspace => workspace.ProvisioningState == ProvisioningStates.Ready)
            .ToListAsync(cancellationToken);
        return rows.Select(ToRuntimeWorkspace).ToList();
    }

    // Workspaces a previous process left mid-provisioning (crash/restart):
    // startup re-enqueues these instead of stranding them forever.
    public async Task<IReadOnlyList<RuntimeWorkspace>> ProvisioningWorkspacesAsync(
        CancellationToken cancellationToken)
    {
        var rows = await RuntimeRows(
                workspace => workspace.ProvisioningState == ProvisioningStates.Provisioning)
            .ToListAsync(cancellationToken);
        return rows.Select(ToRuntimeWorkspace).ToList();
    }

    public async Task<RuntimeWorkspace?> RuntimeWorkspaceAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        var row = await RuntimeRows(
                workspace => workspace.Id == id &&
                    (actor.Role == Roles.Admin || workspace.OwnerId == actor.Id))
            .SingleOrDefaultAsync(cancellationToken);
        return row is null ? null : ToRuntimeWorkspace(row);
    }

    public async Task<Guid?> WorkspaceOwnerIdAsync(
        Guid id,
        CancellationToken cancellationToken) =>
        await db.Workspaces.AsNoTracking()
            .Where(workspace => workspace.Id == id)
            .Select(workspace => (Guid?)workspace.OwnerId)
            .SingleOrDefaultAsync(cancellationToken);

    // Single shared query for every runtime-registration read; callers filter
    // on the Workspace entity, the projection lives only here.
    private IQueryable<RuntimeWorkspaceRow> RuntimeRows(
        Expression<Func<Workspace, bool>> predicate) =>
        db.Workspaces.AsNoTracking()
            .Include(workspace => workspace.Vpn)
            .Where(predicate)
            .OrderBy(workspace => workspace.Id)
            .Select(workspace => new RuntimeWorkspaceRow(
                workspace.Id,
                workspace.Harness,
                workspace.Isolation,
                workspace.AutoStop,
                workspace.OwnerId,
                workspace.Ports,
                workspace.VpnEnabled,
                workspace.Vpn == null ? "" : workspace.Vpn.Config,
                workspace.Vpn == null ? "" : workspace.Vpn.Auth));

    private IQueryable<RuntimeWorkspaceRow> RuntimeWorkspaceQuery(Guid accountId) =>
        RuntimeRows(workspace => workspace.OwnerId == accountId);

    // Serializes the at-least-one-active-session invariant per workspace: two
    // concurrent archive/delete transactions must not both conclude the other
    // session is still active and commit with none left.
    // Advisory lock (not SELECT * FOR UPDATE: EF expects the xmin shadow
    // column in raw workspace projections).
    private RuntimeWorkspace ToRuntimeWorkspace(RuntimeWorkspaceRow row) =>
        new(
            row.Id,
            row.Harness,
            row.Isolation,
            row.AutoStop,
            row.AccountId,
            row.Ports,
            row.VpnEnabled,
            OpenSecret(row.VpnConfig),
            OpenSecret(row.VpnAuth));

    // VPN configs/auth are sealed at rest like provider credentials; rows
    // written before sealing (or by the legacy importer) open as plaintext.
    private sealed record RuntimeWorkspaceRow(
        Guid Id,
        string Harness,
        string Isolation,
        bool AutoStop,
        Guid AccountId,
        List<string> Ports,
        bool VpnEnabled,
        string VpnConfig,
        string VpnAuth);
}
