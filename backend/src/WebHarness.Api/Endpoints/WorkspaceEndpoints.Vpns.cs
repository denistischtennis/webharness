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
}
