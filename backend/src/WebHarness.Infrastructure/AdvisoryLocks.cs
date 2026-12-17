using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;

namespace WebHarness.Infrastructure;

/// <summary>
/// Transaction-scoped PostgreSQL advisory locks serializing the invariants the
/// TS host got from <c>BEGIN IMMEDIATE</c>. Every method must be called inside
/// an explicit transaction on the supplied context; the lock releases at commit
/// or rollback.
/// </summary>
public static class AdvisoryLocks
{
    /// <summary>Serializes account-admin invariants (bootstrap/invite/redeem/disable).</summary>
    public static Task LockAccountsAsync(
        WebHarnessDbContext db, CancellationToken cancellationToken) =>
        db.Database.ExecuteSqlRawAsync(
            "SELECT pg_advisory_xact_lock(918273645)", cancellationToken);

    /// <summary>Serializes sign-in against disable for one account.</summary>
    public static Task LockAccountAsync(
        WebHarnessDbContext db, Guid accountId, CancellationToken cancellationToken) =>
        LockGuidAsync(db, accountId, cancellationToken);

    /// <summary>Serializes session archive/delete for one workspace.</summary>
    public static Task LockWorkspaceAsync(
        WebHarnessDbContext db, Guid workspaceId, CancellationToken cancellationToken) =>
        LockGuidAsync(db, workspaceId, cancellationToken);

    /// <summary>Serializes concurrent first-writers of one custom provider.</summary>
    public static async Task LockCustomProviderAsync(
        WebHarnessDbContext db,
        Guid accountId,
        string providerId,
        CancellationToken cancellationToken)
    {
        var lockBytes = SHA256.HashData(
            Encoding.UTF8.GetBytes($"{accountId:D}\0{providerId}"));
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"SELECT pg_advisory_xact_lock({BitConverter.ToInt32(lockBytes, 0)}, {BitConverter.ToInt32(lockBytes, 4)})",
            cancellationToken);
    }

    private static Task<int> LockGuidAsync(
        WebHarnessDbContext db, Guid id, CancellationToken cancellationToken)
    {
        var bytes = id.ToByteArray();
        return db.Database.ExecuteSqlInterpolatedAsync(
            $"SELECT pg_advisory_xact_lock({BitConverter.ToInt32(bytes, 0)}, {BitConverter.ToInt32(bytes, 4)})",
            cancellationToken);
    }
}
