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

}
