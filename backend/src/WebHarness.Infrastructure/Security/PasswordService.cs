using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Identity;
using WebHarness.Domain;

namespace WebHarness.Infrastructure.Security;

public sealed class PasswordService
{
    public const string ScryptScheme = "scrypt";
    public const string Pbkdf2Scheme = "pbkdf2";

    private const int ScryptN = 32768;
    private const int ScryptR = 8;
    private const int ScryptP = 1;
    private readonly PasswordHasher<Account> _hasher = new();
    private readonly byte[] _fakeSalt = RandomNumberGenerator.GetBytes(16);

    /// <summary>Creates a scrypt credential pair, the format the Node host stored.</summary>
    public static (string Hash, string Salt) CreateCredential(string password)
    {
        var salt = NewSalt();
        return (NewScryptHash(password, salt), salt);
    }

    /// <summary>PBKDF2 hashing, kept only for credentials written before scrypt was restored.</summary>
    public string HashPbkdf2(string password) => _hasher.HashPassword(new Account(), password);

    public bool Verify(Account account, string password, out bool needsRehash)
    {
        needsRehash = false;
        if (account.PasswordScheme.Equals(ScryptScheme, StringComparison.OrdinalIgnoreCase))
        {
            // Node passed the stored hex salt to scrypt as a UTF-8 string.
            var salt = Encoding.UTF8.GetBytes(account.Salt);
            byte[] expected;
            try
            {
                expected = Convert.FromHexString(account.PasswordHash);
            }
            catch (Exception exception) when (
                exception is FormatException or ArgumentException)
            {
                // Corrupt stored hash: burn the same derivation cost, then fail.
                VerifyUnknown(password);
                return false;
            }
            if (expected.Length == 0)
            {
                VerifyUnknown(password);
                return false;
            }
            var candidate = Scrypt.DeriveKey(password, salt, ScryptN, ScryptR, ScryptP, expected.Length);
            if (!CryptographicOperations.FixedTimeEquals(candidate, expected)) return false;
            return true;
        }
        if (!account.PasswordScheme.Equals(Pbkdf2Scheme, StringComparison.OrdinalIgnoreCase))
        {
            // Unknown scheme: same cost as an unknown username, then fail.
            VerifyUnknown(password);
            return false;
        }

        var result = _hasher.VerifyHashedPassword(account, account.PasswordHash, password);
        if (result == PasswordVerificationResult.Failed) return false;
        // Any surviving pbkdf2 credential is upgraded to scrypt on next sign-in.
        needsRehash = true;
        return true;
    }

    /// <summary>Runs the expensive derivation even for unknown usernames.</summary>
    public bool VerifyUnknown(string password)
    {
        var candidate = Scrypt.DeriveKey(password, _fakeSalt, ScryptN, ScryptR, ScryptP, 32);
        return CryptographicOperations.FixedTimeEquals(candidate, new byte[32]);
    }

    public static string NewSalt() => Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();

    public static string NewScryptHash(string password, string salt)
    {
        var key = Scrypt.DeriveKey(password, Encoding.UTF8.GetBytes(salt), ScryptN, ScryptR, ScryptP, 32);
        return Convert.ToHexString(key).ToLowerInvariant();
    }
}

public static class Tokens
{
    public static string Create() =>
        AesGcmSecretBox.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    public static string Digest(string token) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))).ToLowerInvariant();

    public static bool IsWellFormed(string? token) =>
        token is { Length: 43 } && token.All(character =>
            char.IsAsciiLetterOrDigit(character) || character is '-' or '_');

    public static string WorkspaceKey(string secret, Guid workspaceId)
    {
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secret));
        var signature = hmac.ComputeHash(Encoding.UTF8.GetBytes(workspaceId.ToString("D")));
        return $"wh_{workspaceId:D}_{AesGcmSecretBox.Base64UrlEncode(signature)}";
    }
}
