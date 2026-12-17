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

internal static class ProxyEndpoints
{
    public static void MapProxyEndpoints(this WebApplication app)
    {
        app.MapPost("/api/workspaces/{id}/terminals", OpenTerminalAsync);
        app.MapGet(
            "/api/workspaces/{id}/terminals/{terminalId}/events", TerminalEventsAsync);
        app.MapPost(
            "/api/workspaces/{id}/terminals/{terminalId}/input", TerminalInputAsync);
        app.MapPost(
            "/api/workspaces/{id}/terminals/{terminalId}/resize", TerminalResizeAsync);
        app.MapPost(
            "/api/workspaces/{id}/terminals/{terminalId}/close", CloseTerminalAsync);

        app.MapGet(
            "/api/workspaces/{id}/sessions/{sessionId}/session", SessionAsync);
        app.MapGet(
            "/api/workspaces/{id}/sessions/{sessionId}/events", SessionEventsAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/prompt", PromptAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/steer", SteerAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/permission", PermissionAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/cancel", CancelAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/stop", SessionStopAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/reconnect", SessionReconnectAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/subagent", SubagentAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/history", HistoryAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/config", SessionConfigAsync);
        app.MapPost(
            "/api/workspaces/{id}/sessions/{sessionId}/search-files", SearchFilesAsync);

        app.MapGet("/api/workspaces/{id}", WorkspaceStateAsync);
        app.MapGet("/api/workspaces/{id}/file-events", FileEventsAsync);
        app.MapPost("/api/workspaces/{id}/tree", TreeAsync);
        app.MapPost("/api/workspaces/{id}/file", ReadFileAsync);
        app.MapPost("/api/workspaces/{id}/download", DownloadFileAsync);
        app.MapPost("/api/workspaces/{id}/git-status", GitStatusAsync);
        app.MapPost("/api/workspaces/{id}/git-diff", GitDiffAsync);
        app.MapPost("/api/workspaces/{id}/mkdir", MkdirAsync);
        app.MapPost("/api/workspaces/{id}/upload", UploadAsync);

        app.MapGet("/api/workspaces/{id}/extensions", ExtensionsAsync);
        app.MapPost("/api/workspaces/{id}/extensions-test", ExtensionsTestAsync);
        app.MapPost("/api/workspaces/{id}/extensions-update", ExtensionsUpdateAsync);
        app.MapGet(
            "/api/workspaces/{id}/extensions-upgrade-preview",
            ExtensionsUpgradePreviewAsync);
        app.MapPost("/api/workspaces/{id}/extensions-upgrade", ExtensionsUpgradeAsync);
        app.MapPost("/api/workspaces/{id}/extensions-rollback", ExtensionsRollbackAsync);
        app.MapGet("/api/workspaces/{id}/tasks", TasksAsync);
        app.MapPost("/api/workspaces/{id}/tasks-run", TasksRunAsync);
    }

    private static async Task OpenTerminalAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value) ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{id:D}/terminals", new JsonObject(),
            status => AuditAsync(context, actor, "workspace.terminal.open",
                id.Value.ToString("D"), status < 400 ? "success" : "failed"));
    }

    private static async Task TerminalEventsAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, terminalId) = TerminalRoute(context);
        if (workspaceId is null || terminalId is null ||
            !await AccessAsync(context, actor, workspaceId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Terminal not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Get,
            $"/api/workspaces/{workspaceId:D}/terminals/{terminalId}/events", null);
    }

    private static async Task TerminalInputAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, terminalId) = TerminalRoute(context);
        var (ok, input) = await ApiSupport.ReadJsonAsync<TerminalInputRequest>(context);
        if (workspaceId is null || terminalId is null || !ok || input is null ||
            input.Data is not { Length: >= 1 and <= 1_048_576 } ||
            !await AccessAsync(context, actor, workspaceId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Terminal not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/terminals/{terminalId}/input",
            new JsonObject { ["data"] = input.Data });
    }

    private static async Task TerminalResizeAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, terminalId) = TerminalRoute(context);
        var (ok, input) = await ApiSupport.ReadJsonAsync<TerminalResizeRequest>(context);
        if (workspaceId is null || terminalId is null || !ok || input is null ||
            input.Cols is < 20 or > 2000 || input.Rows is < 5 or > 600 ||
            !await AccessAsync(context, actor, workspaceId.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Terminal not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/terminals/{terminalId}/resize",
            new JsonObject { ["cols"] = input.Cols, ["rows"] = input.Rows });
    }

    private static async Task CloseTerminalAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var (workspaceId, terminalId) = TerminalRoute(context);
        if (workspaceId is null || terminalId is null ||
            !await AccessAsync(context, actor, workspaceId.Value) ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Terminal not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, workspaceId.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/terminals/{terminalId}/close",
            new JsonObject(),
            status => AuditAsync(context, actor, "workspace.terminal.close",
                terminalId, status < 400 ? "success" : "failed"));
    }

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

    private static async Task WorkspaceStateAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Get, $"/api/workspaces/{id:D}", null);
    }

    private static async Task FileEventsAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardAsync(
            context, actor, HttpMethod.Get,
            $"/api/workspaces/{id:D}/file-events", null,
            actor.Role == Roles.Admin
                ? status => AuditAsync(context, actor, "workspace.file.stream",
                    id.Value.ToString("D"), status < 400 ? "success" : "failed")
                : null);
    }

    private static Task TreeAsync(HttpContext context) =>
        PathActionAsync(context, "tree", requirePath: false);

    private static Task ReadFileAsync(HttpContext context) =>
        PathActionAsync(context, "file", requirePath: false);

    private static async Task DownloadFileAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceDownloadRequest>(context);
        if (!ok || input is null || !ValidPath(input.Path) ||
            input.Disposition is not ("inline" or "attachment"))
        {
            await InvalidActionAsync(context, "download", "path", "disposition");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, "download",
            new JsonObject { ["path"] = input.Path, ["disposition"] = input.Disposition });
    }

    private static async Task GitStatusAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value) ||
            !await ApiSupport.ReadEmptyObjectAsync(context))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, "git-status", new JsonObject());
    }

    private static async Task GitDiffAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<GitDiffRequest>(context);
        if (!ok || input is null || !ValidPath(input.Path) ||
            input.Path.Length == 0 || input.Area is not ("staged" or "unstaged"))
        {
            await InvalidActionAsync(context, "git-diff", "path", "area");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, "git-diff",
            new JsonObject { ["path"] = input.Path, ["area"] = input.Area });
    }

    private static async Task MkdirAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceMkdirRequest>(context);
        if (!ok || input is null || !ValidPath(input.Path) || input.Path.Length == 0)
        {
            await InvalidActionAsync(context, "mkdir", "path");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, "mkdir",
            new JsonObject { ["path"] = input.Path });
    }

    private static async Task UploadAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceUploadRequest>(context);
        if (!ok || input is null)
        {
            await InvalidActionAsync(context, "upload", "body");
            return;
        }
        var fields = new List<string>();
        if (!ValidPath(input.Path) || input.Path.Length == 0) fields.Add("path");
        if (!ValidBase64(input.Content)) fields.Add("content");
        if (input.Offset is < 0) fields.Add("offset");
        if (input.Eof is not null && input.Offset is null) fields.Add("eof");
        if (fields.Count > 0)
        {
            await InvalidActionAsync(context, "upload", fields.ToArray());
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        var body = new JsonObject
        {
            ["path"] = input.Path,
            ["content"] = input.Content,
        };
        if (input.Offset is { } offset) body["offset"] = offset;
        if (input.Eof is { } eof) body["eof"] = eof;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, "upload", body);
    }

    private static async Task PathActionAsync(
        HttpContext context,
        string action,
        bool requirePath)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspacePathRequest>(context);
        if (!ok || input is null || !ValidPath(input.Path) ||
            (requirePath && input.Path.Length == 0))
        {
            await InvalidActionAsync(context, action, "path");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ForwardWorkspaceActionAsync(
            context, actor, id.Value, action,
            new JsonObject { ["path"] = input.Path });
    }

    private static Task ExtensionsAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Get, "extensions", null);

    private static Task ExtensionsUpgradePreviewAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Get, "extensions-upgrade-preview", null);

    private static Task TasksAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Get, "tasks", null);

    private static Task ExtensionsTestAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Post, "extensions-test", new JsonObject());

    private static async Task ExtensionsUpdateAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<ManagedExtensionsRequest>(context);
        if (!ok || input is null || input.Enabled is null || input.Enabled.Count > 200 ||
            input.Enabled.Any(value => value is not { Length: >= 1 and <= 200 }))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid managed extensions request.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ManagedForwardAsync(
            context, actor, id.Value, HttpMethod.Post, "extensions-update",
            new JsonObject
            {
                ["enabled"] = new JsonArray(
                    input.Enabled.Select(value => (JsonNode)JsonValue.Create(value)!).ToArray()),
            });
    }

    private static Task ExtensionsUpgradeAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Post, "extensions-upgrade", new JsonObject());

    private static Task ExtensionsRollbackAsync(HttpContext context) =>
        ManagedActionAsync(context, HttpMethod.Post, "extensions-rollback", new JsonObject());

    private static async Task TasksRunAsync(HttpContext context)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        var (ok, input) = await ApiSupport.ReadJsonAsync<TaskRunRequest>(context);
        if (!ok || input is null ||
            input.Command is not ("test" or "typecheck" or "lint" or "build"))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Unknown task command.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ManagedForwardAsync(
            context, actor, id.Value, HttpMethod.Post, "tasks-run",
            new JsonObject { ["command"] = input.Command });
    }

    private static async Task ManagedActionAsync(
        HttpContext context,
        HttpMethod method,
        string action,
        JsonObject? body)
    {
        var actor = await AuthenticateAsync(context);
        if (actor is null) return;
        var id = ApiSupport.RouteId(context, "id");
        if (id is null || !await AccessAsync(context, actor, id.Value))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await RegisterAsync(context, actor, id.Value)) return;
        await ManagedForwardAsync(context, actor, id.Value, method, action, body);
    }

    private static Task ManagedForwardAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        HttpMethod method,
        string action,
        JsonObject? body) =>
        ForwardAsync(
            context, actor, method,
            $"/api/workspaces/{workspaceId:D}/{action}", body,
            status => AuditAsync(
                context, actor, $"workspace.{action}", workspaceId.ToString("D"),
                status < 400 ? "success" : status < 500 ? "denied" : "failed"));

    private static Task ForwardSessionAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        Guid sessionId,
        string action,
        JsonObject body) =>
        ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/sessions/{sessionId:D}/{action}", body,
            status => AuditAsync(
                context, actor, $"workspace.{action}", sessionId.ToString("D"),
                status < 400 ? "success" : status < 500 ? "denied" : "failed"));

    private static Task ForwardWorkspaceActionAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        string action,
        JsonObject body) =>
        ForwardAsync(
            context, actor, HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/{action}", body,
            status => AuditAsync(
                context, actor, $"workspace.{action}", workspaceId.ToString("D"),
                status < 400 ? "success" : status < 500 ? "denied" : "failed"));

    private static Task ForwardAsync(
        HttpContext context,
        Actor actor,
        HttpMethod method,
        string path,
        JsonObject? body,
        Func<int, Task>? onResult = null)
    {
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var live = context.RequestServices.GetRequiredService<LiveConnections>();
        var cancellation = live.Track(context, actor);
        return RuntimeProxy.ForwardAsync(
            context,
            runtime,
            method,
            path,
            body is null ? null : ApiSupport.SerializeBody(body),
            body is null ? null : "application/json",
            onResult,
            cancellation);
    }

    private static async Task<Actor?> AuthenticateAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountsService>();
        return await ApiSupport.AuthenticateAsync(context, accounts);
    }

    private static async Task<bool> AccessAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountsService>();
        return await accounts.CanAccessAsync(
            actor, workspaceId, context.RequestAborted);
    }

    private static async Task<bool> RegisterAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountsService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        return await WorkspaceEndpoints.RequireRegisteredAsync(
            context, actor, workspaceId, operations, accounts);
    }

    private static async Task<bool> ActiveSessionAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        Guid sessionId)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountsService>();
        return await accounts.ActiveSessionAsync(
            actor, workspaceId, sessionId, context.RequestAborted) is not null;
    }

    private static Task AuditAsync(
        HttpContext context,
        Actor actor,
        string action,
        string target,
        string outcome)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountsService>();
        return accounts.AuditAsync(
            actor.Username, action, target, outcome, CancellationToken.None);
    }

    private static (Guid? WorkspaceId, string? TerminalId) TerminalRoute(
        HttpContext context)
    {
        var workspaceId = ApiSupport.RouteId(context, "id");
        var terminalId = context.Request.RouteValues["terminalId"] as string;
        return terminalId is { Length: > 0 } && Guid.TryParse(terminalId, out _)
            ? (workspaceId, terminalId)
            : (workspaceId, null);
    }

    private static (Guid? WorkspaceId, Guid? SessionId) SessionRoute(HttpContext context) =>
        (ApiSupport.RouteId(context, "id"), ApiSupport.RouteId(context, "sessionId"));

    private static bool TryPromptBody(
        Guid id,
        string? text,
        IReadOnlyList<PromptFileDto>? files,
        out JsonObject body,
        out IReadOnlyList<string> invalidFields)
    {
        body = new JsonObject();
        var content = (text ?? "").Trim();
        var fields = new List<string>();
        if (id == Guid.Empty) fields.Add("id");
        if (content.Length > 32_768) fields.Add("text");
        if (files is { Count: > 4 })
        {
            fields.Add("files");
        }
        else if (files is not null)
        {
            for (var index = 0; index < files.Count; index++)
            {
                var file = files[index];
                if (file.Name is not { Length: >= 1 and <= 200 })
                    fields.Add($"files.{index}.name");
                if (file.Mime is not { Length: <= 200 })
                    fields.Add($"files.{index}.mime");
                if (file.Data is not { Length: >= 1 and <= 2_800_000 })
                    fields.Add($"files.{index}.data");
            }
        }
        if (content.Length == 0 && (files?.Count ?? 0) == 0)
        {
            fields.Add("text");
            fields.Add("files");
        }
        if (fields.Count > 0)
        {
            invalidFields = fields;
            return false;
        }
        var normalized = new JsonArray();
        foreach (var file in files ?? [])
        {
            var node = new JsonObject
            {
                ["name"] = file.Name,
                ["mime"] = file.Mime,
                ["data"] = file.Data,
            };
            if (file.Id is { } fileId) node["id"] = fileId;
            normalized.Add(node);
        }
        body["id"] = id;
        body["text"] = content;
        body["files"] = normalized;
        invalidFields = [];
        return true;
    }

    private static bool ValidConfigValue(JsonElement value) =>
        value.ValueKind switch
        {
            JsonValueKind.True or JsonValueKind.False => true,
            JsonValueKind.String => value.GetString() is { Length: <= 512 },
            _ => false,
        };

    private static bool ValidPath(string? path) =>
        path is { Length: <= Limits.WorkspacePathMax } &&
        !path.StartsWith('/') &&
        !path.Split('/').Contains("..");

    // The browser sends "" for a 0-byte file; like the old zod z.base64(), that is valid here.
    private static bool ValidBase64(string? value) =>
        value is not null && (value.Length == 0 || Base64Archive.IsValid(value));

    private static Task InvalidActionAsync(
        HttpContext context,
        string action,
        params string[] fields) =>
        ApiSupport.ErrorAsync(
            context,
            StatusCodes.Status400BadRequest,
            fields.Length == 0
                ? $"Invalid {action} request."
                : $"Invalid {action} request: {string.Join(", ", fields)}.");
}
