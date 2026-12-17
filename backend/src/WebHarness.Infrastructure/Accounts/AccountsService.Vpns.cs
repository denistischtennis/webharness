using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using System.Security.Cryptography;

namespace WebHarness.Infrastructure.Accounts;

public sealed partial class AccountsService
{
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
            var plainConfig = OpenSecret(vpn.Config);
            var plainAuth = OpenSecret(vpn.Auth);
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
            Config = SealSecret(config),
            Auth = SealSecret(auth),
            CreatedAt = clock.GetUtcNow(),
        };
        db.Vpns.Add(vpn);
        Audit(actor.Username, "vpn.create", vpn.Id.ToString("D"));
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
        vpn.Config = SealSecret(config);
        vpn.Auth = SealSecret(auth);
        Audit(actor.Username, "vpn.update", id.ToString("D"));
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
        Audit(actor.Username, "vpn.delete", id.ToString("D"));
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
        var workspace = await FindAccessibleAsync(actor, workspaceId, cancellationToken);
        if (!vpnAllowed || workspace is null)
        {
            await transaction.RollbackAsync(cancellationToken);
            return false;
        }

        workspace.VpnId = vpnId;
        workspace.VpnEnabled = true;
        Audit(actor.Username, "vpn.attach", workspaceId.ToString("D"));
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
        var workspace = await FindAccessibleAsync(actor, workspaceId, cancellationToken);
        if (workspace is null || workspace.VpnId != vpnId) return false;
        workspace.VpnId = null;
        Audit(actor.Username, "vpn.detach", workspaceId.ToString("D"));
        await db.SaveChangesAsync(cancellationToken);
        return true;
    }

    private string SealSecret(string value) =>
        value.Length == 0 ? value : box.Seal(value);

    private string OpenSecret(string value)
    {
        if (value.Length == 0) return value;
        try
        {
            return box.Open(value);
        }
        catch (Exception exception) when (
            exception is CryptographicException or FormatException or
            InvalidOperationException)
        {
            return value;
        }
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
