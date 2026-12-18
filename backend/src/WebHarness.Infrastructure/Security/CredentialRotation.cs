using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;

namespace WebHarness.Infrastructure.Security;

/// <summary>
/// Re-seals every provider credential and VPN config/auth value from the
/// previous credential key to the current one, in a single transaction.
/// Strict by design: a value that does not open with the previous key aborts
/// the rotation unchanged (the caller re-saves that credential through the
/// UI/API so it is sealed with the still-configured previous key, then
/// retries). Legacy plaintext fallback is deliberately not used here — a
/// foreign ciphertext must never be silently treated as plaintext.
/// </summary>
public sealed class CredentialRotationService(
    WebHarnessDbContext db,
    ISecretBox oldBox,
    ISecretBox newBox)
{
    public sealed record Result(int ProviderCredentials, int VpnValues);

    public async Task<Result> RotateAsync(CancellationToken cancellationToken)
    {
        await using var transaction =
            await db.Database.BeginTransactionAsync(cancellationToken);
        var providers = 0;
        foreach (var connection in await db.ProviderConnections.ToListAsync(cancellationToken))
        {
            if (connection.Credential.Length == 0)
            {
                continue;
            }

            connection.Credential = Reseal(
                connection.Credential, $"provider credential for {connection.ProviderId}");
            providers++;
        }

        var vpnValues = 0;
        foreach (var vpn in await db.Vpns.ToListAsync(cancellationToken))
        {
            if (vpn.Config.Length > 0)
            {
                vpn.Config = Reseal(
                    vpn.Config, $"VPN config of {vpn.Name}", versioned: true);
                vpnValues++;
            }

            if (vpn.Auth.Length > 0)
            {
                vpn.Auth = Reseal(
                    vpn.Auth, $"VPN auth of {vpn.Name}", versioned: true);
                vpnValues++;
            }
        }

        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new Result(providers, vpnValues);
    }

    private string Reseal(
        string sealedValue, string subject, bool versioned = false)
    {
        // VPN values carry the SealedSecrets v1: prefix (never present in
        // base64url ciphertext, so stripping is a no-op for the rest).
        var candidate = sealedValue.StartsWith("v1:", StringComparison.Ordinal)
            ? sealedValue[3..]
            : sealedValue;
        string plaintext;
        try
        {
            plaintext = oldBox.Open(candidate);
        }
        catch (Exception exception) when (
            exception is CryptographicException or FormatException or InvalidOperationException)
        {
            throw new InvalidOperationException(
                $"Cannot rotate the {subject}: it does not open with WH_CREDENTIAL_KEY_PREVIOUS. " +
                "Re-save it through the UI/API (still sealed with the previous key) and retry.",
                exception);
        }

        var resealed = versioned
            ? "v1:" + newBox.Seal(plaintext)
            : newBox.Seal(plaintext);
        if (!string.Equals(
                newBox.Open(versioned ? resealed[3..] : resealed),
                plaintext,
                StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"Cannot rotate the {subject}: resealed value failed verification.");
        }

        return resealed;
    }
}
