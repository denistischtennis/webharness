using Microsoft.Extensions.Configuration;
using WebHarness.Infrastructure;

namespace WebHarness.Tests;

public sealed class ConfigurationTests
{
    private static IConfiguration Configuration(params (string Key, string Value)[] values) =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(
                values.ToDictionary(pair => pair.Key, pair => (string?)pair.Value))
            .Build();

    [Fact]
    public void AllInvalidValuesAreReportedInOneError()
    {
        var exception = Assert.Throws<InvalidOperationException>(() => WebHarnessOptions.FromConfiguration(
            Configuration(
                ("WH_API_HOST", "not-an-ip"),
                ("WH_API_PORT", "70000"),
                ("WH_MODEL_GATEWAY_PORT", "nope"),
                ("WH_IDLE_STOP_MINUTES", "-1"),
                ("WH_DEV_TRUSTED_ORIGIN", "http://example.com:5173/path"))));

        Assert.StartsWith("Invalid webharness configuration:", exception.Message);
        Assert.Contains("WH_API_HOST", exception.Message);
        Assert.Contains("WH_API_PORT", exception.Message);
        Assert.Contains("WH_MODEL_GATEWAY_PORT", exception.Message);
        Assert.Contains("WH_IDLE_STOP_MINUTES", exception.Message);
        Assert.Contains("WH_DEV_TRUSTED_ORIGIN", exception.Message);
    }

    [Fact]
    public void ValidValuesParseAsBefore()
    {
        var options = WebHarnessOptions.FromConfiguration(
            Configuration(
                ("WH_API_HOST", "127.0.0.1"),
                ("WH_API_PORT", "4311"),
                ("WH_MODEL_GATEWAY_PORT", "4321"),
                ("WH_IDLE_STOP_MINUTES", "45"),
                ("WH_DEV_TRUSTED_ORIGIN", "127.0.0.1:5173")));

        Assert.Equal("127.0.0.1", options.ApiHost);
        Assert.Equal(4311, options.ApiPort);
        Assert.Equal(4321, options.ModelGatewayPort);
        Assert.Equal(45, options.IdleStopMinutes);
        Assert.Equal("127.0.0.1:5173", options.DevelopmentOrigin);
    }

    [Fact]
    public void DefaultsApplyWhenValuesAreAbsent()
    {
        var options = WebHarnessOptions.FromConfiguration(Configuration());

        Assert.Equal("127.0.0.1", options.ApiHost);
        Assert.Equal(4310, options.ApiPort);
        Assert.Equal(4320, options.ModelGatewayPort);
        Assert.Equal(30, options.IdleStopMinutes);
        Assert.Null(options.DevelopmentOrigin);
    }
}
