using System.Text;
using WebHarness.Domain;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

public sealed class SecurityTests
{
    [Fact]
    public void SecretBoxRoundTripsAndRejectsTampering()
    {
        var box = new AesGcmSecretBox(
            "test-credential-key-with-at-least-32-bytes");
        var sealedValue = box.Seal("provider-api-key");

        Assert.NotEqual("provider-api-key", sealedValue);
        Assert.Equal("provider-api-key", box.Open(sealedValue));

        var bytes = AesGcmSecretBox.Base64UrlDecode(sealedValue);
        bytes[^1] ^= 0x01;
        var tampered = AesGcmSecretBox.Base64UrlEncode(bytes);
        Assert.ThrowsAny<System.Security.Cryptography.CryptographicException>(
            () => box.Open(tampered));
    }

    [Fact]
    public void SecretBoxRequiresAStrongKey()
    {
        Assert.Throws<InvalidOperationException>(
            () => new AesGcmSecretBox("too-short"));
    }

    [Fact]
    public void KnownTemplateSecretsAreRejected()
    {
        // The .env.example values are long enough to pass a length check but are
        // public knowledge; startup must refuse them.
        Assert.Throws<InvalidOperationException>(
            () => new AesGcmSecretBox("change-me-independent-encryption-key"));
        Assert.Throws<InvalidOperationException>(
            () => ModelAccountsService.ValidateSecret(
                "change-me-independent-signing-secret"));
    }

    [Fact]
    public void MalformedStoredCredentialsFailCleanly()
    {
        var service = new PasswordService();
        var corrupt = new Account
        {
            PasswordScheme = PasswordService.ScryptScheme,
            Salt = "abcd",
            PasswordHash = "not-hex!",
        };
        Assert.False(service.Verify(corrupt, "whatever-42", out _));

        var unknownScheme = new Account
        {
            PasswordScheme = "argon2id",
            Salt = "abcd",
            PasswordHash = service.HashPbkdf2("some-password-42"),
        };
        Assert.False(service.Verify(unknownScheme, "some-password-42", out _));
    }

    [Fact]
    public void LegacyUsernameMirrorsTheTsDerivation()
    {
        Assert.Equal("bob-", LegacyMigration.LegacyUsername(
            "bob!!@example.com", new HashSet<string>()));
        Assert.Equal("bob", LegacyMigration.LegacyUsername(
            "__bob@example.com", new HashSet<string>()));

        var used = new HashSet<string> { "bob" };
        Assert.Equal("bob-2", LegacyMigration.LegacyUsername(
            "bob@example.com", used));
        Assert.Equal("bob-3", LegacyMigration.LegacyUsername(
            "bob@other.example", used));
    }

    [Fact]
    public void ScryptMatchesTheRfc7914Vector()
    {
        var derived = Scrypt.DeriveKey(
            "password",
            Encoding.UTF8.GetBytes("NaCl"),
            1024,
            8,
            16,
            64);

        Assert.Equal(
            "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162" +
            "2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640",
            Convert.ToHexString(derived).ToLowerInvariant());
    }

    [Fact]
    public void PasswordServiceVerifiesLegacyScryptHashes()
    {
        var account = new Account
        {
            PasswordScheme = "scrypt",
            Salt = "00112233445566778899aabbccddeeff",
            PasswordHash =
                "1e2c6ddd59843d4c244fe54f9d6613a8677c2726db7bb3f948227853b081b281",
        };

        // scrypt is the canonical scheme, so a valid scrypt hash needs no rehash.
        Assert.True(new PasswordService().Verify(
            account, "legacy-password-42", out var needsRehash));
        Assert.False(needsRehash);
        Assert.False(new PasswordService().Verify(
            account, "wrong-password", out _));
    }

    [Fact]
    public void PasswordServiceHashesNewPasswordsAsScrypt()
    {
        var service = new PasswordService();
        var (hash, salt) = PasswordService.CreateCredential("new-password-42");
        var account = new Account
        {
            PasswordScheme = PasswordService.ScryptScheme,
            Salt = salt,
            PasswordHash = hash,
        };

        Assert.NotEqual(hash, PasswordService.CreateCredential("new-password-42").Hash);
        Assert.True(service.Verify(account, "new-password-42", out var needsRehash));
        Assert.False(needsRehash);
        Assert.False(service.Verify(account, "wrong-password", out _));
    }

    [Fact]
    public void PasswordServiceUpgradesPbkdf2CredentialsOnSignIn()
    {
        var service = new PasswordService();
        var account = new Account
        {
            PasswordScheme = PasswordService.Pbkdf2Scheme,
            PasswordHash = service.HashPbkdf2("interim-password-42"),
        };

        Assert.True(service.Verify(account, "interim-password-42", out var needsRehash));
        Assert.True(needsRehash);
        Assert.False(service.Verify(account, "wrong-password", out _));
    }

    [Fact]
    public void WorkspaceKeyIsStableAndBoundToTheWorkspace()
    {
        var id = Guid.Parse("cc7b6c2c-81e9-4c74-9a4f-46b80aeb1bb9");
        var first = Tokens.WorkspaceKey("a-test-gateway-secret-of-32-bytes!!", id);
        var second = Tokens.WorkspaceKey("a-test-gateway-secret-of-32-bytes!!", id);
        var other = Tokens.WorkspaceKey(
            "a-test-gateway-secret-of-32-bytes!!", Guid.NewGuid());

        Assert.Equal(first, second);
        Assert.NotEqual(first, other);
        Assert.Matches(
            "^wh_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[A-Za-z0-9_-]{43}$",
            first);
    }

    [Fact]
    public void SessionTokensAreOpaqueAndWellFormed()
    {
        var token = Tokens.Create();

        Assert.Equal(43, token.Length);
        Assert.True(Tokens.IsWellFormed(token));
        Assert.False(Tokens.IsWellFormed("short"));
        Assert.False(Tokens.IsWellFormed($"{token}!"));
    }
}
