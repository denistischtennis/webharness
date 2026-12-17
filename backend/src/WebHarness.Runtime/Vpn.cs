using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal static partial class Vpn
{
    public static string RuntimeConfig(
        string config,
        string? authFile = null,
        bool tcpFallback = true)
    {
        var lines = config.Split('\n')
            .Where(line => !UpDownPattern().IsMatch(line))
            .Select(line =>
                authFile is not null && BareAuthPattern().IsMatch(line)
                    ? $"auth-user-pass {authFile}"
                    : line)
            .ToList();
        if (!tcpFallback ||
            !lines.Any(line => ProtoUdpPattern().IsMatch(line)))
        {
            return string.Join('\n', lines);
        }

        var hosts = new List<string>();
        var tcp443 = new HashSet<string>(StringComparer.Ordinal);
        foreach (var line in lines)
        {
            var match = RemotePattern().Match(line);
            if (!match.Success) continue;
            var host = match.Groups[1].Value;
            if (!hosts.Contains(host, StringComparer.Ordinal)) hosts.Add(host);
            if (match.Groups[2].Value == "443") tcp443.Add(host);
        }
        var additions = hosts
            .Where(host => !tcp443.Contains(host))
            .Select(host => $"remote {host} 443")
            .ToList();
        var output = new List<string>();
        var inserted = false;
        foreach (var line in lines)
        {
            if (RemoteRandomPattern().IsMatch(line)) continue;
            if (ProtoUdpPattern().IsMatch(line))
            {
                output.Add("proto tcp");
                continue;
            }
            if (!inserted && RemoteStartPattern().IsMatch(line))
            {
                output.AddRange(additions);
                inserted = true;
            }
            output.Add(line);
        }
        if (!inserted)
            output.AddRange(additions);
        return string.Join('\n', output);
    }

    public static string AuthFile(string auth)
    {
        var normalized = auth.Replace("\r\n", "\n", StringComparison.Ordinal);
        var newline = normalized.IndexOf('\n', StringComparison.Ordinal);
        if (newline >= 0)
        {
            var username = normalized[..newline].Trim();
            var password = normalized[(newline + 1)..].TrimEnd('\n');
            return $"{username}\n{password}\n";
        }
        var trimmed = normalized.Trim();
        var separator = trimmed.IndexOf(':', StringComparison.Ordinal);
        return separator > 0
            ? $"{trimmed[..separator]}\n{trimmed[(separator + 1)..]}\n"
            : $"{trimmed}\n";
    }

    public static IReadOnlyList<string> Endpoints(string config)
    {
        var endpoints = new List<string>();
        foreach (var line in config.Split('\n'))
        {
            var match = RemotePattern().Match(line);
            if (!match.Success) continue;
            var host = match.Groups[1].Value;
            if (!endpoints.Contains(host, StringComparer.Ordinal))
                endpoints.Add(host);
        }
        return endpoints;
    }

    public static async Task<IReadOnlyList<string>> HostAddressesAsync(
        string host,
        CancellationToken cancellationToken)
    {
        if (IPAddress.TryParse(host, out var literal))
            return [literal.ToString()];
        try
        {
            var addresses = await Dns.GetHostAddressesAsync(host, cancellationToken);
            return addresses
                .Select(address => address.ToString())
                .Distinct(StringComparer.Ordinal)
                .ToList();
        }
        catch (SocketException)
        {
            return [];
        }
    }

    public static string Pin(string address) =>
        IPAddress.TryParse(address, out var parsed) &&
        parsed.AddressFamily == AddressFamily.InterNetworkV6
            ? $"{address}/128"
            : address;

    public static string ShellQuote(string value) =>
        $"'{value.Replace("'", "'\\''", StringComparison.Ordinal)}'";

    public static string BuildCommand(params string[] parts)
    {
        var builder = new StringBuilder();
        foreach (var part in parts)
        {
            if (builder.Length > 0) builder.Append(' ');
            builder.Append(part);
        }
        return builder.ToString();
    }

    [GeneratedRegex(@"^\s*(up|down)\s", RegexOptions.IgnoreCase)]
    private static partial Regex UpDownPattern();

    [GeneratedRegex(@"^\s*auth-user-pass\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex BareAuthPattern();

    [GeneratedRegex(@"^\s*proto\s+udp(?:4|6)?\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex ProtoUdpPattern();

    [GeneratedRegex(@"^\s*remote\s+([^\s#]+)(?:\s+(\d+))?", RegexOptions.IgnoreCase)]
    private static partial Regex RemotePattern();

    [GeneratedRegex(@"^\s*remote-random\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex RemoteRandomPattern();

    [GeneratedRegex(@"^\s*remote\s+", RegexOptions.IgnoreCase)]
    private static partial Regex RemoteStartPattern();
}
