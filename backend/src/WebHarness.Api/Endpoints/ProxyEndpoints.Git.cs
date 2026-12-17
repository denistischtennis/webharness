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

}
