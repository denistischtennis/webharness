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

}
