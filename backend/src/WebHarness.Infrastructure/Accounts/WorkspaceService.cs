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

public sealed class WorkspaceService(
    WebHarnessDbContext db,
    ISecretBox box,
    TimeProvider clock)
{
    private readonly AuditWriter _audit = new(db, clock);
    public async Task<IReadOnlyList<PublicWorkspaceDto>> WorkspacesAsync(
        Actor actor,
        CancellationToken cancellationToken)
    {
        var query = db.Workspaces.AsNoTracking()
            .Include(workspace => workspace.Owner)
            .Include(workspace => workspace.Vpn)
            .Include(workspace => workspace.Sessions)
            .Where(workspace =>
                actor.Role == Roles.Admin || workspace.OwnerId == actor.Id);
        var workspaces = await query.ToListAsync(cancellationToken);
        return workspaces
            .OrderBy(workspace => workspace.Owner!.Username, StringComparer.Ordinal)
            .ThenBy(workspace => workspace.Name, StringComparer.Ordinal)
            .ThenBy(workspace => workspace.Id)
            .Select(workspace => ToPublicWorkspace(workspace))
            .ToList();
    }

    public async Task<PublicWorkspaceDto?> WorkspaceAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        var workspace = await db.Workspaces.AsNoTracking()
            .Include(candidate => candidate.Owner)
            .Include(candidate => candidate.Vpn)
            .Include(candidate => candidate.Sessions)
            .SingleOrDefaultAsync(
                candidate => candidate.Id == id &&
                    (actor.Role == Roles.Admin || candidate.OwnerId == actor.Id),
                cancellationToken);
        return workspace is null ? null : ToPublicWorkspace(workspace);
    }

    public Task<bool> CanAccessAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken) =>
        db.Workspaces.AnyAsync(
            workspace => workspace.Id == id &&
                (actor.Role == Roles.Admin || workspace.OwnerId == actor.Id),
            cancellationToken);

    public async Task<IReadOnlyList<Guid>> OwnedWorkspaceIdsAsync(
        Actor actor,
        string harness,
        CancellationToken cancellationToken)
    {
        return await db.Workspaces.AsNoTracking()
            .Where(workspace =>
                workspace.OwnerId == actor.Id && workspace.Harness == harness)
            .OrderBy(workspace => workspace.Id)
            .Select(workspace => workspace.Id)
            .ToListAsync(cancellationToken);
    }

    public async Task<CreateWorkspaceResult> CreateWorkspaceAsync(
        Actor actor,
        string name,
        string harness,
        string isolation,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        var owner = await db.Accounts
            .FromSqlInterpolated(
                $"SELECT * FROM accounts WHERE id = {actor.Id} FOR UPDATE")
            .SingleAsync(cancellationToken);
        if (owner.Role == Roles.Owner && owner.WorkspaceLimit is { } limit)
        {
            var count = await db.Workspaces.CountAsync(
                workspace => workspace.OwnerId == actor.Id,
                cancellationToken);
            if (count >= limit)
            {
                await transaction.RollbackAsync(cancellationToken);
                return new CreateWorkspaceResult(null, limit);
            }
        }

        var now = clock.GetUtcNow();
        var workspace = new Workspace
        {
            Id = Guid.NewGuid(),
            OwnerId = actor.Id,
            Name = name,
            Harness = harness,
            Isolation = isolation,
            CreatedAt = now,
            ProvisioningState = ProvisioningStates.Provisioning,
            ProvisioningPhase = ProvisioningPhases.Database,
        };
        workspace.Sessions.Add(new WorkspaceSession
        {
            Id = workspace.Id,
            WorkspaceId = workspace.Id,
            Name = "Session 1",
            CreatedAt = now,
        });
        db.Workspaces.Add(workspace);
        var dto = ToPublicWorkspace(workspace, actor.Username);
        db.AuditEntries.Add(AuditWriter.NewAudit(
            now, actor.Username, "workspace.create", workspace.Id.ToString("D"), "success"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new CreateWorkspaceResult(dto, null);
    }

    public async Task<bool> SetProvisioningAsync(
        Guid id,
        string state,
        string phase,
        string? error,
        CancellationToken cancellationToken)
    {
        // A retry after an xmin conflict must not reuse the stale tracked entity.
        db.ChangeTracker.Clear();
        var workspace = await db.Workspaces.SingleOrDefaultAsync(
            candidate => candidate.Id == id,
            cancellationToken);
        if (workspace is null) return false;
        workspace.ProvisioningState = state;
        workspace.ProvisioningPhase = phase;
        workspace.ProvisioningError = error is null
            ? null
            : error[..Math.Min(500, error.Length)];
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    public async Task<bool> SetAutoStopAsync(
        Actor actor,
        Guid id,
        bool enabled,
        CancellationToken cancellationToken)
    {
        var workspace = await FindAccessibleAsync(actor, id, cancellationToken);
        if (workspace is null) return false;
        workspace.AutoStop = enabled;
        _audit.Add(actor.Username, "workspace.auto-stop.configure", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    /// <summary>
    /// Flips the stored isolation after the runtime has migrated the
    /// environment (see the migrate endpoint orchestration in the API).
    /// </summary>
    public async Task<bool> SetIsolationAsync(
        Actor actor,
        Guid id,
        string isolation,
        CancellationToken cancellationToken)
    {
        var workspace = await FindAccessibleAsync(actor, id, cancellationToken);
        if (workspace is null) return false;
        workspace.Isolation = isolation;
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    public async Task<bool> SetPortsAsync(
        Actor actor,
        Guid id,
        IReadOnlyList<string> ports,
        CancellationToken cancellationToken)
    {
        var workspace = await FindAccessibleAsync(actor, id, cancellationToken);
        if (workspace is null) return false;
        workspace.Ports = [.. ports];
        _audit.Add(actor.Username, "workspace.ports.configure", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    public async Task<bool> SetVpnAsync(
        Actor actor,
        Guid id,
        Guid? vpnId,
        bool enabled,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        var workspace = await FindAccessibleAsync(actor, id, cancellationToken);
        if (workspace is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return false;
        }

        if (vpnId is not null && vpnId != workspace.VpnId)
        {
            var allowed = await db.Vpns.AnyAsync(
                vpn => vpn.Id == vpnId &&
                    (actor.Role == Roles.Admin || vpn.AccountId == actor.Id),
                cancellationToken);
            if (!allowed)
            {
                await transaction.RollbackAsync(cancellationToken);
                return false;
            }
        }

        workspace.VpnEnabled = enabled;
        workspace.VpnId = vpnId;
        _audit.Add(actor.Username, "workspace.vpn.configure", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    public async Task<bool> DeleteWorkspaceAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        var workspace = await FindAccessibleAsync(actor, id, cancellationToken);
        if (workspace is null) return false;
        // In one transaction with the workspace row: the gateway credential
        // and spend rows must die with the workspace, not depend on a
        // best-effort cleanup after the commit.
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await db.ModelWorkspaces
            .Where(row => row.WorkspaceId == id)
            .ExecuteDeleteAsync(cancellationToken);
        await db.WorkspaceSpends
            .Where(row => row.WorkspaceId == id)
            .ExecuteDeleteAsync(cancellationToken);
        db.Workspaces.Remove(workspace);
        _audit.Add(actor.Username, "workspace.delete", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    public async Task<WorkspaceSessionDto?> SessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        if (!await CanAccessAsync(actor, workspaceId, cancellationToken)) return null;
        var session = await db.WorkspaceSessions.AsNoTracking()
            .SingleOrDefaultAsync(
                candidate => candidate.Id == sessionId &&
                    candidate.WorkspaceId == workspaceId,
                cancellationToken);
        return session is null ? null : ToSessionDto(session);
    }

    public async Task<WorkspaceSessionDto?> ActiveSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        var session = await SessionAsync(actor, workspaceId, sessionId, cancellationToken);
        return session?.ArchivedAt is null ? session : null;
    }

    public async Task<WorkspaceSessionDto?> CreateSessionAsync(
        Actor actor,
        Guid workspaceId,
        string? name,
        string folder,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        if (!await CanAccessAsync(actor, workspaceId, cancellationToken))
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }

        var count = await db.WorkspaceSessions.CountAsync(
            session => session.WorkspaceId == workspaceId,
            cancellationToken);
        var session = new WorkspaceSession
        {
            Id = Guid.NewGuid(),
            WorkspaceId = workspaceId,
            Name = name ?? $"Session {count + 1}",
            CreatedAt = clock.GetUtcNow(),
            Folder = folder,
        };
        db.WorkspaceSessions.Add(session);
        _audit.Add(actor.Username, "workspace.session.create", session.Id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return ToSessionDto(session);
    }

    public async Task<WorkspaceSessionDto?> RenameSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        string name,
        CancellationToken cancellationToken)
    {
        var session = await FindSessionAsync(actor, workspaceId, sessionId, cancellationToken);
        if (session is null) return null;
        session.Name = name;
        _audit.Add(actor.Username, "workspace.session.rename", sessionId.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return ToSessionDto(session);
    }

    public async Task<WorkspaceSessionDto?> ArchiveSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        bool archived,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockWorkspaceAsync(workspaceId, cancellationToken);
        var session = await FindSessionAsync(actor, workspaceId, sessionId, cancellationToken);
        if (session is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return null;
        }

        session.ArchivedAt = archived ? clock.GetUtcNow() : null;
        _audit.Add(
            actor.Username,
            archived ? "workspace.session.archive" : "workspace.session.restore",
            sessionId.ToString("D"));
        if (archived)
            await EnsureActiveSessionAsync(
                actor, workspaceId, sessionId, countIncludingTarget: true, cancellationToken);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return ToSessionDto(session);
    }

    public async Task<bool> DeleteSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        await LockWorkspaceAsync(workspaceId, cancellationToken);
        var session = await FindSessionAsync(actor, workspaceId, sessionId, cancellationToken);
        if (session is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return false;
        }

        db.WorkspaceSessions.Remove(session);
        _audit.Add(actor.Username, "workspace.session.delete", sessionId.ToString("D"));
        await EnsureActiveSessionAsync(
            actor, workspaceId, sessionId, countIncludingTarget: false, cancellationToken);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    private Task<Workspace?> FindAccessibleAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken) =>
        WorkspaceAccess.FindAccessibleAsync(db, actor, id, cancellationToken);

    private async Task<WorkspaceSession?> FindSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        CancellationToken cancellationToken)
    {
        if (!await CanAccessAsync(actor, workspaceId, cancellationToken)) return null;
        return await db.WorkspaceSessions.SingleOrDefaultAsync(
            session => session.Id == sessionId && session.WorkspaceId == workspaceId,
            cancellationToken);
    }

    private Task LockWorkspaceAsync(
        Guid workspaceId, CancellationToken cancellationToken) =>
        AdvisoryLocks.LockWorkspaceAsync(db, workspaceId, cancellationToken);

    private async Task EnsureActiveSessionAsync(
        Actor actor,
        Guid workspaceId,
        Guid excludingSessionId,
        bool countIncludingTarget,
        CancellationToken cancellationToken)
    {
        var active = await db.WorkspaceSessions.AnyAsync(
            session => session.WorkspaceId == workspaceId &&
                session.Id != excludingSessionId &&
                session.ArchivedAt == null,
            cancellationToken);
        if (active) return;
        // Naming counts like TS counted after the UPDATE: archiving includes the
        // just-archived row; deleting excludes the removed row.
        var count = await db.WorkspaceSessions.CountAsync(
            session => session.WorkspaceId == workspaceId &&
                (countIncludingTarget || session.Id != excludingSessionId),
            cancellationToken);
        var replacement = new WorkspaceSession
        {
            Id = Guid.NewGuid(),
            WorkspaceId = workspaceId,
            Name = $"Session {count + 1}",
            CreatedAt = clock.GetUtcNow(),
        };
        db.WorkspaceSessions.Add(replacement);
        _audit.Add(
            actor.Username,
            "workspace.session.create",
            replacement.Id.ToString("D"));
    }

    private static PublicWorkspaceDto ToPublicWorkspace(
        Workspace workspace,
        string? ownerUsername = null) =>
        new(
            workspace.Id,
            workspace.Name,
            ownerUsername ?? workspace.Owner?.Username ?? "",
            workspace.Harness,
            workspace.Isolation,
            workspace.AutoStop,
            workspace.Ports,
            workspace.VpnEnabled,
            workspace.VpnId,
            workspace.Vpn?.Name ?? "",
            Provisioning.Value(
                workspace.ProvisioningState,
                workspace.ProvisioningPhase,
                workspace.ProvisioningError),
            workspace.Sessions
                .OrderBy(session => session.ArchivedAt is not null)
                .ThenBy(session => session.CreatedAt)
                .ThenBy(session => session.Id)
                .Select(ToSessionDto)
                .ToList());

    private static WorkspaceSessionDto ToSessionDto(WorkspaceSession session) =>
        new(session.Id, session.Name, session.ArchivedAt, session.Folder);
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
            SealedSecrets.Open(box, row.VpnConfig),
            SealedSecrets.Open(box, row.VpnAuth));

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
