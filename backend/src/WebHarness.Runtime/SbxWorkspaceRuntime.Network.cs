using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

internal sealed partial class SbxWorkspaceRuntime : IWorkspaceRuntime, IDisposable
{
    private async Task StartRunnerAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var command =
            $"cd {WorkspacePath} && nohup node --experimental-strip-types " +
            $"{AppDir}/src/runner/main.ts >/tmp/workspace-runner.log 2>&1 &";
        var result = await ExecRawAsync(
            SandboxName(workspaceId),
            ["sh", "-c", command],
            null,
            "agent",
            TimeSpan.FromSeconds(120),
            ModelGatewayValues(workspaceId),
            cancellationToken);
        if (result.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The workspace runner could not be started.");
    }

    private Task<bool> RunnerHealthyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        RunnerRespondsAsync(workspaceId, cancellationToken);

    private async Task<bool> RunnerRespondsAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var script =
            "const { request } = require(\"node:http\"); " +
            "const q = request({ socketPath: " +
            JsonSerializer.Serialize(RunnerSocket) +
            ", path: \"/api/diagnostic\" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); " +
            "q.on(\"error\", () => process.exit(1)); q.end();";
        try
        {
            var probe = await ExecRawAsync(
                SandboxName(workspaceId),
                ["node", "-e", script],
                null,
                "agent",
                TimeSpan.FromSeconds(120),
                [],
                cancellationToken);
            return probe.ExitCode == 0;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            // ExecRawAsync already converts failures; any transport error simply
            // means "not responding" (the TS runnerResponds caught everything).
            return false;
        }
    }

    private async Task PublishPortsAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var desired = _registry.PortsOf(workspaceId)
            .Select(mapping =>
            {
                var match = PortPattern().Match(mapping);
                if (!match.Success ||
                    int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) > 65_535 ||
                    int.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture) > 65_535)
                {
                    throw new WorkspaceConflictException("Invalid workspace port.");
                }
                return new PortMapping(
                    int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture),
                    int.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture),
                    match.Groups[3].Success ? match.Groups[3].Value : "tcp");
            })
            .ToList();
        var name = SandboxName(workspaceId);
        var raw = await RunSbxAsync(
            ["port", "ls", name, "--json"], cancellationToken);
        using var document = JsonDocument.Parse(raw);
        var existing = document.RootElement.EnumerateArray()
            .Select(entry => new PublishedPort(
                entry.TryGetProperty("host_ip", out var hostIp) ? hostIp.GetString() : null,
                entry.TryGetProperty("host_port", out var hostPort) && hostPort.TryGetInt32(out var hp) ? hp : null,
                entry.TryGetProperty("sandbox_port", out var sandboxPort) && sandboxPort.TryGetInt32(out var sp) ? sp : null,
                entry.TryGetProperty("protocol", out var protocol) ? protocol.GetString() : null))
            .ToList();
        var published = new HashSet<string>(StringComparer.Ordinal);
        foreach (var port in existing)
        {
            if (port.HostPort is null || port.SandboxPort is null) continue;
            var protocol = StripIpFamily(port.Protocol);
            var wanted = desired.Any(entry =>
                entry.HostPort == port.HostPort &&
                entry.SandboxPort == port.SandboxPort &&
                entry.Protocol == protocol);
            if (wanted && (port.HostIp is "0.0.0.0" or "" or null))
            {
                published.Add(
                    $"{port.HostPort}:{port.SandboxPort}/{protocol}");
                continue;
            }
            var address = port.HostIp ?? "";
            var prefix = address.Length == 0
                ? ""
                : address.Contains(':', StringComparison.Ordinal)
                    ? $"[{address}]:"
                    : $"{address}:";
            await RunSbxAsync(
                ["port", "unpublish", name,
                    $"{prefix}{port.HostPort}:{port.SandboxPort}/{port.Protocol ?? "tcp"}"],
                cancellationToken);
        }
        foreach (var port in desired)
        {
            var mapping = $"{port.HostPort}:{port.SandboxPort}/{port.Protocol}";
            if (published.Contains(mapping)) continue;
            published.Add(mapping);
            await RunSbxAsync(
                ["port", "publish", name, $"0.0.0.0:{mapping}"],
                cancellationToken);
        }
    }

    private async Task SyncNetworkPolicyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        if (_allowDefaultEgress) return;
        var vpn = _registry.VpnOf(workspaceId);
        var name = SandboxName(workspaceId);
        var enabled = vpn?.Enabled == true;
        var vpnConfig = enabled ? vpn?.Config.Trim() ?? "" : "";
        var tunneled = vpnConfig.Length > 0;
        var endpoints = tunneled ? Vpn.Endpoints(vpnConfig) : [];
        if (tunneled && endpoints.Count == 0)
            throw new WorkspaceConflictException(
                "The VPN profile has no remote endpoint.");
        IReadOnlyList<string> targets = tunneled || !enabled
            ? ["**"]
            : await VpnTargetsAsync([], cancellationToken);
        var wanted = new HashSet<string>(targets, StringComparer.Ordinal);
        var output = await RunSbxAsync(
            ["policy", "ls", "--json"], cancellationToken);
        using var policy = JsonDocument.Parse(output);
        var rules = policy.RootElement.TryGetProperty("rules", out var ruleArray)
            ? ruleArray.EnumerateArray().ToList()
            : [];
        var scoped = rules
            .Where(rule =>
                rule.TryGetProperty("applies_to", out var applies) &&
                applies.GetString() == $"sandbox:{name}" &&
                rule.TryGetProperty("decision", out var decision) &&
                decision.GetString() == "allow" &&
                rule.TryGetProperty("resource_type", out var type) &&
                (type.GetString()?.StartsWith("network", StringComparison.Ordinal) ?? false))
            .ToList();
        var transports = new[] { "net:connect:tcp", "net:connect:udp" };

        bool Current(JsonElement rule)
        {
            var resources = rule.TryGetProperty("resources", out var list)
                ? list.EnumerateArray().Select(item => item.GetString() ?? "").ToList()
                : [];
            var actions = rule.TryGetProperty("actions", out var actionList)
                ? actionList.EnumerateArray().Select(item => item.GetString() ?? "").ToList()
                : [];
            return resources.Count == wanted.Count &&
                resources.All(wanted.Contains) &&
                transports.All(actions.Contains);
        }

        foreach (var rule in scoped)
        {
            if (!rule.TryGetProperty("id", out var id) ||
                id.GetString() is not { } ruleId)
            {
                continue;
            }
            if (targets.Count == 0 || !Current(rule))
            {
                await RunSbxAsync(
                    ["policy", "rm", "network", "--force",
                        "--sandbox", name, "--id", ruleId],
                    cancellationToken);
            }
        }
        if (targets.Count == 0 || scoped.Any(Current)) return;
        await RunSbxAsync(
            ["policy", "allow", "network", "--sandbox", name,
                "--protocol", "tcp,udp", string.Join(',', targets)],
            cancellationToken);
    }

    private async Task<IReadOnlyList<string>> VpnTargetsAsync(
        IReadOnlyList<string> endpoints,
        CancellationToken cancellationToken)
    {
        var hosts = new List<string>(endpoints);
        var gateway = ModelGatewayHost();
        if (gateway is not null) hosts.Add(gateway);
        var targets = new HashSet<string>(StringComparer.Ordinal);
        foreach (var host in hosts)
        {
            targets.Add(host);
            foreach (var address in await Vpn.HostAddressesAsync(
                host, cancellationToken))
            {
                targets.Add(address);
            }
        }
        return targets.Select(Vpn.Pin).ToList();
    }

    private async Task SyncVpnAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        var name = SandboxName(workspaceId);
        var dir = $"{StateDir}/vpn";
        var pidFile = $"{dir}/openvpn.pid";
        var logFile = $"{dir}/openvpn.log";
        var configFile = $"{dir}/config.ovpn";
        var authFile = $"{dir}/auth";
        if (vpn?.Enabled != true || vpn.Config.Trim().Length == 0)
        {
            _vpnHashes.TryRemove(workspaceId, out _);
            try
            {
                await ExecRawAsync(
                    name,
                    ["sh", "-c",
                        $"if [ -s {pidFile} ]; then kill $(cat {pidFile}) 2>/dev/null || true; rm -f {pidFile}; fi; umount /etc/resolv.conf 2>/dev/null || true; printf 'nameserver %s\\n' '{_config.BaseDns}' > /etc/resolv.conf 2>/dev/null || true; chmod 644 /etc/resolv.conf 2>/dev/null || true; grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh || true; mv /etc/hosts.wh /etc/hosts"],
                    null, "root", TimeSpan.FromSeconds(120), [], cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (Exception exception) when (
                exception is not OperationCanceledException)
            {
                // Best-effort teardown, as in TS: a failed cleanup exec must not
                // fail the (already policy-guarded) start.
            }
            return;
        }
        var endpoints = Vpn.Endpoints(vpn.Config);
        if (endpoints.Count == 0)
            throw new WorkspaceConflictException(
                "The VPN profile has no remote endpoint.");
        var pinnedLines = new List<string>();
        foreach (var endpoint in endpoints)
        {
            var addresses = await Vpn.HostAddressesAsync(endpoint, cancellationToken);
            if (addresses.Count == 0)
                throw new WorkspaceConflictException(
                    "The VPN endpoint could not be resolved.");
            pinnedLines.AddRange(addresses.Select(address =>
                $"{address} {endpoint} # webharness-vpn"));
        }
        var gateway = ModelGatewayHost();
        var gatewayAddresses = new List<string>();
        if (gateway is not null)
        {
            gatewayAddresses = (await Vpn.HostAddressesAsync(
                gateway, cancellationToken)).ToList();
            pinnedLines.AddRange(gatewayAddresses.Select(address =>
                $"{address} {gateway} # webharness-vpn"));
        }
        var pinned = string.Join('\n', pinnedLines.Distinct(StringComparer.Ordinal));
        var pinnedResult = await ExecRawAsync(
            name,
            ["sh", "-c",
                "grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh; cat >> /etc/hosts.wh; mv /etc/hosts.wh /etc/hosts"],
            pinned + "\n", "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (pinnedResult.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The VPN endpoint could not be pinned.");
        await PinModelGatewayRouteAsync(
            name, gatewayAddresses, cancellationToken);

        var hash = Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(
                vpn.Config + "\0" + vpn.Auth)));
        if (_vpnHashes.GetValueOrDefault(workspaceId) == hash &&
            await VpnConnectedAsync(name, pidFile, cancellationToken))
        {
            return;
        }

        async Task WriteAsync(string path, string body)
        {
            var result = await ExecRawAsync(
                name, ["sh", "-c", $"umask 077; mkdir -p {dir}; cat > {path}"],
                body, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
            if (result.ExitCode != 0)
                throw new WorkspaceConflictException(
                    "The workspace VPN files could not be written.");
        }

        var auth = vpn.Auth.Trim();
        await WriteAsync(
            configFile, Vpn.RuntimeConfig(vpn.Config, auth.Length > 0 ? authFile : null));
        if (auth.Length > 0) await WriteAsync(authFile, Vpn.AuthFile(auth));
        await ExecRawAsync(
            name,
            ["sh", "-c",
                $"if [ -s {pidFile} ]; then kill $(cat {pidFile}) 2>/dev/null || true; sleep 1; fi; rm -f {pidFile}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        var authArgs = auth.Length > 0 ? $" --auth-user-pass {authFile}" : "";
        var started = await ExecRawAsync(
            name,
            ["sh", "-c",
                $"mkdir -p /dev/net; [ -c /dev/net/tun ] || mknod /dev/net/tun c 10 200; chmod 666 /dev/net/tun; openvpn --cd {dir} --config {configFile}{authArgs} --daemon --writepid {pidFile} --log {logFile}"],
            null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
        if (started.ExitCode != 0)
            throw new WorkspaceConflictException(
                "The workspace VPN could not be started.");
        for (var attempt = 0; attempt < 40; attempt++)
        {
            if (await VpnConnectedAsync(name, pidFile, cancellationToken))
            {
                var dnsFile = $"{dir}/resolv.conf";
                var dns = await ExecRawAsync(
                    name,
                    ["sh", "-c",
                        $"printf 'nameserver {_config.VpnDns}\\n' > {dnsFile}; umount /etc/resolv.conf 2>/dev/null || true; mount --bind {dnsFile} /etc/resolv.conf 2>/dev/null || mount -o bind {dnsFile} /etc/resolv.conf"],
                    null, "root", TimeSpan.FromSeconds(120), [], cancellationToken);
                if (dns.ExitCode != 0)
                    throw new WorkspaceConflictException(
                        "The workspace VPN DNS configuration could not be applied.");
                _vpnHashes[workspaceId] = hash;
                return;
            }
            await Task.Delay(250, cancellationToken);
        }
        throw new WorkspaceConflictException(
            "The workspace VPN did not stay connected.");
    }

    private async Task PinModelGatewayRouteAsync(
        string name,
        IReadOnlyList<string> addresses,
        CancellationToken cancellationToken)
    {
        var targets = addresses.Where(address =>
            System.Net.IPAddress.TryParse(address, out var parsed) &&
            parsed.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            .ToList();
        if (targets.Count == 0) return;
        var routes = string.Join(' ', targets.Select(address =>
            $"ip route replace {address}/32 via \"$gw\" dev \"$dev\" 2>/dev/null || true;"));
        try
        {
            await ExecRawAsync(
                name,
                ["sh", "-c",
                    "gw=$(ip route show default 2>/dev/null | awk 'NR==1 { print $3 }'); dev=$(ip route show default 2>/dev/null | awk 'NR==1 { print $5 }'); if [ -n \"$gw\" ] && [ -n \"$dev\" ]; then " +
                    routes + " fi"],
                null, "root", TimeSpan.FromSeconds(120), [], cancellationToken)
                .ConfigureAwait(false);
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            // Route pinning is best-effort (TS swallowed it the same way); the
            // host-side egress policy still guards the workspace.
        }
    }
}
