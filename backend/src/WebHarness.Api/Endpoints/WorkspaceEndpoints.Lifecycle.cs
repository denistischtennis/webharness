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
    private static async Task SetPortsAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspacePortsRequest>(context);
        if (workspaceId is null || !ok || input is null ||
            input.Ports is null || input.Ports.Count > 8 ||
            input.Ports.Any(port => !ValidPort(port)))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace ports setting.");
            return;
        }
        if (!await workspaceSvc.SetPortsAsync(
                actor, workspaceId.Value, input.Ports, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        if (!await operations.RegisterAsync(
                actor, workspaceId.Value, requireReady: false, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace ports could not be applied.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task StopWorkspaceAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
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
        if (await operations.WorkspaceBusyAsync(workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "Wait for active sessions before stopping the workspace.");
            return;
        }
        var result = await runtime.CallJsonAsync(
            HttpMethod.Post, $"/api/workspaces/{id:D}/stop", new EmptyRequest(),
            context.RequestAborted);
        if (result.Status != 204)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace could not be stopped.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "workspace.stop", workspaceId.Value.ToString("D"), "success",
            context.RequestAborted);
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task DeleteWorkspaceAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        var logger = context.RequestServices
            .GetRequiredService<ILoggerFactory>()
            .CreateLogger("WorkspaceDeletion");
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
        if (await operations.WorkspaceBusyAsync(workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "Wait for active sessions before deleting the workspace.");
            return;
        }
        var result = await runtime.CallJsonAsync(
            HttpMethod.Post, $"/api/workspaces/{id:D}/delete", new EmptyRequest(),
            context.RequestAborted);
        if (result.Status != 204)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace could not be deleted.");
            return;
        }
        if (!await workspaceSvc.DeleteWorkspaceAsync(actor, workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        try
        {
            await models.ForgetWorkspaceAsync(workspaceId.Value, context.RequestAborted);
        }
        catch (Exception exception)
        {
            LogModelBindingCleanupFailed(logger, exception, exception.Message);
        }
        context.RequestServices.GetRequiredService<ApiMetrics>()
            .RecordWorkspaceDeleted();
        await ApiSupport.NoContentAsync(context);
    }
}
