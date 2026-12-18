using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Infrastructure.Accounts;

/// <summary>Shared audit writer: services record entries without saving (the caller's transaction decides).</summary>
internal sealed class AuditWriter(WebHarnessDbContext db, TimeProvider clock)
{
    public void Add(string actorUsername, string action, string target) =>
        db.AuditEntries.Add(NewAudit(clock.GetUtcNow(), actorUsername, action, target, "success"));

    internal static AuditEntry NewAudit(
        DateTimeOffset at,
        string actorUsername,
        string action,
        string target,
        string outcome) =>
        new()
        {
            At = at,
            ActorUsername = actorUsername,
            Action = action,
            Target = target,
            Outcome = outcome,
        };
}

/// <summary>
/// Sealing for VPN configs/auth (AES-GCM like provider credentials; empty
/// stays empty). Values sealed by <see cref="Seal"/> carry a `v1:` prefix
/// and <see cref="Open"/> fails closed on them: an undecryptable prefixed
/// value means wrong key or tampered storage and must never be handed to
/// the runtime as if it were plaintext. Unprefixed legacy values are tried
/// as bare-box ciphertext first; only multiline plaintext (the pre-sealing
/// era's config/auth files — sealed output is single-line base64url) is
/// accepted as-is, everything else undecryptable throws.
/// </summary>
internal static class SealedSecrets
{
    private const string VersionPrefix = "v1:";

    public static string Seal(ISecretBox box, string value) =>
        value.Length == 0 ? value : VersionPrefix + box.Seal(value);

    public static string Open(ISecretBox box, string value)
    {
        if (value.Length == 0) return value;
        if (value.StartsWith(VersionPrefix, StringComparison.Ordinal))
        {
            return box.Open(value[VersionPrefix.Length..]);
        }

        try
        {
            return box.Open(value);
        }
        catch (Exception exception) when (
            exception is CryptographicException or FormatException or
            InvalidOperationException)
        {
            if (value.Contains('\n')) return value;
            throw;
        }
    }
}

/// <summary>Workspace visibility rule shared by workspace and VPN services.</summary>
internal static class WorkspaceAccess
{
    public static async Task<Workspace?> FindAccessibleAsync(
        WebHarnessDbContext db,
        Actor actor,
        Guid id,
        CancellationToken cancellationToken) =>
        await db.Workspaces.SingleOrDefaultAsync(
            workspace => workspace.Id == id &&
                (actor.Role == Roles.Admin || workspace.OwnerId == actor.Id),
            cancellationToken);
}
