using System.Net.Http.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;

namespace WebHarness.Api.Endpoints;

internal static partial class ModelEndpoints
{
    private const int ApiKeyMax = 4096;
    private const int ModelIdMax = 100;
    private const long TokenLimitMax = 100_000_000;
    // Redirects are never followed: the test request carries the account's
    // provider key, and a 3xx must not bounce it to a third party.
    private static readonly HttpClient TestClient = new(
        new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = TimeSpan.FromSeconds(10),
    };

    [GeneratedRegex("^[a-z][a-z0-9-]{0,99}$")]
    private static partial Regex ProviderIdPattern();

    [GeneratedRegex("^[A-Za-z0-9._:-]+$")]
    private static partial Regex CustomModelIdPattern();

    [GeneratedRegex("^[a-z][a-z0-9_-]{0,31}$")]
    private static partial Regex EffortPattern();

    public static void MapModelEndpoints(this WebApplication app)
    {
        app.MapPost("/api/account/providers", (Delegate)ConnectProviderAsync).Accepts<ProviderConnectRequest>("application/json").Produces(204);
        app.MapPost("/api/account/providers/{id}/disconnect", (Delegate)DisconnectProviderAsync).Accepts<EmptyRequest>("application/json").Produces(204);
        app.MapPost("/api/account/custom-providers", (Delegate)SaveCustomProviderAsync).Accepts<CustomProviderRequest>("application/json").Produces(201);
        app.MapPost("/api/account/custom-providers/test", (Delegate)TestCustomProviderAsync).Accepts<CustomProviderTestRequest>("application/json").Produces<ProviderTestResultDto>();
        app.MapPost(
            "/api/account/custom-providers/{id}/delete", (Delegate)DeleteCustomProviderAsync).Accepts<EmptyRequest>("application/json").Produces(204);
        app.MapPost("/api/account/usage", (Delegate)UsageAsync).Accepts<UsageReportRequest>("application/json").Produces<UsageReport>();
        app.MapPost("/api/account/usage/delete", (Delegate)DeleteUsageAsync).Accepts<UsageDeleteRequest>("application/json").Produces<UsageDeleteResultDto>();
    }

    private static async Task ConnectProviderAsync(HttpContext context)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var (ok, input) = await ApiSupport.ReadJsonAsync<ProviderConnectRequest>(context);
        if (!ok || input is null ||
            input.ProviderId is not { Length: >= 1 and <= 100 } ||
            input.ApiKey is not { Length: >= 1 and <= ApiKeyMax } ||
            input.ApiKey.Any(char.IsControl))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Add a valid provider API key.");
            return;
        }
        var catalogs = await models.CatalogsAsync(actor.Id, context.RequestAborted);
        var provider = catalogs.Providers.FirstOrDefault(
            candidate => candidate.Id == input.ProviderId);
        if (provider?.Auth != "api_key")
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Unknown or non-API-key provider.");
            return;
        }
        await models.ConnectProviderAsync(
            actor.Id, provider.Id, "api_key", input.ApiKey, context.RequestAborted);
        await accounts.AuditAsync(
            actor.Username, "account.provider.connect", provider.Id, "success",
            context.RequestAborted);
        await ApiSupport.JsonAsync(
            context,
            new { id = provider.Id, name = provider.Name, auth = "api_key", connected = true },
            StatusCodes.Status201Created);
    }

    private static async Task DisconnectProviderAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        if (id is not { Length: >= 1 and <= 100 } ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid provider request.");
            return;
        }
        if (!await models.DisconnectProviderAsync(
                actor.Id, id, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Provider connection not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.provider.disconnect", id, "success",
            context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task SaveCustomProviderAsync(HttpContext context)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var allowPrivate = context.RequestServices
            .GetRequiredService<WebHarnessOptions>().AllowPrivateProviderUrls;
        var (ok, input) = await ApiSupport.ReadJsonAsync<CustomProviderRequest>(context);
        var fields = "provider";
        if (!ok || input is null ||
            !TryNormalizeProvider(input, allowPrivate, out var provider, out fields))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                $"Invalid custom provider configuration: {fields}.");
            return;
        }
        if (!await ProviderUrlPolicy.IsSafeBaseUrlAsync(
                provider.BaseUrl, allowPrivate, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid custom provider configuration: baseUrl.");
            return;
        }
        try
        {
            await models.SaveCustomProviderAsync(
                actor.Id, provider, context.RequestAborted);
            await accounts.AuditAsync(
                actor.Username, "account.provider.custom.save", provider.Id,
                "success", context.RequestAborted);
            await ApiSupport.JsonAsync(
                context, new { }, StatusCodes.Status201Created);
        }
        catch (InvalidOperationException exception)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict, exception.Message);
        }
    }

    private static async Task TestCustomProviderAsync(HttpContext context)
    {
        var (_, _, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var allowPrivate = context.RequestServices
            .GetRequiredService<WebHarnessOptions>().AllowPrivateProviderUrls;
        var (ok, input) = await ApiSupport.ReadJsonAsync<CustomProviderTestRequest>(context);
        if (!ok || input is null ||
            !ValidBaseUrl(input.BaseUrl, allowPrivate) ||
            input.ApiFormat is not ("openai" or "anthropic") ||
            input.Auth is not ("api_key" or "none") ||
            input.ApiKey is { Length: > ApiKeyMax } ||
            (input.ApiKey?.Any(char.IsControl) ?? false))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid provider test configuration.");
            return;
        }
        if (!await ProviderUrlPolicy.IsSafeBaseUrlAsync(
                input.BaseUrl, allowPrivate, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid provider test configuration.");
            return;
        }
        try
        {
            var anthropic = input.ApiFormat == "anthropic";
            using var request = new HttpRequestMessage(
                anthropic ? HttpMethod.Post : HttpMethod.Get,
                ProviderUrl(input.BaseUrl, anthropic ? "messages" : "models"));
            if (input.Auth == "api_key" && !string.IsNullOrEmpty(input.ApiKey))
            {
                if (anthropic)
                    request.Headers.Add("x-api-key", input.ApiKey);
                else
                    request.Headers.Authorization =
                        new System.Net.Http.Headers.AuthenticationHeaderValue(
                            "Bearer", input.ApiKey);
            }
            if (anthropic)
            {
                request.Headers.Add("anthropic-version", "2023-06-01");
                request.Content = JsonContent.Create(
                    new
                    {
                        model = "connection-test",
                        max_tokens = 1,
                        messages = new[] { new { role = "user", content = "." } },
                    },
                    options: ApiSupport.JsonOptions);
            }
            using var response = await TestClient.SendAsync(
                request, context.RequestAborted);
            await ApiSupport.JsonAsync(context, new ProviderTestResultDto(
                response.IsSuccessStatusCode ||
                    (anthropic && (int)response.StatusCode == 404),
                (int?)response.StatusCode));
        }
        catch (Exception exception) when (
            exception is HttpRequestException or TaskCanceledException or UriFormatException)
        {
            await ApiSupport.JsonAsync(context, new ProviderTestResultDto(false, null));
        }
    }

    private static async Task DeleteCustomProviderAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        if (id is not { Length: >= 1 and <= 100 } ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid provider request.");
            return;
        }
        if (!await models.DeleteCustomProviderAsync(actor.Id, id, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Custom provider not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.provider.custom.delete", id, "success",
            context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task UsageAsync(HttpContext context)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var (ok, input) = await ApiSupport.ReadJsonAsync<UsageReportRequest>(context);
        if (!ok || input is null ||
            input.Model is { Length: > 200 } ||
            input.Limit is < 1 or > Limits.UsageReportMax)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid usage report filters.");
            return;
        }
        if (input.WorkspaceId is { } workspaceId &&
            !await workspaceSvc.CanAccessAsync(actor, workspaceId, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        await ApiSupport.JsonAsync(
            context, await models.UsageReportAsync(
                actor.Id, input, context.RequestAborted));
    }

    private static async Task DeleteUsageAsync(HttpContext context)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var (ok, input) = await ApiSupport.ReadJsonAsync<UsageDeleteRequest>(context);
        if (!ok || input is null || !ApiSupport.TryTimestamp(input.Before, out var before))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid retention date.");
            return;
        }
        var deleted = await models.DeleteUsageAsync(
            actor.Id, before, context.RequestAborted);
        await accounts.AuditAsync(
            actor.Username, "account.usage.delete",
            input.Before, "success", context.RequestAborted);
        await ApiSupport.JsonAsync(context, new UsageDeleteResultDto(deleted));
    }

    private static async Task<(AccountService Accounts, ModelAccountsService Models,
        Actor? Actor)> AuthenticateAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        return (accounts, models, actor);
    }


    private static bool TryNormalizeProvider(
        CustomProviderRequest input,
        bool allowPrivateProviderUrls,
        out CustomProviderRequest provider,
        out string fields)
    {
        var problems = new List<string>();
        var id = input.Id?.Trim() ?? "";
        if (id.Length == 0 || id.Length > 100 || !ProviderIdPattern().IsMatch(id))
            problems.Add("id");
        var name = input.Name?.Trim() ?? "";
        if (name.Length is < 1 or > 200) problems.Add("name");
        if (!ValidBaseUrl(input.BaseUrl, allowPrivateProviderUrls))
            problems.Add("baseUrl");
        if (input.ApiFormat is not ("openai" or "anthropic"))
            problems.Add("apiFormat");
        if (input.Auth is not ("api_key" or "none")) problems.Add("auth");
        if (input.ApiKey is { Length: > ApiKeyMax } ||
            (input.ApiKey?.Any(char.IsControl) ?? false)) problems.Add("apiKey");

        var models = new List<CustomModelDto>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (input.Models is not { Count: <= 100 })
        {
            problems.Add("models");
        }
        else
        {
            for (var index = 0; index < input.Models.Count; index++)
            {
                var model = input.Models[index];
                var prefix = $"models.{index}";
                var modelId = model.Id?.Trim() ?? "";
                if (modelId.Length is < 1 or > ModelIdMax ||
                    !CustomModelIdPattern().IsMatch(modelId))
                {
                    problems.Add($"{prefix}.id");
                }
                else if (!seen.Add(modelId))
                {
                    problems.Add($"{prefix}.id");
                }
                var modelName = model.Name?.Trim() ?? "";
                if (modelName.Length is < 1 or > 200) problems.Add($"{prefix}.name");
                var upstream = model.Upstream?.Trim() ?? "";
                if (upstream.Length is < 1 or > 200)
                    problems.Add($"{prefix}.upstream");
                var efforts = model.Efforts ?? [];
                if (efforts.Count > 16 ||
                    efforts.Any(effort => !EffortPattern().IsMatch(effort)) ||
                    efforts.Distinct(StringComparer.Ordinal).Count() != efforts.Count)
                {
                    problems.Add($"{prefix}.efforts");
                }
                if (model.ContextWindow is <= 0 or > TokenLimitMax)
                    problems.Add($"{prefix}.contextWindow");
                if (model.MaxOutputTokens is <= 0 or > TokenLimitMax)
                    problems.Add($"{prefix}.maxOutputTokens");
                if (model.InputUsdPerMillion < 0m)
                    problems.Add($"{prefix}.inputUsdPerMillion");
                if (model.OutputUsdPerMillion < 0m)
                    problems.Add($"{prefix}.outputUsdPerMillion");
                models.Add(new CustomModelDto(
                    modelId,
                    modelName,
                    upstream,
                    model.Reasoning,
                    efforts,
                    model.ImageInput,
                    model.ContextWindow,
                    model.MaxOutputTokens,
                    model.InputUsdPerMillion,
                    model.OutputUsdPerMillion));
            }
        }

        fields = problems.Count == 0
            ? "provider"
            : string.Join(", ", problems.Distinct(StringComparer.Ordinal));
        provider = new CustomProviderRequest(
            id, name, input.BaseUrl ?? "", input.ApiFormat ?? "", input.Auth ?? "",
            input.ApiKey, models);
        return problems.Count == 0;
    }

    private static bool ValidBaseUrl(string? value, bool allowPrivate) =>
        ProviderUrlPolicy.IsSafeBaseUrl(value, allowPrivate);

    private static Uri ProviderUrl(string baseUrl, string path)
    {
        var uri = new Uri(baseUrl);
        var builder = new UriBuilder(uri);
        var trailing = builder.Path.TrimEnd('/');
        builder.Path = trailing.EndsWith("/v1", StringComparison.Ordinal)
            ? $"{trailing}/{path}"
            : $"{trailing}/v1/{path}";
        return builder.Uri;
    }
}
