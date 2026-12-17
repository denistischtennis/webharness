using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using WebHarness.Contracts;

namespace WebHarness.Runtime;

internal sealed partial class RuntimeOptions
{
    public required string SocketPath { get; init; }
    public required string RegistrationsPath { get; init; }
    public required SbxOptions Sbx { get; init; }
    public required DockerOptions Docker { get; init; }
    public bool AllowDefaultEgress { get; init; }
    public long ToolMaxBytes { get; init; } = Limits.ToolArchiveAbsoluteMaxBytes;

    public static RuntimeOptions FromEnvironment()
    {
        // Collect every problem instead of throwing on the first one: operators
        // source one .env into three processes and should see the full list.
        var errors = new List<string>();
        var socket = Read("WH_RUNTIME_SOCKET");
        if (!socket.StartsWith('/'))
            errors.Add("WH_RUNTIME_SOCKET must be an absolute path.");

        var registrationsPath = Read("WH_RUNTIME_REGISTRATIONS_FILE");
        if (registrationsPath.Length == 0)
        {
            registrationsPath = Path.Combine(
                Path.GetDirectoryName(socket) ?? "",
                "webharness-runtime-registrations.json");
        }

        var options = new RuntimeOptions
        {
            SocketPath = socket,
            RegistrationsPath = registrationsPath,
            Sbx = SbxOptions.FromEnvironment(errors),
            Docker = DockerOptions.FromEnvironment(errors),
            AllowDefaultEgress = Read("WH_SBX_ALLOW_DEFAULT_EGRESS") == "1",
            ToolMaxBytes = ReadLong(
                "WH_TOOL_MAX_BYTES",
                Limits.ToolArchiveAbsoluteMaxBytes,
                1024 * 1024,
                Limits.ToolArchiveAbsoluteMaxBytes,
                errors),
        };
        if (errors.Count > 0)
        {
            throw new InvalidOperationException(
                "Invalid webharness configuration:\n- " + string.Join("\n- ", errors));
        }

        return options;
    }

    internal static string Read(string name, string fallback = "") =>
        Environment.GetEnvironmentVariable(name) is { Length: > 0 } value
            ? value
            : fallback;

    internal static int ReadInt(
        string name,
        int fallback,
        int minimum,
        int maximum,
        List<string>? errors = null)
    {
        var raw = Read(name);
        if (raw.Length == 0) return fallback;
        if (!int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ||
            value < minimum || value > maximum)
        {
            var message = $"{name} must be an integer between {minimum} and {maximum}.";
            if (errors is not null)
            {
                errors.Add(message);
                return fallback;
            }

            throw new InvalidOperationException(message);
        }
        return value;
    }

    internal static long ReadLong(
        string name,
        long fallback,
        long minimum,
        long maximum,
        List<string>? errors = null)
    {
        var raw = Read(name);
        if (raw.Length == 0) return fallback;
        if (!long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ||
            value < minimum || value > maximum)
        {
            var message = $"{name} must be an integer between {minimum} and {maximum}.";
            if (errors is not null)
            {
                errors.Add(message);
                return fallback;
            }

            throw new InvalidOperationException(message);
        }
        return value;
    }

    internal static double ReadDouble(
        string name,
        double fallback,
        double minimum,
        double maximum,
        List<string>? errors = null)
    {
        var raw = Read(name);
        if (raw.Length == 0) return fallback;
        if (!double.TryParse(
                raw,
                NumberStyles.Float,
                CultureInfo.InvariantCulture,
                out var value) ||
            !double.IsFinite(value) || value < minimum || value > maximum)
        {
            var message = $"{name} must be a number between {minimum} and {maximum}.";
            if (errors is not null)
            {
                errors.Add(message);
                return fallback;
            }

            throw new InvalidOperationException(message);
        }
        return value;
    }

    internal static string[] ReadList(string name, string fallback) =>
        Read(name, fallback)
            .Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
}

internal sealed partial class SbxOptions
{
    public required string Bin { get; init; }
    public required string Template { get; init; }
    public required string DefaultBundle { get; init; }
    public required int Cpus { get; init; }
    public required string Memory { get; init; }
    public required string VpnDns { get; init; }
    public required string BaseDns { get; init; }
    public string? ToolArchivesRoot { get; init; }
    public required TimeSpan IdleStop { get; init; }
    public string? ModelGatewayUrl { get; init; }
    public string? ModelGatewaySecret { get; init; }

    public static SbxOptions FromEnvironment(List<string> errors)
    {
        var template = RuntimeOptions.Read(
            "WH_SBX_TEMPLATE", "workspace-harness-sbx:local");
        if (!TemplatePattern().IsMatch(template))
            errors.Add("WH_SBX_TEMPLATE must be an image reference.");

        var memory = RuntimeOptions.Read("WH_SBX_MEMORY", "8g");
        if (!MemoryPattern().IsMatch(memory))
            errors.Add("WH_SBX_MEMORY must use binary units such as 8g.");

        var cpusRaw = RuntimeOptions.Read("WH_SBX_CPUS", "0");
        var cpus = 0;
        if (!int.TryParse(
                cpusRaw,
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out cpus) ||
            cpus < 0)
        {
            errors.Add("WH_SBX_CPUS must be a non-negative integer.");
            cpus = 0;
        }

        var vpnDns = RuntimeOptions.Read("WH_SBX_VPN_DNS", "10.98.0.1");
        if (!IPAddress.TryParse(vpnDns, out _))
            errors.Add("WH_SBX_VPN_DNS must be an IP address.");

        var baseDns = RuntimeOptions.Read("WH_SBX_BASE_DNS", "1.1.1.1");
        if (!IPAddress.TryParse(baseDns, out _))
            errors.Add("WH_SBX_BASE_DNS must be an IP address.");

        var toolArchivesRoot = RuntimeOptions.Read("WH_GLOBAL_TOOLS_ROOT");
        if (toolArchivesRoot.Length > 0 && !Path.IsPathRooted(toolArchivesRoot))
            errors.Add("WH_GLOBAL_TOOLS_ROOT must be an absolute path.");

        var idleMinutes = RuntimeOptions.ReadDouble(
            "WH_IDLE_STOP_MINUTES", 30, 0, 7 * 24 * 60, errors);
        var (modelGatewayUrl, modelGatewaySecret) = GatewayPair(errors);

        return new SbxOptions
        {
            Bin = RuntimeOptions.Read("WH_SBX_BIN", "sbx"),
            Template = template,
            DefaultBundle = RuntimeOptions.Read(
                "WH_DEFAULT_BUNDLE", "/opt/workspace-harness/defaults/v2"),
            Cpus = cpus,
            Memory = memory,
            VpnDns = vpnDns,
            BaseDns = baseDns,
            ToolArchivesRoot = toolArchivesRoot.Length > 0 ? toolArchivesRoot : null,
            IdleStop = TimeSpan.FromMinutes(idleMinutes),
            ModelGatewayUrl = modelGatewayUrl,
            ModelGatewaySecret = modelGatewaySecret,
        };
    }

    internal static (string? Url, string? Secret) GatewayPair(List<string>? errors = null)
    {
        var url = RuntimeOptions.Read("WH_MODEL_GATEWAY_URL");
        var secret = RuntimeOptions.Read("WH_GATEWAY_SECRET");
        if ((url.Length == 0) != (secret.Length == 0))
        {
            var message =
                "WH_MODEL_GATEWAY_URL and WH_GATEWAY_SECRET must be configured together.";
            if (errors is not null)
            {
                errors.Add(message);
                return (null, null);
            }

            throw new InvalidOperationException(message);
        }

        if (url.Length > 0 && (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)))
        {
            const string message = "WH_MODEL_GATEWAY_URL must be an absolute URL.";
            if (errors is not null)
            {
                errors.Add(message);
                return (null, null);
            }

            throw new InvalidOperationException(message);
        }

        return (url.Length > 0 ? url : null, secret.Length > 0 ? secret : null);
    }

    [GeneratedRegex("^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$")]
    private static partial Regex TemplatePattern();

    [GeneratedRegex("^[1-9][0-9]*[mg]$", RegexOptions.IgnoreCase)]
    private static partial Regex MemoryPattern();
}

internal sealed partial class DockerOptions
{
    public required string Bin { get; init; }
    public required string Image { get; init; }
    public required string? Memory { get; init; }
    public required double? Cpus { get; init; }
    public required int PidsLimit { get; init; }
    public required int ShmMb { get; init; }
    public required string User { get; init; }
    public required string? VpnDns { get; init; }
    public required IReadOnlyList<string> CapAdd { get; init; }
    public required IReadOnlyList<string> Devices { get; init; }
    public required IReadOnlyList<string> SecurityOpts { get; init; }
    public required TimeSpan IdleStop { get; init; }
    public required TimeSpan CommandTimeout { get; init; }
    public string? ModelGatewayUrl { get; init; }
    public string? ModelGatewaySecret { get; init; }
    public string? ToolArchivesRoot { get; init; }
    public required string VpnLanSubnets { get; init; }

    public static DockerOptions FromEnvironment(List<string> errors)
    {
        var image = RuntimeOptions.Read(
            "WH_CONTAINER_IMAGE", "workspace-harness:local").Trim();
        if (image.Length > 300 || !ImagePattern().IsMatch(image))
            errors.Add("WH_CONTAINER_IMAGE must be a Docker image reference.");

        var memory = RuntimeOptions.Read("WH_CONTAINER_MEMORY");
        if (memory.Length > 0 && !MemoryPattern().IsMatch(memory))
            errors.Add("WH_CONTAINER_MEMORY must be a size such as 8g or 512m.");

        var cpusRaw = RuntimeOptions.Read("WH_CONTAINER_CPUS");
        double? cpus = null;
        if (cpusRaw.Length > 0)
        {
            if (!double.TryParse(
                    cpusRaw,
                    NumberStyles.Float,
                    CultureInfo.InvariantCulture,
                    out var parsed) ||
                !double.IsFinite(parsed) || parsed <= 0 || parsed > 1024)
            {
                errors.Add("WH_CONTAINER_CPUS must be a positive number.");
            }
            else
            {
                cpus = parsed;
            }
        }

        var user = RuntimeOptions.Read("WH_CONTAINER_USER", "0:0").Trim();
        if (!UserPattern().IsMatch(user))
            errors.Add("WH_CONTAINER_USER must be `uid` or `uid:gid`.");

        var vpnDns = RuntimeOptions.Read("WH_CONTAINER_VPN_DNS").Trim();
        if (vpnDns.Length > 0 &&
            (!IPAddress.TryParse(vpnDns, out var address) ||
             address.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork))
        {
            errors.Add("WH_CONTAINER_VPN_DNS must be an IPv4 address.");
        }

        var capAdd = RuntimeOptions.ReadList(
                "WH_CONTAINER_CAP_ADD", string.Join(',', SbxOptionsDefaults.CapAdd))
            .Select(entry => entry.Trim().ToUpperInvariant().Replace("CAP_", "", StringComparison.Ordinal))
            .Where(entry => entry.Length > 0)
            .ToArray();
        if (capAdd.Length == 0 ||
            capAdd.Any(entry => !CapabilityPattern().IsMatch(entry)))
        {
            errors.Add("WH_CONTAINER_CAP_ADD must be a comma-separated capability list.");
        }
        if (capAdd.Contains("ALL", StringComparer.Ordinal) ||
            capAdd.Contains("NET_ADMIN", StringComparer.Ordinal) ||
            capAdd.Contains("SYS_ADMIN", StringComparer.Ordinal))
        {
            errors.Add("WH_CONTAINER_CAP_ADD cannot grant ALL, NET_ADMIN, or SYS_ADMIN.");
        }

        var devices = RuntimeOptions.ReadList("WH_CONTAINER_DEVICES", "");
        if (devices.Any(entry => !entry.StartsWith('/')))
            errors.Add("WH_CONTAINER_DEVICES entries must be absolute paths.");

        var securityOpts = RuntimeOptions.ReadList(
            "WH_CONTAINER_SECURITY_OPTS", "no-new-privileges=true");
        if (securityOpts.Length == 0)
            errors.Add("WH_CONTAINER_SECURITY_OPTS must list at least one option.");

        var toolArchivesRoot = RuntimeOptions.Read("WH_GLOBAL_TOOLS_ROOT");
        if (toolArchivesRoot.Length > 0 && !Path.IsPathRooted(toolArchivesRoot))
            errors.Add("WH_GLOBAL_TOOLS_ROOT must be an absolute path.");

        var idleMinutes = RuntimeOptions.ReadDouble(
            "WH_IDLE_STOP_MINUTES", 30, 0, 7 * 24 * 60, errors);
        var timeoutMs = RuntimeOptions.ReadInt(
            "WH_CONTAINER_COMMAND_TIMEOUT_MS", 120_000, 100, 600_000, errors);
        var (modelGatewayUrl, modelGatewaySecret) = SbxOptions.GatewayPair(errors);

        return new DockerOptions
        {
            Bin = RuntimeOptions.Read("WH_DOCKER_BIN", "/usr/bin/docker"),
            Image = image,
            Memory = memory.Length > 0 ? memory : null,
            Cpus = cpus,
            PidsLimit = RuntimeOptions.ReadInt(
                "WH_CONTAINER_PIDS_LIMIT", 4096, 16, 4_194_304, errors),
            ShmMb = RuntimeOptions.ReadInt(
                "WH_CONTAINER_SHM_MB", 1024, 64, 65_536, errors),
            User = user,
            VpnDns = vpnDns.Length > 0 ? vpnDns : null,
            CapAdd = capAdd,
            Devices = devices,
            SecurityOpts = securityOpts,
            IdleStop = TimeSpan.FromMinutes(idleMinutes),
            CommandTimeout = TimeSpan.FromMilliseconds(timeoutMs),
            ModelGatewayUrl = modelGatewayUrl,
            ModelGatewaySecret = modelGatewaySecret,
            ToolArchivesRoot = toolArchivesRoot.Length > 0 ? toolArchivesRoot : null,
            VpnLanSubnets = RuntimeOptions.Read("WH_VPN_LAN_SUBNETS"),
        };
    }

    [GeneratedRegex("^[A-Za-z0-9][A-Za-z0-9._/:@-]*$")]
    private static partial Regex ImagePattern();

    [GeneratedRegex("^[1-9][0-9]*[bkmg]?$", RegexOptions.IgnoreCase)]
    private static partial Regex MemoryPattern();

    [GeneratedRegex(@"^\d+(:\d+)?$")]
    private static partial Regex UserPattern();

    [GeneratedRegex("^[A-Z][A-Z0-9_]*$")]
    private static partial Regex CapabilityPattern();
}

internal static class SbxOptionsDefaults
{
    public static readonly string[] CapAdd =
    [
        "CHOWN",
        "DAC_OVERRIDE",
        "FSETID",
        "FOWNER",
        "MKNOD",
        "NET_BIND_SERVICE",
        "NET_RAW",
        "SETFCAP",
        "SETGID",
        "SETPCAP",
        "SETUID",
        "SYS_CHROOT",
        "KILL",
        "AUDIT_WRITE",
        "SYS_PTRACE",
    ];
}
