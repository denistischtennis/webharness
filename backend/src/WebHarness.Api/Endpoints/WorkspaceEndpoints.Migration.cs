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
    private static async Task GetMigrationPlanAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null ||
            await workspaceSvc.WorkspaceAsync(actor, workspaceId.Value, context.RequestAborted) is null)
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
                "Workspace migration plan could not be loaded.");
            return;
        }

        var result = await runtime.CallJsonAsync(
            HttpMethod.Get, $"/api/workspaces/{id:D}/migrate/plan", null,
            context.RequestAborted);
        if (!result.Ok || result.Json is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace migration plan could not be loaded.");
            return;
        }

        await ApiSupport.JsonAsync(context, result.Json.Value);
    }

    private static async Task MigrateWorkspaceAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var runtime = context.RequestServices.GetRequiredService<RuntimeClient>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        if (workspaceId is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }

        var (ok, input) = await ApiSupport.ReadJsonAsync<MigrateWorkspaceRequest>(context);
        if (!ok || input is null ||
            (input.TargetIsolation is not null &&
             input.TargetIsolation is not ("sandbox" or "container")))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid migration request.");
            return;
        }

        var workspace = await workspaceSvc.WorkspaceAsync(
            actor, workspaceId.Value, context.RequestAborted);
        if (workspace is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }

        if (input.TargetIsolation == workspace.Isolation)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                $"Workspace already uses {workspace.Isolation} isolation; " +
                "omit targetIsolation to upgrade its environment in place.");
            return;
        }

        if (workspace.Provisioning.State != ProvisioningStates.Ready)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "Wait for workspace provisioning to finish before migrating.");
            return;
        }

        if (await operations.WorkspaceBusyAsync(workspaceId.Value, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                "Wait for active sessions before migrating the workspace.");
            return;
        }

        if (!await operations.RegisterAsync(
                actor, workspaceId.Value, requireReady: false, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace could not be registered for migration.");
            return;
        }

        // Barrier first: provisioning state blocks workspace operations while
        // the runtime swaps environments underneath the stored isolation.
        await workspaceSvc.SetProvisioningAsync(
            workspaceId.Value, ProvisioningStates.Provisioning, ProvisioningPhases.Migrate,
            null, context.RequestAborted);
        try
        {
            var result = await runtime.CallJsonAsync(
                HttpMethod.Post, $"/api/workspaces/{id:D}/migrate",
                new MigrateWorkspaceRequest(input.TargetIsolation),
                context.RequestAborted, TimeSpan.FromMinutes(30));
            if (!result.Ok)
            {
                throw new InvalidOperationException(
                    result.Json is { } errorJson &&
                    errorJson.TryGetProperty("error", out var errorValue)
                        ? errorValue.GetString() ?? "Migration failed."
                        : "Migration failed.");
            }

            if (input.TargetIsolation is not null &&
                input.TargetIsolation != workspace.Isolation)
            {
                await workspaceSvc.SetIsolationAsync(
                    actor, workspaceId.Value, input.TargetIsolation, context.RequestAborted);
            }

            await workspaceSvc.SetProvisioningAsync(
                workspaceId.Value, ProvisioningStates.Ready, ProvisioningPhases.Ready,
                null, context.RequestAborted);
            await accounts.AuditAsync(
                actor.Username, "workspace.migrate", workspaceId.Value.ToString("D"),
                "success", context.RequestAborted);
            await ApiSupport.NoContentAsync(context);
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            await workspaceSvc.SetProvisioningAsync(
                workspaceId.Value, ProvisioningStates.Failed, ProvisioningPhases.Migrate,
                exception.Message, context.RequestAborted);
            await accounts.AuditAsync(
                actor.Username, "workspace.migrate", workspaceId.Value.ToString("D"),
                "failed", context.RequestAborted);
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Workspace migration failed; the original environment was kept where possible.");
        }
    }
}
