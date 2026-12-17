using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api.Endpoints;

internal static partial class ProxyEndpoints
{
    private static async Task SessionAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Get,
            $"/api/workspaces/{workspaceId:D}/sessions/{sessionId}/session", null,
            status => AuditAsync(context, actor, "workspace.read",
                sessionId.Value.ToString("D"), status < 400 ? "success" : "failed"));
    }

    private static async Task SessionEventsAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Get,
            $"/api/workspaces/{workspaceId:D}/sessions/{sessionId}/events", null,
            status => AuditAsync(context, actor, "workspace.stream",
                sessionId.Value.ToString("D"), status < 400 ? "success" : "failed"));
    }

    private static Task PromptAsync(HttpContext context) =>
        PromptCoreAsync(context, steer: false);

    private static Task SteerAsync(HttpContext context) =>
        PromptCoreAsync(context, steer: true);

    private static async Task PromptCoreAsync(HttpContext context, bool steer)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var action = steer ? "steer" : "prompt";
        if (steer)
        {
            var (ok, input) = await ApiSupport.ReadJsonAsync<SteerRequest>(context);
            if (!ok || input is null)
            {
                await InvalidActionAsync(context, action, "body");
                return;
            }
            var fields = new List<string>();
            if (input.Queue is not ("steering" or "followUp")) fields.Add("queue");
            if (!TryPromptBody(
                    input.Id, input.Text, input.Files,
                    out var body, out var invalidFields))
            {
                fields.AddRange(invalidFields);
                await InvalidActionAsync(context, action, fields.ToArray());
                return;
            }
            body["queue"] = input.Queue;
            if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
            await ForwardSessionAsync(
                context, actor, workspaceId.Value, sessionId.Value, action, body);
            return;
        }
        else
        {
            var (ok, input) = await ApiSupport.ReadJsonAsync<PromptRequest>(context);
            if (!ok || input is null)
            {
                await InvalidActionAsync(context, action, "body");
                return;
            }
            if (!TryPromptBody(
                    input.Id, input.Text, input.Files,
                    out var body, out var invalidFields))
            {
                await InvalidActionAsync(context, action, invalidFields.ToArray());
                return;
            }
            if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
            await ForwardSessionAsync(
                context, actor, workspaceId.Value, sessionId.Value, action, body);
        }
    }

    private static async Task PermissionAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<PermissionRequest>(context);
        if (!ok || input is null || input.Id == Guid.Empty ||
            input.OptionId is not { Length: >= 1 and <= 256 })
        {
            await InvalidActionAsync(context, "permission", "id", "optionId");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "permission",
            new JsonObject { ["id"] = input.Id, ["optionId"] = input.OptionId });
    }

    private static async Task CancelAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<SessionTargetRequest>(context);
        if (!ok || input is null || input.Id == Guid.Empty)
        {
            await InvalidActionAsync(context, "cancel", "id");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "cancel",
            new JsonObject { ["id"] = input.Id });
    }

    private static Task SessionStopAsync(HttpContext context) =>
        EmptySessionActionAsync(context, "stop");

    private static Task SessionReconnectAsync(HttpContext context) =>
        EmptySessionActionAsync(context, "reconnect");

    private static async Task EmptySessionActionAsync(HttpContext context, string action)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value) ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, action, new JsonObject());
    }

    private static async Task SubagentAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<SubagentActionRequest>(context);
        if (!ok || input is null || input.Id is not { Length: >= 1 and <= 256 })
        {
            await InvalidActionAsync(context, "subagent", "id");
            return;
        }
        var body = new JsonObject { ["action"] = input.Action, ["id"] = input.Id };
        switch (input.Action)
        {
            case "cancel":
            case "retry":
                break;
            case "steer" when input.Message?.Trim() is { Length: >= 1 and <= 8000 } message:
                body["message"] = message;
                break;
            case "priority" when input.Priority is "low" or "medium" or "high":
                body["priority"] = input.Priority;
                break;
            default:
                await InvalidActionAsync(
                    context, "subagent",
                    input.Action switch
                    {
                        "steer" => ["action", "message"],
                        "priority" => ["action", "priority"],
                        _ => ["action"],
                    });
                return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "subagent", body);
    }

    private static async Task HistoryAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<SessionHistoryRequest>(context);
        if (!ok || input is null)
        {
            await InvalidActionAsync(context, "history", "body");
            return;
        }
        var fields = new List<string>();
        if (input.Cursor is < 0) fields.Add("cursor");
        if (input.Direction is not (null or "forward" or "backward"))
            fields.Add("direction");
        if (input.Limit is < 1 or > 500) fields.Add("limit");
        if (fields.Count > 0)
        {
            await InvalidActionAsync(context, "history", fields.ToArray());
            return;
        }
        var query = input.Query?.Trim();
        if (input.Query is not null && query is not { Length: >= 1 and <= 512 })
        {
            await InvalidActionAsync(context, "history", "query");
            return;
        }
        var body = new JsonObject { ["limit"] = input.Limit ?? 100 };
        if (input.Cursor is { } cursor) body["cursor"] = cursor;
        if (input.Direction is { } direction) body["direction"] = direction;
        if (query is not null) body["query"] = query;
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "history", body);
    }

    private static async Task SessionConfigAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<SessionConfigRequest>(context);
        if (!ok || input is null || input.Id is not { Length: >= 1 and <= 256 } ||
            !ValidConfigValue(input.Value))
        {
            await InvalidActionAsync(context, "config", "id", "value");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "config",
            new JsonObject
            {
                ["id"] = input.Id,
                ["value"] = JsonNode.Parse(input.Value.GetRawText()),
            });
    }

    private static async Task SearchFilesAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, sessionId) = SessionRoute(context);
        if (workspaceId is null || sessionId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ActiveSessionAsync(context, actor, workspaceId.Value, sessionId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Workspace session not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceFileSearchRequest>(context);
        var query = input?.Query?.Trim();
        if (!ok || input is null || query is not { Length: >= 1 and <= 200 })
        {
            await InvalidActionAsync(context, "search-files", "query");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardSessionAsync(
            context, actor, workspaceId.Value, sessionId.Value, "search-files",
            new JsonObject { ["query"] = query });
    }

}
