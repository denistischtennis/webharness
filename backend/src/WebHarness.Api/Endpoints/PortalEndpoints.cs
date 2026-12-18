using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Runtime;
using WebHarness.Infrastructure.Settings;

namespace WebHarness.Api.Endpoints;

internal static partial class PortalEndpoints
{
    private static readonly HashSet<string> KnownHarnesses =
        new(StringComparer.Ordinal) { Domain.HarnessIds.Omp, Domain.HarnessIds.Grok };

    [GeneratedRegex("^[a-z0-9][a-z0-9._-]*$")]
    private static partial Regex UsernamePattern();

    public static void MapPortalEndpoints(this WebApplication app)
    {
        app.MapGet("/api/portal", (Delegate)GetPortalAsync).Produces<PortalStateDto>();
        app.MapGet("/api/account/settings", GetAccountSettingsAsync);
        app.MapPost("/api/account/settings", (Delegate)SaveAccountSettingsAsync).Accepts<AccountSettingRequest>("application/json").Produces(204);
        app.MapGet("/api/manifest.webmanifest", SendManifestAsync);
        app.MapPost("/api/login", (Delegate)(Func<HttpContext, Task>)LoginAsync).Accepts<LoginRequest>("application/json").Produces(204);
        app.MapPost("/api/invitations/redeem", (Delegate)RedeemAsync).Accepts<RedeemRequest>("application/json").Produces(204);
        app.MapPost("/api/logout", (Delegate)LogoutAsync).Accepts<EmptyRequest>("application/json").Produces(204);
    }

    private static async Task GetPortalAsync(HttpContext context)
    {
        var query = context.Request.Query;
        if (query.Count > 1 ||
            (query.TryGetValue("schema", out var schema) && schema.ToString() != "2"))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid portal schema version.");
            return;
        }

        // The ?schema=2 compat shim is retired: every request gets the full
        // modern payload (the parameter is still accepted and ignored for
        // shells cached by older service workers). Shell/API skew is now
        // detected via the version stamp in the payload instead.
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await accounts.ActorAsync(
            ApiSupport.SessionToken(context), context.RequestAborted);

        PublicAccountDto? account = null;
        IReadOnlyList<PublicWorkspaceDto> workspaces = [];
        if (actor is not null)
        {
            await models.EnsureAccountAsync(actor.Id, context.RequestAborted);
            var profile = await models.ProfileAsync(actor.Id, context.RequestAborted);
            account = new PublicAccountDto(
                actor.Id, actor.Username, actor.Role,
                profile.BudgetUsd, profile.SpendUsd, profile.CredentialsActive);
            workspaces = await workspaceSvc.WorkspacesAsync(actor, context.RequestAborted);
            foreach (var workspace in workspaces)
            {
                // Register under the workspace owner, not the actor: an admin
                // listing another owner's workspaces must not bind them to the
                // admin's model account (the upsert never repairs account_id).
                var ownerId = await workspaceSvc.WorkspaceOwnerIdAsync(
                    workspace.Id, context.RequestAborted) ?? actor.Id;
                await models.RegisterWorkspaceAsync(
                    ownerId, workspace.Id, workspace.Harness, context.RequestAborted);
                await operations.RegisterAsync(
                    actor, workspace.Id, requireReady: true, context.RequestAborted);
            }
        }

        var (providers, modelsCatalog) = (
            (IReadOnlyList<ProviderDto>)[],
            (IReadOnlyList<ModelDto>)[]);
        if (actor is not null)
        {
            (providers, modelsCatalog) = await models.CatalogsAsync(
                actor.Id, context.RequestAborted);
        }
        await ApiSupport.JsonAsync(context, new PortalStateDto(
            "accounts",
            account,
            workspaces,
            Harnesses.Catalog,
            modelsCatalog,
            providers,
            BuildInfo.Version,
            WebVersionReader.Read()));
    }

    private static async Task GetAccountSettingsAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;

        var global = new List<JsonObject>();
        var globalGroups = new HashSet<string>(StringComparer.Ordinal);
        var harnesses = new List<JsonObject>();
        foreach (var descriptor in Harnesses.Catalog)
        {
            var settings = await operations.ReadAccountSettingsAsync(
                actor.Id, descriptor.Id, context.RequestAborted);
            if (settings?["groups"] is not JsonArray groups) continue;
            foreach (var group in FilterGroups(groups, "global"))
            {
                var id = group["id"]?.GetValue<string>();
                if (id is null || !globalGroups.Add(id)) continue;
                global.Add(group);
            }
            var harnessGroups = FilterGroups(groups, "harness");
            if (harnessGroups.Count > 0)
            {
                harnesses.Add(new JsonObject
                {
                    ["id"] = descriptor.Id,
                    ["name"] = descriptor.Name,
                    ["groups"] = new JsonArray(harnessGroups
                        .Select(group => (JsonNode)group.DeepClone()).ToArray()),
                });
            }
        }

        await ApiSupport.JsonAsync(context, new JsonObject
        {
            ["global"] = new JsonArray(global.Select(group => (JsonNode)group.DeepClone()).ToArray()),
            ["harnesses"] = new JsonArray(harnesses
                .Select(group => (JsonNode)group.DeepClone()).ToArray()),
        });
    }

    private static async Task SaveAccountSettingsAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var settingsSvc = context.RequestServices.GetRequiredService<SettingsService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;

        var (ok, input) = await ApiSupport.ReadJsonAsync<AccountSettingRequest>(context);
        if (!ok || input is null ||
            !ValidSettingId(input.Id) ||
            !HarnessSettings.ValidateInputValue(input.Value) ||
            (input.Harness is not null && !KnownHarnesses.Contains(input.Harness)))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account setting.");
            return;
        }

        IReadOnlyList<string> targets = input.Harness is null
            ? Harnesses.Catalog.Select(harness => harness.Id).ToList()
            : [input.Harness];
        var originals = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        var updates = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        var workspaces = new Dictionary<string, IReadOnlyList<Guid>>(StringComparer.Ordinal);
        foreach (var harness in targets)
        {
            var current = await operations.ReadAccountSettingsAsync(
                actor.Id, harness, context.RequestAborted);
            if (current is null)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status409Conflict,
                    "Create a workspace before changing agent defaults.");
                return;
            }

            var setting = HarnessSettings.FindSetting(current, input.Id);
            if (setting is null)
            {
                if (input.Harness is not null)
                {
                    await ApiSupport.ErrorAsync(
                        context, StatusCodes.Status400BadRequest,
                        "Unsupported account setting.");
                    return;
                }
                continue;
            }

            var expectedScope = input.Harness is not null ? "harness" : "global";
            if (setting["scope"]?.GetValue<string>() != expectedScope)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status400BadRequest,
                    "Unsupported account setting.");
                return;
            }

            var updated = HarnessSettings.UpdateSetting(current, input.Id, input.Value);
            if (updated is null)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status400BadRequest,
                    "Invalid account setting value.");
                return;
            }

            var ids = await workspaceSvc.OwnedWorkspaceIdsAsync(
                actor, harness, context.RequestAborted);
            foreach (var id in ids)
            {
                if (await operations.WorkspaceBusyAsync(id, context.RequestAborted))
                {
                    await ApiSupport.ErrorAsync(
                        context, StatusCodes.Status409Conflict,
                        "Wait for active sessions before changing agent defaults.");
                    return;
                }
            }

            originals[harness] = current;
            updates[harness] = updated;
            workspaces[harness] = ids;
        }

        var applied = new List<(string Harness, Guid Workspace)>();
        foreach (var (harness, updated) in updates)
        {
            var setting = HarnessSettings.FindSetting(updated, input.Id);
            if (setting is null) continue;
            var value = JsonSerializer.SerializeToElement(setting["value"]);
            foreach (var workspace in workspaces[harness])
            {
                if (!await operations.WriteSettingAsync(
                        workspace, input.Id, value, context.RequestAborted))
                {
                    foreach (var previous in Enumerable.Reverse(applied))
                    {
                        var original = HarnessSettings.FindSetting(
                            originals[previous.Harness], input.Id);
                        if (original?["value"] is not { } originalValue) continue;
                        await operations.WriteSettingAsync(
                            previous.Workspace,
                            input.Id,
                            JsonSerializer.SerializeToElement(originalValue),
                            context.RequestAborted);
                    }
                    await ApiSupport.ErrorAsync(
                        context, StatusCodes.Status502BadGateway,
                        "Agent defaults could not be synchronized.");
                    return;
                }
                applied.Add((harness, workspace));
            }
        }

        foreach (var (harness, updated) in updates)
        {
            await settingsSvc.SaveHarnessSettingsForAccountAsync(
                actor.Id, harness, HarnessSettings.SerializeCached(updated),
                context.RequestAborted);
        }
        await accounts.AuditAsync(
            actor.Username, "account.settings.configure", input.Id, "success",
            context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static Task SendManifestAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        return SendManifestCoreAsync(context, accounts);
    }

    private static async Task SendManifestCoreAsync(
        HttpContext context,
        AccountService accounts)
    {
        if (await ApiSupport.AuthenticateAsync(context, accounts) is null) return;
        await ApiSupport.SendBytesAsync(
            context,
            System.Text.Encoding.UTF8.GetBytes(PwaManifest.Json),
            "application/manifest+json; charset=utf-8");
    }

    private static async Task LoginAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var limiter = context.RequestServices.GetRequiredService<LoginLimiter>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<LoginRequest>(context);
        if (!ok || input is null ||
            !ValidUsername(input.Username, out var username) ||
            input.Password is null || input.Password.Length > Limits.PasswordMax)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid sign-in details.");
            return;
        }
        await LoginAsync(
            context,
            limiter,
            username,
            () => accounts.SignInAsync(
                username, input.Password, context.RequestAborted));
    }

    private static async Task RedeemAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var limiter = context.RequestServices.GetRequiredService<LoginLimiter>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<RedeemRequest>(context);
        if (!ok || input is null ||
            input.Code is not { Length: 43 } ||
            !input.Code.All(character =>
                char.IsAsciiLetterOrDigit(character) || character is '_' or '-') ||
            input.Password is null ||
            input.Password.Length < Limits.NewPasswordMin ||
            input.Password.Length > Limits.PasswordMax)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid invitation or password.");
            return;
        }
        await LoginAsync(
            context,
            limiter,
            "invitation",
            () => accounts.RedeemAsync(
                input.Code, input.Password, context.RequestAborted));
    }

    private static async Task LoginAsync(
        HttpContext context,
        LoginLimiter limiter,
        string username,
        Func<Task<string?>> run)
    {
        var source = ApiSupport.RemoteIp(context) ?? "unknown";
        if (!limiter.TryBegin(source, username))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status429TooManyRequests,
                "Too many sign-in attempts. Try again shortly.");
            return;
        }
        try
        {
            string? token;
            try
            {
                token = await run();
            }
            catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
            {
                return;
            }
            if (token is null)
            {
                limiter.RecordFailure(source, username);
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status401Unauthorized,
                    "Invalid credentials or invitation.");
                return;
            }
            limiter.RecordSuccess(source, username);
            ApiSupport.SetSessionCookie(context, token, ApiSupport.SessionLifetime);
            await ApiSupport.NoContentAsync(context);
        }
        finally
        {
            limiter.End(source);
        }
    }

    private static async Task LogoutAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var live = context.RequestServices.GetRequiredService<LiveConnections>();
        if (!await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Expected an empty object.");
            return;
        }
        var actor = await accounts.ActorAsync(
            ApiSupport.SessionToken(context), context.RequestAborted);
        if (actor is not null)
        {
            await accounts.SignOutAsync(actor, context.RequestAborted);
            live.RevokeSession(actor.Session);
        }
        ApiSupport.SetSessionCookie(context, "", TimeSpan.Zero);
        await ApiSupport.NoContentAsync(context);
    }

    private static bool ValidUsername(string? value, out string normalized)
    {
        normalized = (value ?? "").Trim().ToLowerInvariant();
        return normalized.Length is >= 1 and <= Limits.UsernameMax &&
            UsernamePattern().IsMatch(normalized);
    }

    private static bool ValidSettingId(string? id) =>
        id is { Length: >= 1 and <= 100 };

    private static List<JsonObject> FilterGroups(JsonArray groups, string scope)
    {
        var result = new List<JsonObject>();
        foreach (var node in groups)
        {
            if (node is not JsonObject group ||
                group["settings"] is not JsonArray settings)
            {
                continue;
            }
            var filtered = new JsonArray();
            foreach (var setting in settings)
            {
                if (setting is not JsonObject candidate ||
                    candidate["scope"]?.GetValue<string>() != scope)
                {
                    continue;
                }
                filtered.Add(candidate.DeepClone());
            }
            if (filtered.Count == 0) continue;
            result.Add(new JsonObject
            {
                ["id"] = group["id"]?.DeepClone(),
                ["label"] = group["label"]?.DeepClone(),
                ["settings"] = filtered,
            });
        }
        return result;
    }
}

internal static class PwaManifest
{
    public const string Json = """
        {"id":"/","name":"webharness","short_name":"webharness","description":"Browser workspace for coding-agent sessions.","start_url":"/","scope":"/","display":"standalone","background_color":"#1b1916","theme_color":"#1b1916","lang":"en","categories":["developer tools","productivity"],"icons":[{"src":"/app-icon.svg","sizes":"any","type":"image/svg+xml","purpose":"any maskable"}]}
        """;
}
