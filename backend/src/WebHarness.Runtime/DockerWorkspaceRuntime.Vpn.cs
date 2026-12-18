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
    private string? VpnResolver(string? config)
    {
        if (_config.VpnDns is not null) return _config.VpnDns;
        var match = VpnDnsPattern().Match(config ?? "");
        var address = match.Success ? match.Groups[1].Value : null;
        return address is not null && IPAddress.TryParse(address, out var parsed) &&
               parsed.AddressFamily == AddressFamily.InterNetwork
            ? address
            : null;
    }

    private async Task<ContainerInspect?> ReusableSidecarAsync(
        Guid workspaceId,
        ContainerInspect existing,
        string imageId,
        bool tunneled,
        IReadOnlyList<string> ports,
        string? vpnDns,
        CancellationToken cancellationToken)
    {
        var expected = await SidecarHashAsync(
            workspaceId, imageId, tunneled, ports, vpnDns, cancellationToken);
        if (LabelOf(existing.Config?.Labels, "wh.vpnhash") != expected ||
            existing.State?.Status == "removing")
        {
            return null;
        }
        if (existing.State?.Status != "running")
            await StartContainerAsync(SidecarName(workspaceId), cancellationToken);
        return existing;
    }

    private async Task<string> SidecarHashAsync(
        Guid workspaceId,
        string imageId,
        bool tunneled,
        IReadOnlyList<string> ports,
        string? vpnDns,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        var pins = await GatewayAddressesAsync(true, cancellationToken);
        var material = string.Join('\n', new[]
        {
            imageId,
            tunneled ? "on" : "off",
            vpn?.Config ?? "",
            vpn?.Auth ?? "",
            _config.VpnLanSubnets,
            _config.ModelGatewayUrl ?? "",
            vpnDns ?? "",
            string.Join(',', pins),
        }.Concat(ports));
        return Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(material)))[..16];
    }

    private async Task<IReadOnlyList<string>> GatewayAddressesAsync(
        bool requireIpv4,
        CancellationToken cancellationToken)
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return [];
        var host = new Uri(_config.ModelGatewayUrl).Host.Trim('[', ']');
        if (IPAddress.TryParse(host, out var address))
        {
            if (address.AddressFamily == AddressFamily.InterNetwork) return [host];
            if (requireIpv4)
            {
                throw new WorkspaceConflictException(
                    "VPN workspaces require an IPv4 model gateway address.");
            }
            return [];
        }
        string[] addresses;
        try
        {
            addresses = (await Dns.GetHostAddressesAsync(host, cancellationToken))
                .Where(entry => entry.AddressFamily == AddressFamily.InterNetwork)
                .Select(entry => entry.ToString())
                .Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal)
                .ToArray();
        }
        catch (SocketException)
        {
            addresses = [];
        }
        if (requireIpv4 && addresses.Length == 0)
        {
            throw new WorkspaceConflictException(
                "VPN workspaces require an IPv4 model gateway address.");
        }
        return addresses;
    }

    private async Task<ContainerInspect> CreateSidecarAsync(
        Guid workspaceId,
        string imageId,
        string harness,
        Guid accountId,
        string network,
        IReadOnlyList<string> ports,
        bool tunneled,
        string? vpnDns,
        ContainerInspect? existing,
        CancellationToken cancellationToken)
    {
        var vpn = _registry.VpnOf(workspaceId);
        if (tunneled && vpn is null)
            throw new WorkspaceConflictException("Workspace VPN is not registered.");
        var name = SidecarName(workspaceId);
        if (existing is not null)
        {
            if (existing.State?.Status == "running")
                await StopContainerAsync(name, cancellationToken);
            await RemoveContainerAsync(name, cancellationToken);
        }
        var pins = await GatewayAddressesAsync(true, cancellationToken);
        var labels = new List<string>(ObjectLabels(workspaceId))
        {
            $"wh.image={imageId}",
            $"wh.harness={harness}",
            $"wh.account={accountId:D}",
            "wh.role=vpn",
            $"wh.vpnhash={await SidecarHashAsync(
                workspaceId, imageId, tunneled, ports, vpnDns, cancellationToken)}",
        };
        await CreateContainerAsync(
            new CreateContainerArgs(
                name,
                workspaceId,
                imageId,
                labels,
                network,
                [],
                ports,
                new Dictionary<string, string>
                {
                    ["WH_VPN_PIN"] = string.Join(',', pins),
                    ["WH_VPN_DNS"] = vpnDns ?? "",
                    ["WH_VPN_MODE"] = tunneled ? "on" : "off",
                    ["WH_VPN_LAN_SUBNETS"] = _config.VpnLanSubnets,
                },
                64,
                ["NET_ADMIN"],
                ["/dev/net/tun"],
                "0:0",
                RuntimePaths.AppDir + "/src/runner/vpn-ctl.sh",
                null,
                ["no-new-privileges=true"],
                null,
                null,
                _config.PidsLimit),
            cancellationToken);
        try
        {
            if (tunneled)
            {
                var auth = vpn?.Auth.Trim() ?? "";
                await CopyIntoAsync(
                    name,
                    "/etc/wh-vpn/config.ovpn",
                    VpnConfig(
                        vpn?.Config ?? "",
                        auth.Length > 0 ? "/etc/wh-vpn/auth.txt" : null,
                        tcpFallback: false),
                    cancellationToken);
                await CopyIntoAsync(
                    name,
                    "/etc/wh-vpn/auth.txt",
                    VpnAuthFile(auth),
                    cancellationToken);
            }
            await StartContainerAsync(name, cancellationToken);
        }
        catch
        {
            // A half-created sidecar carries the matching vpnhash label and would
            // be reused without its config; remove it so the next start recreates.
            try
            {
                await RemoveContainerAsync(name, CancellationToken.None);
            }
            catch
            {
                // Best effort: the original failure is the one to surface.
            }
            throw;
        }
        var created = await SidecarAsync(workspaceId, true, cancellationToken);
        return created ?? throw new DockerCommandException();
    }

    private async Task RemoveStaleSidecarAsync(
        Guid workspaceId,
        ContainerInspect? existing,
        CancellationToken cancellationToken)
    {
        var sidecar = existing ?? await SidecarAsync(
            workspaceId, true, cancellationToken);
        if (sidecar is null) return;
        if (sidecar.State?.Status == "running")
            await StopContainerAsync(SidecarName(workspaceId), cancellationToken);
        await RemoveContainerAsync(SidecarName(workspaceId), cancellationToken);
        _sidecarCache.TryRemove(workspaceId, out _);
    }

    private async Task EnsureVolumeAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var name = VolumeName(workspaceId);
        var existing = await LookupVolumeAsync(name, cancellationToken);
        if (existing is null)
        {
            await RunDockerAsync(
                ["volume", "create",
                    .. ObjectLabels(workspaceId).SelectMany(
                        label => new[] { "--label", label }),
                    name],
                null, cancellationToken);
            return;
        }
        AssertOwned("volume", workspaceId, existing.Labels);
    }

    private async Task<string> EnsureNetworkAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var name = NetworkName(workspaceId);
        var existing = await LookupNetworkAsync(name, cancellationToken);
        if (existing is null)
        {
            await RunDockerAsync(
                ["network", "create", "--driver", "bridge", "--ipv6=false",
                    .. ObjectLabels(workspaceId).SelectMany(
                        label => new[] { "--label", label }),
                    name],
                null, cancellationToken);
            return name;
        }
        AssertOwned("network", workspaceId, existing.Labels);
        if (existing.Driver != "bridge")
            throw new WorkspaceConflictException(
                $"The network {name} is not a bridge network.");
        return name;
    }

    private List<string> Volumes(Guid workspaceId, Guid accountId)
    {
        var volumes = new List<string>
        {
            $"{VolumeName(workspaceId)}:{RuntimePaths.Home}",
        };
        var root = _config.ToolArchivesRoot;
        if (root is not null)
        {
            var source = Path.Combine(root, accountId.ToString("D"));
            if (Directory.Exists(source))
                volumes.Add($"{source}:{RuntimePaths.ToolArchives}:ro");
        }
        return volumes;
    }

    private string EnvHash(Guid workspaceId, string harness)
    {
        var material = string.Join('\n',
            new[] { harness }.Concat(GatewayValues(workspaceId)));
        return Convert.ToHexStringLower(
            SHA256.HashData(Encoding.UTF8.GetBytes(material)))[..16];
    }

    private Dictionary<string, string> ContainerEnv(Guid workspaceId, string harness)
    {
        var env = new Dictionary<string, string>
        {
            ["WH_HARNESS"] = harness,
            ["WH_ISOLATION"] = "container",
        };
        // Mirror GatewayValues: without a configured gateway URL *and* secret, set
        // neither entry — a key HMACed with "" would be publicly computable.
        if (_config.ModelGatewayUrl is { Length: > 0 } url &&
            _config.ModelGatewaySecret is { Length: > 0 })
        {
            env["WH_MODEL_GATEWAY_URL"] = url;
            env["WH_MODEL_GATEWAY_KEY"] = WorkspaceGatewayKey(workspaceId);
        }
        return env;
    }

    private IReadOnlyList<string> GatewayValues(Guid workspaceId)
    {
        if (_config.ModelGatewayUrl is null || _config.ModelGatewaySecret is null)
            return [];
        return
        [
            $"WH_MODEL_GATEWAY_URL={_config.ModelGatewayUrl}",
            $"WH_MODEL_GATEWAY_KEY={WorkspaceGatewayKey(workspaceId)}",
        ];
    }

    private string WorkspaceGatewayKey(Guid workspaceId)
    {
        using var hmac = new HMACSHA256(
            Encoding.UTF8.GetBytes(_config.ModelGatewaySecret ?? ""));
        var digest = hmac.ComputeHash(
            Encoding.UTF8.GetBytes(workspaceId.ToString("D")));
        return $"wh_{workspaceId:D}_{Base64Url(digest)}";
    }
}
