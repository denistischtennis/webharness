using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api.Endpoints;

internal static partial class AdminEndpoints
{
    [GeneratedRegex("^[a-z0-9][a-z0-9._-]*$")]
    private static partial Regex UsernamePattern();

    public static void MapAdminEndpoints(this WebApplication app)
    {
        app.MapGet("/api/admin/accounts", (Delegate)ListAccountsAsync).Produces<AdminAccountDto[]>();
        app.MapGet("/api/admin/audit", (Delegate)AuditAsync).Produces<AuditEntryDto[]>();
        app.MapPost("/api/admin/invites", (Delegate)InviteAsync).Accepts<InviteRequest>("application/json").Produces<InviteResultDto>(201);
        app.MapPost("/api/admin/accounts/{id}/budget", (Delegate)SetBudgetAsync).Accepts<AccountBudgetRequest>("application/json").Produces<AccountBudgetDto>();
        app.MapPost("/api/admin/accounts/{id}/workspace-limit", (Delegate)SetWorkspaceLimitAsync).Accepts<AccountWorkspaceLimitRequest>("application/json").Produces(204);
        app.MapPost("/api/admin/accounts/{id}/disable", (Delegate)DisableAsync).Accepts<EmptyRequest>("application/json").Produces(204);
        app.MapPost("/api/admin/accounts/{id}/enable", (Delegate)EnableAsync).Accepts<EmptyRequest>("application/json").Produces(204);
        app.MapPost("/api/admin/accounts/{id}/revoke-model", (Delegate)RevokeModelAsync).Accepts<EmptyRequest>("application/json").Produces(204);
        app.MapPost("/api/admin/accounts/{id}/restore-model", (Delegate)RestoreModelAsync).Accepts<EmptyRequest>("application/json").Produces(204);
    }

    private static async Task ListAccountsAsync(HttpContext context)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var rows = await accounts.ListAccountsAsync(context.RequestAborted);
        foreach (var row in rows)
            await models.EnsureAccountAsync(row.Id, context.RequestAborted);
        var profiles = await models.ProfilesAsync(
            rows.Select(row => row.Id).ToList(), context.RequestAborted);
        await ApiSupport.JsonAsync(
            context,
            rows.Select(row =>
            {
                var profile = profiles.TryGetValue(row.Id, out var value)
                    ? value
                    : new ModelState(null, 0m, false);
                return new AdminAccountDto(
                    row.Id,
                    row.Username,
                    row.Role,
                    profile.BudgetUsd,
                    profile.SpendUsd,
                    profile.CredentialsActive,
                    row.Disabled,
                    row.WorkspaceLimit,
                    row.WorkspaceCount);
            }).ToList());
    }

    private static async Task AuditAsync(HttpContext context)
    {
        var (accounts, _, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        await ApiSupport.JsonAsync(
            context, await accounts.RecentAuditAsync(context.RequestAborted));
    }

    private static async Task InviteAsync(HttpContext context)
    {
        var (accounts, _, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var (ok, input) = await ApiSupport.ReadJsonAsync<InviteRequest>(context);
        var username = NormalizeUsername(input?.Username);
        if (!ok || input is null || !ValidUsername(username))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "A valid username is required.");
            return;
        }
        var invitation = await accounts.InviteAsync(
            actor, username, context.RequestAborted);
        if (invitation is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "An account already exists for that username.");
            return;
        }
        await ApiSupport.JsonAsync(context, invitation, StatusCodes.Status201Created);
    }

    private static async Task SetBudgetAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<AccountBudgetRequest>(context);
        if (workspaceId is null || !ok || input is null ||
            input.BudgetUsd is < 0m or > 1_000_000m)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account budget.");
            return;
        }
        var configured = await models.SetBudgetAsync(
            workspaceId.Value, input.BudgetUsd, context.RequestAborted);
        await accounts.AuditAsync(
            actor.Username, "account.budget.configure", workspaceId.Value.ToString("D"),
            "success", context.RequestAborted);
        await ApiSupport.JsonAsync(context, new AccountBudgetDto(
            configured.BudgetUsd,
            configured.SpendUsd,
            configured.CredentialsActive));
    }

    private static async Task SetWorkspaceLimitAsync(HttpContext context, string id)
    {
        var (accounts, _, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<AccountWorkspaceLimitRequest>(context);
        if (workspaceId is null || !ok || input is null ||
            input.WorkspaceLimit is < 0 or > 1000)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid workspace limit.");
            return;
        }
        var change = await accounts.SetWorkspaceLimitAsync(
            actor, workspaceId.Value, input.WorkspaceLimit, context.RequestAborted);
        if (change == AccountChange.NotFound)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Owner account not found.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task DisableAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null || !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account request.");
            return;
        }
        var change = await accounts.DisableAsync(
            actor, workspaceId.Value, context.RequestAborted);
        if (change == AccountChange.NotFound)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Owner account not found.");
            return;
        }
        if (change == AccountChange.LastOwner)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "The last active owner cannot be disabled.");
            return;
        }
        await models.RevokeAsync(workspaceId.Value, context.RequestAborted);
        context.RequestServices.GetRequiredService<LiveConnections>()
            .RevokeAccount(workspaceId.Value);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task EnableAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null || !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account request.");
            return;
        }
        var change = await accounts.EnableAsync(
            actor, workspaceId.Value, context.RequestAborted);
        if (change == AccountChange.NotFound)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Owner account not found.");
            return;
        }
        await models.RestoreAsync(workspaceId.Value, context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task RevokeModelAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null || !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account request.");
            return;
        }
        if (!await models.RevokeAsync(workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Owner account not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.model.revoke", workspaceId.Value.ToString("D"),
            "success", context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task RestoreModelAsync(HttpContext context, string id)
    {
        var (accounts, models, actor) = await AuthenticateAsync(context);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null || !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid account request.");
            return;
        }
        if (!await models.RestoreAsync(workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Owner model access not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.model.restore", workspaceId.Value.ToString("D"),
            "success", context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task<(AccountService Accounts, ModelAccountsService Models,
        Actor? Actor)> AuthenticateAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts, admin: true);
        return (accounts, models, actor);
    }

    private static string NormalizeUsername(string? value) =>
        (value ?? "").Trim().ToLowerInvariant();

    private static bool ValidUsername(string value) =>
        value.Length is >= 1 and <= Limits.UsernameMax &&
        UsernamePattern().IsMatch(value);
}
