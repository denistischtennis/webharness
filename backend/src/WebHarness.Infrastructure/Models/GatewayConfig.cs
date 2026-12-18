using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace WebHarness.Infrastructure.Models;

public sealed record GatewayConfig(IReadOnlyList<ProviderDefinition> Providers);

public sealed record ProviderDefinition(
    string Id,
    string Name,
    string BaseUrl,
    string Auth,
    string ApiFormat,
    IReadOnlyList<ModelDefinition> Models);

public sealed record ModelDefinition(
    string Id,
    string Name,
    string Upstream,
    bool Reasoning,
    IReadOnlyList<string> Efforts,
    bool ImageInput,
    long? ContextWindow,
    long? MaxOutputTokens,
    decimal InputUsdPerMillion,
    decimal OutputUsdPerMillion);

public sealed record ResolvedAccountModel(
    ProviderDefinition Provider,
    ModelDefinition Model,
    // True when the provider is account-owned (custom), false for the
    // operator gateway catalog. The gateway applies SSRF restrictions to
    // account-owned base URLs only; operator-configured local providers
    // remain an explicit operator choice.
    bool Custom = false);

public static partial class GatewayConfigLoader
{
    /// <summary>Matches the browser contract's modelTokenLimit upper bound.</summary>
    public const long MaxModelTokens = 100_000_000;

    public static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    };

    [GeneratedRegex("^[a-z][a-z0-9-]{0,99}$")]
    private static partial Regex ProviderIdPattern();

    [GeneratedRegex("^[a-z][a-z0-9_-]{0,31}$")]
    private static partial Regex EffortPattern();

    public static async Task<GatewayConfig> LoadAsync(
        string path,
        CancellationToken cancellationToken)
    {
        if (path.Length == 0)
            throw new InvalidOperationException("WH_MODELS_FILE is required.");

        await using var stream = File.OpenRead(path);
        ConfigFile? raw;
        try
        {
            raw = await JsonSerializer.DeserializeAsync<ConfigFile>(
                stream, JsonOptions, cancellationToken);
        }
        catch (JsonException exception)
        {
            throw new InvalidOperationException(
                $"WH_MODELS_FILE is invalid: {exception.Message}", exception);
        }

        return raw is null
            ? throw new InvalidOperationException("WH_MODELS_FILE is empty.")
            : Validate(raw);
    }

    private static GatewayConfig Validate(ConfigFile raw)
    {
        if (raw.Providers is null || raw.Providers.Count == 0)
            throw new InvalidOperationException(
                "WH_MODELS_FILE must contain at least one provider.");

        var providerIds = new HashSet<string>(StringComparer.Ordinal);
        var modelIds = new HashSet<string>(StringComparer.Ordinal);
        var providers = new List<ProviderDefinition>(raw.Providers.Count);
        foreach (var provider in raw.Providers)
        {
            if (provider.Id is null || !ProviderIdPattern().IsMatch(provider.Id))
                throw new InvalidOperationException(
                    "WH_MODELS_FILE contains an invalid provider ID.");
            if (!providerIds.Add(provider.Id))
                throw new InvalidOperationException(
                    "WH_MODELS_FILE contains duplicate provider IDs.");
            if (string.IsNullOrWhiteSpace(provider.Name) || provider.Name.Length > 200)
                throw new InvalidOperationException(
                    $"Provider {provider.Id} must have a name of at most 200 characters.");
            if (!Uri.TryCreate(provider.BaseUrl, UriKind.Absolute, out var baseUri) ||
                (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps))
            {
                throw new InvalidOperationException(
                    $"Provider {provider.Id} must have an HTTP base URL.");
            }

            var auth = provider.Auth;
            if (auth is not ("api_key" or "oauth" or "none"))
                throw new InvalidOperationException(
                    $"Provider {provider.Id} has an unsupported auth mode.");
            var apiFormat = provider.ApiFormat ?? "openai";
            if (apiFormat is not ("openai" or "anthropic"))
                throw new InvalidOperationException(
                    $"Provider {provider.Id} has an unsupported API format.");
            if (provider.Models is null || provider.Models.Count == 0)
                throw new InvalidOperationException(
                    $"Provider {provider.Id} must define at least one model.");

            var models = new List<ModelDefinition>(provider.Models.Count);
            foreach (var model in provider.Models)
            {
                if (string.IsNullOrWhiteSpace(model.Id) || model.Id.Length > 200 ||
                    string.IsNullOrWhiteSpace(model.Name) || model.Name.Length > 200 ||
                    string.IsNullOrWhiteSpace(model.Upstream) || model.Upstream.Length > 200)
                {
                    throw new InvalidOperationException(
                        $"Provider {provider.Id} has an invalid model.");
                }
                if (!modelIds.Add($"{provider.Id}/{model.Id}"))
                    throw new InvalidOperationException(
                        "WH_MODELS_FILE contains duplicate model IDs.");
                var efforts = model.Efforts ?? [];
                if (efforts.Count > 16 ||
                    efforts.Any(effort => !EffortPattern().IsMatch(effort)) ||
                    efforts.Distinct(StringComparer.Ordinal).Count() != efforts.Count)
                {
                    throw new InvalidOperationException(
                        $"Model {provider.Id}/{model.Id} has invalid reasoning efforts.");
                }
                if (model.InputUsdPerMillion < 0 || model.OutputUsdPerMillion < 0)
                    throw new InvalidOperationException(
                        $"Model {provider.Id}/{model.Id} has a negative price.");
                if ((model.ContextWindow is { } inputWindow &&
                        inputWindow is < 1 or > MaxModelTokens) ||
                    (model.MaxOutputTokens is { } outputTokens &&
                        outputTokens is < 1 or > MaxModelTokens))
                {
                    throw new InvalidOperationException(
                        $"Model {provider.Id}/{model.Id} has an invalid token window.");
                }
                models.Add(new ModelDefinition(
                    model.Id,
                    model.Name,
                    model.Upstream,
                    model.Reasoning,
                    efforts,
                    model.ImageInput,
                    model.ContextWindow,
                    model.MaxOutputTokens,
                    model.InputUsdPerMillion,
                    model.OutputUsdPerMillion));
            }
            providers.Add(new ProviderDefinition(
                provider.Id,
                provider.Name,
                provider.BaseUrl,
                auth,
                apiFormat,
                models));
        }
        return new GatewayConfig(providers);
    }

    public static Uri ProviderUrl(string baseUrl, string path)
    {
        var uri = new Uri(baseUrl);
        var basePath = uri.AbsolutePath.TrimEnd('/');
        var prefix = basePath.EndsWith("/v1", StringComparison.Ordinal)
            ? basePath
            : $"{basePath}/v1";
        return new UriBuilder(uri) { Path = $"{prefix}/{path}" }.Uri;
    }

    private sealed record ConfigFile(IReadOnlyList<ProviderFile>? Providers);

    private sealed record ProviderFile(
        string Id,
        string Name,
        string BaseUrl,
        string? ApiFormat,
        [property: JsonRequired] string? Auth,
        IReadOnlyList<ModelFile>? Models);

    private sealed record ModelFile(
        string Id,
        string Name,
        string Upstream,
        bool Reasoning,
        IReadOnlyList<string>? Efforts,
        bool ImageInput,
        long? ContextWindow,
        long? MaxOutputTokens,
        [property: JsonRequired] decimal InputUsdPerMillion,
        [property: JsonRequired] decimal OutputUsdPerMillion);
}
