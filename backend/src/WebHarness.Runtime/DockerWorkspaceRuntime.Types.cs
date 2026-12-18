using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class DockerWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private const string HealthScript =
        "const { request } = require(\"node:http\"); " +
        "const q = request({ socketPath: \"" +
        RuntimePaths.RunnerSocket +
        "\", path: \"/api/diagnostic\" }, (r) => " +
        "process.exit(r.statusCode === 200 ? 0 : 1)); " +
        "q.on(\"error\", () => process.exit(1)); q.end();";

    private const string BusyScript =
        "const { request } = require(\"node:http\"); " +
        "const q = request({ socketPath: \"" +
        RuntimePaths.RunnerSocket +
        "\", path: \"/api/busy\" }, (r) => { let body = \"\"; " +
        "r.on(\"data\", (chunk) => body += chunk); " +
        "r.on(\"end\", () => { process.stdout.write(body); " +
        "process.exit(r.statusCode === 200 ? 0 : 1); }); }); " +
        "q.on(\"error\", () => process.exit(1)); q.end();";

    private sealed record InspectCache(
        DateTimeOffset At,
        ContainerInspect? Value);

    private sealed record CreateContainerArgs(
        string Name,
        Guid WorkspaceId,
        string ImageId,
        IReadOnlyList<string> Labels,
        string Network,
        IReadOnlyList<string> Volumes,
        IReadOnlyList<string> Ports,
        IReadOnlyDictionary<string, string>? Environment,
        int ShmMb,
        IReadOnlyList<string> CapAdd,
        IReadOnlyList<string> Devices,
        string User,
        string? Entrypoint,
        IReadOnlyList<string>? Command,
        IReadOnlyList<string> SecurityOpts,
        string? Memory,
        double? Cpus,
        int PidsLimit);

    private sealed class ContainerInspect
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public ContainerConfig? Config { get; set; }
        public ContainerHostConfig? HostConfig { get; set; }
        public ContainerNetworkSettings? NetworkSettings { get; set; }
        public ContainerState? State { get; set; }
    }

    private sealed class ContainerConfig
    {
        public string? Image { get; set; }
        public string? User { get; set; }
        public Dictionary<string, string>? Labels { get; set; }
        public string[]? Env { get; set; }
    }

    private sealed class ContainerHostConfig
    {
        public string? NetworkMode { get; set; }
        public string[]? CapAdd { get; set; }
        public string[]? CapDrop { get; set; }
        public List<DeviceMapping>? Devices { get; set; }
        public long? Memory { get; set; }
        public long? NanoCpus { get; set; }
        public long? PidsLimit { get; set; }
        public long? ShmSize { get; set; }
        public Dictionary<string, List<PortBinding>?>? PortBindings { get; set; }
        public string[]? Binds { get; set; }
        public string[]? SecurityOpt { get; set; }
    }

    private sealed class DeviceMapping
    {
        public string PathOnHost { get; set; } = "";
        public string PathInContainer { get; set; } = "";
    }

    private sealed class PortBinding
    {
        public string? HostIp { get; set; }
        public string? HostPort { get; set; }
    }

    private sealed class ContainerNetworkSettings
    {
        public Dictionary<string, NetworkEndpoint>? Networks { get; set; }
    }

    private sealed class NetworkEndpoint
    {
        public string? Gateway { get; set; }
    }

    private sealed class ContainerState
    {
        public string? Status { get; set; }
    }

    private sealed class VolumeInspect
    {
        public string Name { get; set; } = "";
        public Dictionary<string, string>? Labels { get; set; }
    }

    private sealed class NetworkInspect
    {
        public string Name { get; set; } = "";
        public string? Driver { get; set; }
        public Dictionary<string, string>? Labels { get; set; }
    }

    [GeneratedRegex(@"^\s*dhcp-option\s+DNS\s+(\S+)\s*$",
        RegexOptions.IgnoreCase | RegexOptions.Multiline)]
    private static partial Regex VpnDnsPattern();

    [GeneratedRegex(@"^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?$")]
    private static partial Regex PortPattern();

    [GeneratedRegex(@"^([1-9][0-9]*)([bkmg]?)$", RegexOptions.IgnoreCase)]
    private static partial Regex SizePattern();

    [GeneratedRegex("^sha256:[0-9a-f]{64}$")]
    private static partial Regex ImageIdPattern();
}
