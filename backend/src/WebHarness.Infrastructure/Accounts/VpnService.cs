using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Infrastructure.Accounts;

public enum VpnDelete
{
    Deleted,
    Attached,
    Missing,
}

public sealed class VpnService(
    WebHarnessDbContext db,
    ISecretBox box,
    TimeProvider clock)
{
    private readonly AuditWriter _audit = new(db, clock);
    public async Task<IReadOnlyList<PublicVpnDto>> VpnsAsync(
        Actor actor,
        CancellationToken cancellationToken)
    {
        var rows = await db.Vpns.AsNoTracking()
            .Where(vpn => actor.Role == Roles.Admin ||
                vpn.AccountId == actor.Id ||
                db.Workspaces.Any(workspace =>
                    workspace.OwnerId == actor.Id && workspace.VpnId == vpn.Id))
            .OrderBy(vpn => vpn.Name)
            .ThenBy(vpn => vpn.Id)
            .ToListAsync(cancellationToken);
        var attached = await db.Workspaces.AsNoTracking()
            .Include(workspace => workspace.Owner)
            .Where(workspace =>
                (actor.Role == Roles.Admin || workspace.OwnerId == actor.Id) &&
                workspace.VpnId != null)
            .OrderBy(workspace => workspace.Name)
            .ThenBy(workspace => workspace.Id)
            .ToListAsync(cancellationToken);

        return rows.Select(vpn =>
        {
            var visible = actor.Role == Roles.Admin || vpn.AccountId == actor.Id;
            var plainConfig = SealedSecrets.Open(box, vpn.Config);
            var plainAuth = SealedSecrets.Open(box, vpn.Auth);
            return new PublicVpnDto(
                vpn.Id,
                vpn.Name,
                VpnGateway(plainConfig),
                visible ? VpnUsername(plainAuth) : "",
                visible ? plainConfig : "",
                visible ? plainAuth : "",
                attached
                    .Where(workspace => workspace.VpnId == vpn.Id)
                    .Select(workspace => new PublicVpnWorkspaceDto(
                        workspace.Id, workspace.Name, workspace.VpnEnabled))
                    .ToList());
        }).ToList();
    }

    public async Task<PublicVpnDto> CreateVpnAsync(
        Actor actor,
        string name,
        string config,
        string auth,
        CancellationToken cancellationToken)
    {
        var vpn = new Vpn
        {
            Id = Guid.NewGuid(),
            AccountId = actor.Id,
            Name = name,
            Config = SealedSecrets.Seal(box, config),
            Auth = SealedSecrets.Seal(box, auth),
            CreatedAt = clock.GetUtcNow(),
        };
        db.Vpns.Add(vpn);
        _audit.Add(actor.Username, "vpn.create", vpn.Id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return new PublicVpnDto(
            vpn.Id, vpn.Name, VpnGateway(config), VpnUsername(auth),
            config, auth, []);
    }

    public async Task<bool> UpdateVpnAsync(
        Actor actor,
        Guid id,
        string name,
        string config,
        string auth,
        CancellationToken cancellationToken)
    {
        var vpn = await db.Vpns.SingleOrDefaultAsync(
            candidate => candidate.Id == id &&
                (actor.Role == Roles.Admin || candidate.AccountId == actor.Id),
            cancellationToken);
        if (vpn is null) return false;
        vpn.Name = name;
        vpn.Config = SealedSecrets.Seal(box, config);
        vpn.Auth = SealedSecrets.Seal(box, auth);
        _audit.Add(actor.Username, "vpn.update", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    public async Task<IReadOnlyList<Guid>> VpnWorkspaceIdsAsync(
        Guid vpnId,
        CancellationToken cancellationToken) =>
        await db.Workspaces.AsNoTracking()
            .Where(workspace => workspace.VpnId == vpnId)
            .OrderBy(workspace => workspace.Id)
            .Select(workspace => workspace.Id)
            .ToListAsync(cancellationToken);

    public async Task<VpnDelete> DeleteVpnAsync(
        Actor actor,
        Guid id,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        var vpn = await db.Vpns.SingleOrDefaultAsync(
            candidate => candidate.Id == id &&
                (actor.Role == Roles.Admin || candidate.AccountId == actor.Id),
            cancellationToken);
        if (vpn is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return VpnDelete.Missing;
        }

        if (await db.Workspaces.AnyAsync(
                workspace => workspace.VpnId == id,
                cancellationToken))
        {
            await transaction.RollbackAsync(cancellationToken);
            return VpnDelete.Attached;
        }

        db.Vpns.Remove(vpn);
        _audit.Add(actor.Username, "vpn.delete", id.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return VpnDelete.Deleted;
    }

    public async Task<bool> AttachVpnAsync(
        Actor actor,
        Guid vpnId,
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        var vpnAllowed = await db.Vpns.AnyAsync(
            vpn => vpn.Id == vpnId &&
                (actor.Role == Roles.Admin || vpn.AccountId == actor.Id),
            cancellationToken);
        var workspace = await WorkspaceAccess.FindAccessibleAsync(db, actor, workspaceId, cancellationToken);
        if (!vpnAllowed || workspace is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return false;
        }

        workspace.VpnId = vpnId;
        workspace.VpnEnabled = true;
        _audit.Add(actor.Username, "vpn.attach", workspaceId.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return true;
    }

    public async Task<bool> DetachVpnAsync(
        Actor actor,
        Guid vpnId,
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var workspace = await WorkspaceAccess.FindAccessibleAsync(db, actor, workspaceId, cancellationToken);
        if (workspace is null || workspace.VpnId != vpnId) return false;
        workspace.VpnId = null;
        _audit.Add(actor.Username, "vpn.detach", workspaceId.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    private static string VpnGateway(string config)
    {
        foreach (var line in config.Split('\n'))
        {
            var trimmed = line.TrimStart();
            if (!trimmed.StartsWith("remote", StringComparison.Ordinal)) continue;
            var parts = trimmed.Split(
                (char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length > 1 && parts[0] == "remote") return parts[1];
        }
        return "";
    }

    private static string VpnUsername(string auth) =>
        auth.Split('\n')[0].Trim();
}
