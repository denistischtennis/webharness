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
