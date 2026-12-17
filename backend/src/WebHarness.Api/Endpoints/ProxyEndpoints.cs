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
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        return await ApiSupport.AuthenticateAsync(context, accounts);
    }

    private static async Task<bool> AccessAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId)
    {
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        return await workspaceSvc.CanAccessAsync(
            actor, workspaceId, context.RequestAborted);
    }

    private static async Task<bool> RegisterAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId)
    {
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        return await WorkspaceEndpoints.RequireRegisteredAsync(
            context, actor, workspaceId, operations, workspaceSvc);
    }

    private static async Task<bool> ActiveSessionAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        Guid sessionId)
    {
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        return await workspaceSvc.ActiveSessionAsync(
            actor, workspaceId, sessionId, context.RequestAborted) is not null;
    }

    private static Task AuditAsync(
        HttpContext context,
        Actor actor,
        string action,
        string target,
        string outcome)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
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
