using System.Text.RegularExpressions;

namespace WebHarness.Contracts;

/// <summary>
/// Strict RFC 4648 base64, matching the `z.base64()` archive fields the browser
/// sends. Base64url payloads and embedded whitespace are rejected instead of
/// being silently rewritten, so a decoded archive always matches the uploaded one.
/// </summary>
public static partial class Base64Archive
{
    [GeneratedRegex(
        @"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
        RegexOptions.CultureInvariant)]
    private static partial Regex Standard();

    public static bool IsValid(string? value) =>
        value is { Length: > 0 } && Standard().IsMatch(value);

    /// <summary>Validates and decodes, capping the decoded size at <paramref name="maxBytes"/>.</summary>
    public static bool TryDecode(string? value, long maxBytes, out byte[] decoded)
    {
        decoded = [];
        if (!IsValid(value)) return false;
        try
        {
            decoded = Convert.FromBase64String(value!);
        }
        catch (FormatException)
        {
            decoded = [];
            return false;
        }

        if (decoded.Length > maxBytes)
        {
            decoded = [];
            return false;
        }

        return true;
    }
}
