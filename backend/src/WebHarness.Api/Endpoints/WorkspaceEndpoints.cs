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
    private static readonly HashSet<string> Isolations =
        new(StringComparer.Ordinal) { Domain.Isolations.Sandbox, Domain.Isolations.Container };

    [GeneratedRegex("^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(/(?:tcp|udp))?$")]
    private static partial Regex PortPattern();

    [LoggerMessage(
        EventId = 1,
        Level = LogLevel.Error,
        Message = "[workspace:delete] model binding cleanup failed: {Message}")]
    private static partial void LogModelBindingCleanupFailed(
        ILogger logger,
        Exception exception,
        string message);

    public static void MapWorkspaceEndpoints(this WebApplication app)
    {
        app.MapPost("/api/workspaces", (Delegate)CreateWorkspaceAsync).Accepts<CreateWorkspaceRequest>("application/json").Produces<PublicWorkspaceDto>(202);
        app.MapGet("/api/workspaces/{id}/provisioning", (Delegate)GetProvisioningAsync).Produces<ProvisioningDto>();
        app.MapPost("/api/workspaces/{id}/auto-stop", (Delegate)SetAutoStopAsync).Accepts<WorkspaceAutoStopRequest>("application/json").Produces(204);
        app.MapPost("/api/workspaces/{id}/vpn", (Delegate)SetWorkspaceVpnAsync).Accepts<WorkspaceVpnRequest>("application/json").Produces(204);
        app.MapGet("/api/vpns", (Delegate)ListVpnsAsync).Produces<VpnsResponseDto>();
        app.MapPost("/api/vpns", (Delegate)CreateVpnAsync).Accepts<CreateVpnRequest>("application/json").Produces<PublicVpnDto>(201);
        app.MapPost("/api/vpns/{id}/update", (Delegate)UpdateVpnAsync).Accepts<CreateVpnRequest>("application/json").Produces(204);
        app.MapPost("/api/vpns/{id}/remove", (Delegate)RemoveVpnAsync).Produces(204);
        app.MapPost("/api/vpns/{id}/workspaces", (Delegate)AttachVpnAsync).Accepts<VpnWorkspaceRequest>("application/json").Produces(204);
        app.MapPost("/api/vpns/{id}/workspaces/remove", (Delegate)DetachVpnAsync).Accepts<VpnWorkspaceRequest>("application/json").Produces(204);
        app.MapPost("/api/workspaces/{id}/ports", (Delegate)SetPortsAsync).Accepts<WorkspacePortsRequest>("application/json").Produces(204);
        app.MapPost("/api/workspaces/{id}/stop", (Delegate)StopWorkspaceAsync).Produces(204);
        app.MapPost("/api/workspaces/{id}/delete", (Delegate)DeleteWorkspaceAsync).Produces(204);
        app.MapGet("/api/workspaces/{id}/migrate/plan", (Delegate)GetMigrationPlanAsync).Produces<MigrationPlanDto>();
        app.MapPost("/api/workspaces/{id}/migrate", (Delegate)MigrateWorkspaceAsync).Accepts<MigrateWorkspaceRequest>("application/json").Produces(204);
        app.MapPost("/api/workspaces/{id}/sessions", (Delegate)CreateSessionAsync).Accepts<CreateSessionRequest>("application/json").Produces<WorkspaceSessionDto>(201);
        app.MapGet("/api/workspaces/{id}/usage", (Delegate)GetWorkspaceUsageAsync).Produces<UsageReport>();
        app.MapPost("/api/workspaces/{id}/sessions/{sessionId}/rename", (Delegate)RenameSessionAsync).Accepts<RenameSessionRequest>("application/json").Produces<WorkspaceSessionDto>();
        app.MapPost("/api/workspaces/{id}/sessions/{sessionId}/archive", (Delegate)ArchiveSessionAsync).Produces<WorkspaceSessionDto>();
        app.MapPost("/api/workspaces/{id}/sessions/{sessionId}/restore", (Delegate)RestoreSessionAsync).Produces<WorkspaceSessionDto>();
        app.MapPost("/api/workspaces/{id}/sessions/{sessionId}/delete", (Delegate)DeleteSessionAsync).Accepts<DeleteSessionRequest>("application/json").Produces(204);
    }

    private static async Task CreateWorkspaceAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var queue = context.RequestServices.GetRequiredService<ProvisioningJobs>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;

        var (ok, input) = await ApiSupport.ReadJsonAsync<CreateWorkspaceRequest>(context);
        var name = input?.Name?.Trim();
        var isolation = input?.Isolation ?? Domain.Isolations.Sandbox;
        if (!ok || input is null ||
            name is not { Length: >= 1 and <= Limits.WorkspaceNameMax } ||
            !Harnesses.IsKnown(input.Harness) ||
            !Isolations.Contains(isolation))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Enter a workspace name and supported harness.");
            return;
        }

        var creation = await workspaceSvc.CreateWorkspaceAsync(
            actor, name, input.Harness, isolation, context.RequestAborted);
        if (creation.LimitReached is { } limit)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                $"Workspace limit reached ({limit}). Delete a workspace or ask an administrator to raise the limit.");
            return;
        }
        if (creation.Workspace is not { } workspace)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status500InternalServerError,
                "Workspace could not be created.");
            return;
        }

        await queue.EnqueueAsync(
            new ProvisioningJob(workspace.Id, actor.Id, input.Harness),
            context.RequestAborted);
        context.RequestServices.GetRequiredService<ApiMetrics>()
            .RecordWorkspaceCreated();
        await ApiSupport.JsonAsync(
            context, workspace, StatusCodes.Status202Accepted);
    }

    private static async Task GetProvisioningAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var workspace = workspaceId is null
            ? null
            : await workspaceSvc.WorkspaceAsync(actor, workspaceId.Value, context.RequestAborted);
        if (workspace is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return;
        }
        await ApiSupport.JsonAsync(context, workspace.Provisioning);
    }

    private static async Task SetAutoStopAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceAutoStopRequest>(context);
        if (workspaceId is null || !ok || input is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace auto-stop setting.");
            return;
        }
        if (!await workspaceSvc.SetAutoStopAsync(
                actor, workspaceId.Value, input.Enabled, context.RequestAborted))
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
                "Workspace auto-stop could not be applied.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task SetWorkspaceVpnAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<WorkspaceVpnRequest>(context);
        if (workspaceId is null || !ok || input is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace VPN setting.");
            return;
        }
        if (!await workspaceSvc.SetVpnAsync(
                actor, workspaceId.Value, input.VpnId, input.Enabled, context.RequestAborted))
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
                "Workspace VPN could not be applied.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task ListVpnsAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var vpns = await vpnSvc.VpnsAsync(actor, context.RequestAborted);
        await ApiSupport.JsonAsync(context, new VpnsResponseDto(vpns));
    }

    private static async Task CreateVpnAsync(HttpContext context)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var (ok, input) = await ApiSupport.ReadJsonAsync<CreateVpnRequest>(context);
        if (!ok || input is null || !ValidVpn(input))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid VPN profile.");
            return;
        }
        var vpn = await vpnSvc.CreateVpnAsync(
            actor, input.Name.Trim(), input.Config, input.Auth ?? "",
            context.RequestAborted);
        await ApiSupport.JsonAsync(context, vpn, StatusCodes.Status201Created);
    }

    private static async Task UpdateVpnAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var workspaceId = Guid.TryParse(id, out var parsedId) ? parsedId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<CreateVpnRequest>(context);
        if (workspaceId is null || !ok || input is null || !ValidVpn(input))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid VPN profile.");
            return;
        }
        var attached = await vpnSvc.VpnWorkspaceIdsAsync(
            workspaceId.Value, context.RequestAborted);
        if (!await vpnSvc.UpdateVpnAsync(
                actor, workspaceId.Value, input.Name.Trim(), input.Config, input.Auth ?? "",
                context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "VPN profile not found.");
            return;
        }
        var failed = 0;
        foreach (var workspace in attached)
        {
            if (!await operations.RegisterAsync(
                    actor, workspace, requireReady: false, context.RequestAborted))
            {
                failed++;
            }
        }
        if (failed > 0)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                $"The VPN profile could not be applied to {failed} workspace(s).");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task RemoveVpnAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        if (!Guid.TryParse(id, out var workspaceId))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid VPN profile.");
            return;
        }
        var result = await vpnSvc.DeleteVpnAsync(actor, workspaceId, context.RequestAborted);
        switch (result)
        {
            case VpnDelete.Missing:
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status404NotFound, "VPN profile not found.");
                return;
            case VpnDelete.Attached:
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status409Conflict,
                    "Detach this VPN from its workspaces first.");
                return;
            default:
                await ApiSupport.NoContentAsync(context);
                return;
        }
    }

    private static async Task AttachVpnAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var vpnId = Guid.TryParse(id, out var parsedVpnId) ? parsedVpnId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<VpnWorkspaceRequest>(context);
        if (vpnId is null || !ok || input is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid VPN workspace.");
            return;
        }
        if (!await vpnSvc.AttachVpnAsync(
                actor, vpnId.Value, input.WorkspaceId, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "VPN or workspace not found.");
            return;
        }
        if (!await operations.RegisterAsync(
                actor, input.WorkspaceId, requireReady: false,
                context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "The VPN could not be applied.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

    private static async Task DetachVpnAsync(HttpContext context, string id)
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var vpnSvc = context.RequestServices.GetRequiredService<VpnService>();
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        if (actor is null) return;
        var vpnId = Guid.TryParse(id, out var parsedVpnId) ? parsedVpnId : (Guid?)null;
        var (ok, input) = await ApiSupport.ReadJsonAsync<VpnWorkspaceRequest>(context);
        if (vpnId is null || !ok || input is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid VPN workspace.");
            return;
        }
        if (!await vpnSvc.DetachVpnAsync(
                actor, vpnId.Value, input.WorkspaceId, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "VPN or workspace not found.");
            return;
        }
        if (!await operations.RegisterAsync(
                actor, input.WorkspaceId, requireReady: false,
                context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "The VPN could not be removed.");
            return;
        }
        await ApiSupport.NoContentAsync(context);
    }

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

    internal static async Task<bool> RequireRegisteredAsync(
        HttpContext context,
        Actor actor,
        Guid workspaceId,
        WorkspaceOperations operations,
        WorkspaceService workspaceSvc)
    {
        var workspace = await workspaceSvc.WorkspaceAsync(
            actor, workspaceId, context.RequestAborted);
        if (workspace is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Workspace not found.");
            return false;
        }
        if (workspace.Provisioning.State == ProvisioningStates.Provisioning)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                $"Workspace creation is {workspace.Provisioning.Progress}% complete: " +
                $"{workspace.Provisioning.Message}.");
            return false;
        }
        if (workspace.Provisioning.State == ProvisioningStates.Failed)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status409Conflict,
                workspace.Provisioning.Error ?? "Workspace creation failed.");
            return false;
        }
        if (await operations.RegisterAsync(
                actor, workspaceId, requireReady: false, context.RequestAborted))
        {
            return true;
        }
        await ApiSupport.ErrorAsync(
            context, StatusCodes.Status502BadGateway,
            "Workspace runtime registration failed.");
        return false;
    }

    private static bool ValidVpn(CreateVpnRequest input)
    {
        var name = input.Name?.Trim();
        return name is { Length: >= 1 and <= Limits.WorkspaceNameMax } &&
            input.Config is { Length: >= 1 and <= 64_000 } &&
            (input.Auth?.Length ?? 0) <= 8_000;
    }

    private static bool ValidPort(string? value)
    {
        if (value is null) return false;
        var match = PortPattern().Match(value);
        if (!match.Success) return false;
        return int.Parse(match.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) <= 65_535 &&
            int.Parse(match.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture) <= 65_535;
    }

    private static bool ValidSessionInput(CreateSessionRequest input)
    {
        if (input.Name is { } name &&
            name.Trim().Length is < 1 or > Limits.SessionNameMax)
        {
            return false;
        }
        if (input.Draft is { Length: > 48_000 }) return false;
        if ((input.SourceSessionId is null) != (input.SourceMessageId is null)) return false;
        if (input.SourceMessageId is { Length: > 256 }) return false;
        return input.Folder is null || ValidPath(input.Folder);
    }

    internal static bool ValidPath(string? value) =>
        value is { Length: <= Limits.WorkspacePathMax } &&
        !value.StartsWith('/') &&
        !value.Split('/').Contains("..", StringComparer.Ordinal);
}
