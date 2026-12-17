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

}
