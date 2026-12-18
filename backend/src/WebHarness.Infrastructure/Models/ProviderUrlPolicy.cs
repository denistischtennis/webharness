using System.Net;
using System.Net.Sockets;

namespace WebHarness.Infrastructure.Models;

/// <summary>
/// SSRF guard for account-owned (custom) provider base URLs. Literal checks
/// (<see cref="IsSafeBaseUrl"/>) run synchronously at save/test time; DNS
/// resolution checks (<see cref="IsSafeBaseUrlAsync"/>) additionally resolve
/// the host and require every address to be acceptable — applied before the
/// API provider-test call and again at gateway send time for custom
/// providers. The operator gateway catalog bypasses this policy (trusted
/// operator config, e.g. a LAN-local model server).
///
/// By default only globally routable addresses are accepted. Operators who
/// intentionally run local model servers can opt in with
/// WH_ALLOW_PRIVATE_PROVIDER_URLS=1 (<see cref="WebHarnessOptions.AllowPrivateProviderUrls"/>),
/// which also permits loopback/RFC1918 targets; link-local, metadata,
/// multicast, documentation, and unspecified ranges stay blocked either way.
/// Residual risk: DNS rebinding between validation and connect (TOCTOU) —
/// send-time validation narrows the window to a single resolution.
/// </summary>
public static class ProviderUrlPolicy
{
    public static bool IsSafeBaseUrl(string? value, bool allowPrivate = false)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme is not ("http" or "https")) return false;
        if (!string.IsNullOrEmpty(uri.UserInfo)) return false;
        var host = uri.Host.Trim().TrimEnd('.').ToLowerInvariant();
        if (host == "metadata.google.internal") return false;
        if (!allowPrivate &&
            (host is "localhost" ||
             host.EndsWith(".localhost", StringComparison.Ordinal) ||
             host.EndsWith(".local", StringComparison.Ordinal) ||
             host.EndsWith(".internal", StringComparison.Ordinal)))
        {
            return false;
        }

        if (!IPAddress.TryParse(uri.Host, out var literal)) return true;
        return allowPrivate ? !IsAlwaysBlocked(literal) : IsGlobal(literal);
    }

    public static async Task<bool> IsSafeBaseUrlAsync(
        string? value,
        bool allowPrivate,
        CancellationToken cancellationToken)
    {
        if (!IsSafeBaseUrl(value, allowPrivate)) return false;
        var uri = new Uri(value!);
        IPAddress[] addresses;
        try
        {
            addresses = await Dns.GetHostAddressesAsync(uri.Host, cancellationToken);
        }
        catch (Exception exception) when (
            exception is SocketException or ArgumentException)
        {
            return false;
        }

        return addresses.Length > 0 &&
            addresses.All(address => allowPrivate
                ? !IsAlwaysBlocked(address)
                : IsGlobal(address));
    }

    /// <summary>True for globally routable addresses; false for loopback, private, CGNAT, link-local, documentation, benchmarking, multicast, and unspecified ranges.</summary>
    public static bool IsGlobal(IPAddress address) =>
        !IsAlwaysBlocked(address) &&
        !IPAddress.IsLoopback(address) &&
        !IsPrivate(address) &&
        !IsCgnat(address);

    /// <summary>
    /// Ranges blocked even under the private-provider opt-in: link-local
    /// (incl. cloud metadata 169.254.169.254 / fd00:ec2::254), multicast,
    /// unspecified, documentation, and benchmarking space.
    /// </summary>
    public static bool IsAlwaysBlocked(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.Equals(IPAddress.Any) || address.Equals(IPAddress.IPv6Any))
        {
            return true;
        }

        var bytes = address.GetAddressBytes();
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            return bytes[0] == 169 && bytes[1] == 254
                || (bytes[0] == 192 && bytes[1] == 0 && bytes[2] == 0)
                || (bytes[0] == 192 && bytes[1] == 0 && bytes[2] == 2)
                || (bytes[0] == 198 && bytes[1] == 18)
                || (bytes[0] == 198 && bytes[1] == 19)
                || (bytes[0] == 198 && bytes[1] == 51 && bytes[2] == 100)
                || (bytes[0] == 203 && bytes[1] == 0 && bytes[2] == 113)
                || bytes[0] >= 224;
        }

        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            // fe80::/10 link-local, ff00::/8 multicast, 2001:db8::/32 docs,
            // and the EC2 IMDSv6 address.
            return address.Equals(IPAddress.Parse("fd00:ec2::254"))
                || bytes[0] == 0xff
                || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80)
                || (bytes[0] == 0x20 && bytes[1] == 0x01 &&
                    bytes[2] == 0x0d && bytes[3] == 0xb8);
        }

        return true;
    }

    private static bool IsPrivate(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        var bytes = address.GetAddressBytes();
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            return bytes[0] == 10
                || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31)
                || (bytes[0] == 192 && bytes[1] == 168);
        }

        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            return (bytes[0] & 0xfe) == 0xfc; // fc00::/7 unique-local
        }

        return false;
    }

    private static bool IsCgnat(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (address.AddressFamily != AddressFamily.InterNetwork) return false;
        var bytes = address.GetAddressBytes();
        return bytes[0] == 100 && bytes[1] >= 64 && bytes[1] <= 127;
    }
}
