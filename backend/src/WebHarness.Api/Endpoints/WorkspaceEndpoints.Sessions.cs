using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api.Endpoints;

internal static partial class WorkspaceEndpoints
{
    private static async Task CreateSessionAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<CreateSessionRequest>(context);
        if (workspaceId is null || !ok || input is null || !ValidSessionInput(input))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace session request.");
            return;
        }

        WorkspaceSessionDto? source = null;
        if (input.SourceSessionId is { } sourceId)
        {
            source = await workspaceSvc.ActiveSessionAsync(
                actor, workspaceId.Value, sourceId, context.RequestAborted);
            if (source is null)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status404NotFound,
                    "Fork source session not found.");
                return;
            }
        }
        var folder = input.Folder ?? source?.Folder ?? "";
        var session = await workspaceSvc.CreateSessionAsync(
            actor, workspaceId.Value, input.Name?.Trim(), folder, context.RequestAborted);
        if (session is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (folder.Length > 0)
        {
            if (!await RequireRegisteredAsync(context, actor, workspaceId.Value, operations, workspaceSvc))
            {
                await workspaceSvc.DeleteSessionAsync(
                    actor, workspaceId.Value, session.Id, context.RequestAborted);
                return;
            }
            var created = await runtime.CallJsonAsync(
                HttpMethod.Post,
                $"/api/workspaces/{id:D}/sessions/{session.Id:D}/create",
                new { folder },
                context.RequestAborted);
            if (created.Status >= 400)
            {
                await workspaceSvc.DeleteSessionAsync(
                    actor, workspaceId.Value, session.Id, context.RequestAborted);
                var message = created.Json is { } payload &&
                    payload.ValueKind == JsonValueKind.Object &&
                    payload.TryGetProperty("error", out var error) &&
                    error.ValueKind == JsonValueKind.String
                        ? error.GetString()!
                        : "Workspace runtime unavailable.";
                await ApiSupport.ErrorAsync(context, created.Status, message);
                return;
            }
        }
        await ApiSupport.JsonAsync(context, session, StatusCodes.Status201Created);
    }

    private static async Task GetWorkspaceUsageAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null ||
            !await workspaceSvc.CanAccessAsync(actor, workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var profile = await models.ProfileAsync(actor.Id, context.RequestAborted);
        var spend = await models.WorkspaceSpendAsync(workspaceId.Value, context.RequestAborted);
        await ApiSupport.JsonAsync(context, new
        {
            account = new { spendUsd = profile.SpendUsd, budgetUsd = profile.BudgetUsd },
            workspace = new { spendUsd = spend },
        });
    }

    private static async Task RenameSessionAsync(HttpContext context, string id, string sessionId)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedWorkspace) ? parsedWorkspace : (Guid?)null;
        var sessionGuid = Guid.TryParse(sessionId, out var parsedSession) ? parsedSession : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<RenameSessionRequest>(context);
        var name = input?.Name?.Trim();
        if (workspaceId is null || sessionGuid is null || !ok || input is null ||
            name is not { Length: >= 1 and <= Limits.SessionNameMax })
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace session request.");
            return;
        }
        var session = await workspaceSvc.RenameSessionAsync(
            actor, workspaceId.Value, sessionGuid.Value, name, context.RequestAborted);
        if (session is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace session not found.");
            return;
        }
        await ApiSupport.JsonAsync(context, session);
    }

    private static Task ArchiveSessionAsync(HttpContext context, string id, string sessionId) =>
        SetSessionArchivedAsync(context, id, sessionId, true);

    private static Task RestoreSessionAsync(HttpContext context, string id, string sessionId) =>
        SetSessionArchivedAsync(context, id, sessionId, false);

    private static async Task SetSessionArchivedAsync(
        HttpContext context,
        string id,
        string sessionId,
        bool archived)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedWorkspace) ? parsedWorkspace : (Guid?)null;
        var sessionGuid = Guid.TryParse(sessionId, out var parsedSession) ? parsedSession : (Guid?)null;
        if (workspaceId is null || sessionGuid is null ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace session request.");
            return;
        }
        var session = await workspaceSvc.ArchiveSessionAsync(
            actor, workspaceId.Value, sessionGuid.Value, archived,
            context.RequestAborted);
        if (session is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace session not found.");
            return;
        }
        await ApiSupport.JsonAsync(context, session);
    }

    private static async Task DeleteSessionAsync(HttpContext context, string id, string sessionId)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var live = context.RequestServices.GetRequiredService<LiveConnections>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedWorkspace) ? parsedWorkspace : (Guid?)null;
        var sessionGuid = Guid.TryParse(sessionId, out var parsedSession) ? parsedSession : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<DeleteSessionRequest>(context);
        if (workspaceId is null || sessionGuid is null || !ok)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace session request.");
            return;
        }
        if (await workspaceSvc.SessionAsync(
                actor, workspaceId.Value, sessionGuid.Value,
                context.RequestAborted) is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace session not found.");
            return;
        }

        var body = ApiSupport.SerializeBody(new { native = input?.Native ?? true });
        var token = live.Track(context, actor);
        await RuntimeProxy.ForwardAsync(
            context,
            runtime,
            HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/sessions/{sessionId:D}/delete",
            body,
            "application/json",
            async status =>
            {
                if (status < 400)
                {
                    await workspaceSvc.DeleteSessionAsync(
                        actor, workspaceId.Value, sessionGuid.Value,
                        CancellationToken.None);
                }
                else
                {
                    await accounts.AuditAsync(
                        actor.Username,
                        "workspace.session.delete",
                        sessionGuid.Value.ToString("D"),
                        status < 500 ? "denied" : "failed",
                        CancellationToken.None);
                }
            },
            token);
    }
}
