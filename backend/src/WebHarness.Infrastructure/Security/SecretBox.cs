using System.Security.Cryptography;
using System.Text;

namespace WebHarness.Infrastructure.Security;

public interface ISecretBox
{
    string Seal(string value);
    string Open(string value);
}

public sealed class AesGcmSecretBox : ISecretBox
{
    private readonly byte[] _key;

    public AesGcmSecretBox(string secret)
    {
        if (Encoding.UTF8.GetByteCount(secret) < 32)
            throw new InvalidOperationException("WH_CREDENTIAL_KEY must contain at least 32 bytes.");
        if (secret.StartsWith("change-me", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "WH_CREDENTIAL_KEY must not be the known template value from .env.example.");
        _key = SHA256.HashData(Encoding.UTF8.GetBytes(secret));
    }

    public string Seal(string value)
    {
        var nonce = RandomNumberGenerator.GetBytes(12);
        var plaintext = Encoding.UTF8.GetBytes(value);
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[16];
        using var aes = new AesGcm(_key, 16);
        aes.Encrypt(nonce, plaintext, ciphertext, tag);
        return Base64UrlEncode(nonce.Concat(tag).Concat(ciphertext).ToArray());
    }

    public string Open(string value)
    {
        var envelope = Base64UrlDecode(value);
        if (envelope.Length < 28) throw new InvalidOperationException("Invalid provider credential.");
        var nonce = envelope.AsSpan(0, 12);
        var tag = envelope.AsSpan(12, 16);
        var ciphertext = envelope.AsSpan(28);
        var plaintext = new byte[ciphertext.Length];
        using var aes = new AesGcm(_key, 16);
        aes.Decrypt(nonce, ciphertext, tag, plaintext);
        return Encoding.UTF8.GetString(plaintext);
    }

    public static string Base64UrlEncode(ReadOnlySpan<byte> bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] Base64UrlDecode(string value)
    {
        var padded = value.Replace('-', '+').Replace('_', '/');
        padded += new string('=', (4 - padded.Length % 4) % 4);
        return Convert.FromBase64String(padded);
    }
}
