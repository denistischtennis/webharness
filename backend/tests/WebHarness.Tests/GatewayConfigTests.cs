using WebHarness.Infrastructure.Models;

namespace WebHarness.Tests;

public sealed class GatewayConfigTests : IDisposable
{
    private readonly string _directory =
        Directory.CreateTempSubdirectory("wh-gateway-config-").FullName;

    [Fact]
    public async Task LoadsProviderDefaultsAndModelIds()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    {
                      "id": "model",
                      "name": "Model",
                      "upstream": "upstream-model",
                      "inputUsdPerMillion": 1.5,
                      "outputUsdPerMillion": 2.5
                    }
                  ]
                }
              ]
            }
            """);

        var config = await GatewayConfigLoader.LoadAsync(path, CancellationToken.None);
        var provider = Assert.Single(config.Providers);
        Assert.Equal("api_key", provider.Auth);
        Assert.Equal("openai", provider.ApiFormat);
        var model = Assert.Single(provider.Models);
        Assert.Equal("model", model.Id);
        Assert.Equal("upstream-model", model.Upstream);
        Assert.Equal(1.5m, model.InputUsdPerMillion);
    }

    [Fact]
    public async Task RejectsDuplicateProviders()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "One",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    { "id": "a", "name": "A", "upstream": "a", "inputUsdPerMillion": 0, "outputUsdPerMillion": 0 }
                  ]
                },
                {
                  "id": "fixture",
                  "name": "Two",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    { "id": "b", "name": "B", "upstream": "b", "inputUsdPerMillion": 0, "outputUsdPerMillion": 0 }
                  ]
                }
              ]
            }
            """);

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => GatewayConfigLoader.LoadAsync(path, CancellationToken.None));
    }

    [Fact]
    public async Task RejectsNegativePrices()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    { "id": "model", "name": "Model", "upstream": "model", "inputUsdPerMillion": -1, "outputUsdPerMillion": 0 }
                  ]
                }
              ]
            }
            """);

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => GatewayConfigLoader.LoadAsync(path, CancellationToken.None));
    }

    [Fact]
    public async Task RejectsModelWithoutPrices()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    { "id": "model", "name": "Model", "upstream": "model" }
                  ]
                }
              ]
            }
            """);

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => GatewayConfigLoader.LoadAsync(path, CancellationToken.None));
    }

    [Fact]
    public async Task RejectsTokenWindowAboveContractMaximum()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    {
                      "id": "model", "name": "Model", "upstream": "model",
                      "contextWindow": 100000001,
                      "inputUsdPerMillion": 0, "outputUsdPerMillion": 0
                    }
                  ]
                }
              ]
            }
            """);

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => GatewayConfigLoader.LoadAsync(path, CancellationToken.None));
    }

    [Fact]
    public async Task KeepsModelIdsCaseSensitive()
    {
        var path = WriteConfig("""
            {
              "providers": [
                {
                  "id": "case-fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    { "id": "Model", "name": "One", "upstream": "one", "inputUsdPerMillion": 0, "outputUsdPerMillion": 0 },
                    { "id": "model", "name": "Two", "upstream": "two", "inputUsdPerMillion": 0, "outputUsdPerMillion": 0 }
                  ]
                }
              ]
            }
            """);

        var config = await GatewayConfigLoader.LoadAsync(path, CancellationToken.None);
        Assert.Equal(2, config.Providers[0].Models.Count);
    }

    [Theory]
    [InlineData("http://provider.example", "chat/completions", "http://provider.example/v1/chat/completions")]
    [InlineData("http://provider.example/v1", "chat/completions", "http://provider.example/v1/chat/completions")]
    [InlineData("http://provider.example/api/v1/", "messages", "http://provider.example/api/v1/messages")]
    public void BuildsProviderUrls(string baseUrl, string path, string expected)
    {
        Assert.Equal(expected, GatewayConfigLoader.ProviderUrl(baseUrl, path).ToString());
    }

    private string WriteConfig(string json)
    {
        var path = Path.Combine(_directory, $"{Guid.NewGuid():D}.json");
        File.WriteAllText(path, json);
        return path;
    }

    public void Dispose() => Directory.Delete(_directory, recursive: true);
}
