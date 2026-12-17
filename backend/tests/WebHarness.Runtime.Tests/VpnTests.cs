namespace WebHarness.Runtime.Tests;

public sealed class VpnTests
{
    [Fact]
    public void RuntimeConfigStripsUpDownHooksAndInjectsTheAuthFile()
    {
        var config = string.Join('\n',
            "client",
            "remote vpn.example 1194 udp",
            "up /etc/openvpn/up.sh",
            "down /etc/openvpn/down.sh",
            "auth-user-pass");

        var result = Vpn.RuntimeConfig(config, "/home/node/.workspace-harness/vpn/auth");

        Assert.Equal(
            [
                "client",
                "remote vpn.example 1194 udp",
                "auth-user-pass /home/node/.workspace-harness/vpn/auth",
            ],
            result.Split('\n'));
    }

    [Fact]
    public void RuntimeConfigFallsBackToTcpOnTheExistingPort()
    {
        var config = string.Join('\n',
            "proto udp",
            "remote-random",
            "remote a.example 443",
            "remote b.example 1194");

        Assert.Equal(
            [
                "proto tcp",
                "remote b.example 443",
                "remote a.example 443",
                "remote b.example 1194",
            ],
            Vpn.RuntimeConfig(config).Split('\n'));
    }

    [Fact]
    public void RuntimeConfigLeavesNonUdpConfigsUntouched()
    {
        var config = string.Join('\n', "proto tcp", "remote a.example 443");

        Assert.Equal(config, Vpn.RuntimeConfig(config));
    }

    [Fact]
    public void RuntimeConfigCanSkipTheTcpFallback()
    {
        var config = string.Join('\n', "proto udp", "remote a.example 1194");

        Assert.Equal(config, Vpn.RuntimeConfig(config, tcpFallback: false));
    }

    [Theory]
    [InlineData("user:secret", "user\nsecret\n")]
    [InlineData("user\nsecret", "user\nsecret\n")]
    [InlineData("user\nsecret\n", "user\nsecret\n")]
    [InlineData("user\r\nsecret", "user\nsecret\n")]
    [InlineData("token-only", "token-only\n")]
    public void AuthFileAlwaysEndsAsTwoLines(string auth, string expected) =>
        Assert.Equal(expected, Vpn.AuthFile(auth));

    [Fact]
    public void EndpointsListsUniqueHosts() =>
        Assert.Equal(
            ["a.example", "b.example"],
            Vpn.Endpoints(string.Join('\n',
                "remote a.example 1194",
                "remote a.example 443",
                "remote b.example 1194")));

    [Theory]
    [InlineData("192.0.2.10", "192.0.2.10")]
    [InlineData("2001:db8::1", "2001:db8::1/128")]
    public void PinQualifiesOnlyIpv6(string address, string expected) =>
        Assert.Equal(expected, Vpn.Pin(address));

    [Fact]
    public void ShellQuoteEscapesEmbeddedQuotes() =>
        Assert.Equal("""'it'\''s'""", Vpn.ShellQuote("it's"));
}
