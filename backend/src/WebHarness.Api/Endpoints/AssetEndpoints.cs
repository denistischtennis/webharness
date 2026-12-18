using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Assets;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api.Endpoints;

internal static partial class AssetEndpoints
{
    private const int ArchiveBase64Max = 8 * 1024 * 1024;

    [GeneratedRegex("^[a-z0-9][a-z0-9-]{0,63}$")]
    private static partial Regex AssetIdPattern();

    public static void MapAssetEndpoints(this WebApplication app)
    {
        app.MapGet("/api/account/skills", (Delegate)ListSkillsAsync).Produces<GlobalSkillsDto>();
        app.MapGet("/api/account/skills/{name}/download", DownloadSkillAsync);
        app.MapPost("/api/account/skills", (Delegate)InstallSkillAsync).Produces<GlobalSkillsDto>();
        app.MapPost("/api/account/skills/remove", (Delegate)RemoveSkillAsync).Produces<GlobalSkillsDto>();
        app.MapGet("/api/account/mcps", (Delegate)ListMcpsAsync).Produces<GlobalMcpsDto>();
        app.MapGet("/api/account/mcps/{id}/download", DownloadMcpAsync);
        app.MapPost("/api/account/mcps", (Delegate)ConfigureMcpsAsync).Produces<GlobalMcpsDto>();
        app.MapPost("/api/account/mcps/install", (Delegate)InstallMcpAsync).Produces<GlobalMcpsDto>();
        app.MapPost("/api/account/mcps/remove", (Delegate)RemoveMcpAsync).Produces<GlobalMcpsDto>();
        app.MapGet("/api/account/tools", (Delegate)ListToolsAsync).Produces<GlobalToolsDto>();
        app.MapGet("/api/account/tools/{id}/download", DownloadToolAsync);
        app.MapPost("/api/account/tools", (Delegate)ConfigureToolsAsync).Produces<GlobalToolsDto>();
        app.MapPut("/api/account/tools/install", (Delegate)InstallToolAsync).Produces<GlobalToolsDto>();
        app.MapPost("/api/account/tools/remove", (Delegate)RemoveToolAsync).Produces<GlobalToolsDto>();
    }

    private static async Task ListSkillsAsync(HttpContext context)
    {
        var (accounts, skills, actor) = await AuthenticateAsync<GlobalSkills>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var count = (await workspaceSvc.AccountWorkspacesAsync(
            actor.Id, context.RequestAborted)).Count;
        await ApiSupport.JsonAsync(context, await skills.ResponseAsync(
            actor.Id, count, context.RequestAborted));
    }

    private static async Task DownloadSkillAsync(HttpContext context)
    {
        var (accounts, skills, actor) = await AuthenticateAsync<GlobalSkills>(context);
        if (actor is null) return;
        if (!TryRoute(context, "name", out var name) || !AssetIdPattern().IsMatch(name))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid global Skill.");
            return;
        }
        var archive = await skills.DownloadAsync(
            actor.Id, name, context.RequestAborted);
        if (archive is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Global Skill not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.skill.download", name, "success",
            context.RequestAborted);
        await ApiSupport.SendBytesAsync(
            context, archive, "application/zip",
            $"attachment; filename=\"{name}.zip\"");
    }

    private static async Task InstallSkillAsync(HttpContext context)
    {
        var (accounts, skills, actor) = await AuthenticateAsync<GlobalSkills>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalSkillInstallRequest>(context);
        if (!ok || input is null || !ValidArchive(input.Archive))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid global Skill ZIP.");
            return;
        }
        try
        {
            await skills.InstallAsync(actor.Id, input.Archive, context.RequestAborted);
            if (!await operations.SyncGlobalSkillsAsync(
                    actor.Id, null, context.RequestAborted))
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status502BadGateway,
                    "Global Skill synchronization failed.");
                return;
            }
            await accounts.AuditAsync(
                actor.Username, "account.skill.install", actor.Id.ToString("D"),
                "success", context.RequestAborted);
            await ApiSupport.JsonAsync(context, await skills.ResponseAsync(
                actor.Id,
                (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
                context.RequestAborted));
        }
        catch (Exception exception) when (
            exception is ArchiveException or AssetConflictException or InvalidOperationException)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, exception.Message);
        }
    }

    private static async Task RemoveSkillAsync(HttpContext context)
    {
        var (accounts, skills, actor) = await AuthenticateAsync<GlobalSkills>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalSkillRemoveRequest>(context);
        var name = input?.Name;
        if (!ok || input is null || name is null ||
            !AssetIdPattern().IsMatch(name))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid global Skill.");
            return;
        }
        if (!await operations.RemoveGlobalSkillAsync(
                actor.Id, name, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound, "Global Skill not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.skill.remove", input.Name, "success",
            context.RequestAborted);
        await ApiSupport.JsonAsync(context, await skills.ResponseAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task ListMcpsAsync(HttpContext context)
    {
        var (accounts, mcps, actor) = await AuthenticateAsync<GlobalMcps>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        await ApiSupport.JsonAsync(context, await mcps.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task DownloadMcpAsync(HttpContext context)
    {
        var (accounts, mcps, actor) = await AuthenticateAsync<GlobalMcps>(context);
        if (actor is null) return;
        if (!TryRoute(context, "id", out var id) || !AssetIdPattern().IsMatch(id))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global MCP package.");
            return;
        }
        var archive = await mcps.DownloadAsync(actor.Id, id, context.RequestAborted);
        if (archive is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Global MCP package not found.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.mcp.download", id, "success",
            context.RequestAborted);
        await ApiSupport.SendBytesAsync(
            context, archive, "application/zip",
            $"attachment; filename=\"{id}.zip\"");
    }

    private static async Task ConfigureMcpsAsync(HttpContext context)
    {
        var (accounts, mcps, actor) = await AuthenticateAsync<GlobalMcps>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalMcpsRequest>(context);
        if (!ok || input is null || !ValidAssetIds(input.Enabled, 100))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global MCP selection.");
            return;
        }
        try
        {
            await mcps.WriteAsync(actor.Id, input.Enabled, context.RequestAborted);
        }
        catch (AssetConflictException exception)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, exception.Message);
            return;
        }
        if (!await operations.SyncGlobalMcpsAsync(actor.Id, null, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Global MCP synchronization failed.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.mcp.configure", actor.Id.ToString("D"),
            "success", context.RequestAborted);
        await ApiSupport.JsonAsync(context, await mcps.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task InstallMcpAsync(HttpContext context)
    {
        var (accounts, mcps, actor) = await AuthenticateAsync<GlobalMcps>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalMcpInstallRequest>(context);
        if (!ok || input is null || !ValidArchive(input.Archive))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid global MCP ZIP.");
            return;
        }
        try
        {
            await mcps.InstallAsync(actor.Id, input.Archive, context.RequestAborted);
            if (!await operations.SyncGlobalMcpsAsync(
                    actor.Id, null, context.RequestAborted))
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status502BadGateway,
                    "Global MCP synchronization failed.");
                return;
            }
            await accounts.AuditAsync(
                actor.Username, "account.mcp.install", actor.Id.ToString("D"),
                "success", context.RequestAborted);
            await ApiSupport.JsonAsync(context, await mcps.ReadAsync(
                actor.Id,
                (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
                context.RequestAborted));
        }
        catch (Exception exception) when (
            exception is ArchiveException or AssetConflictException or InvalidOperationException)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, exception.Message);
        }
    }

    private static async Task RemoveMcpAsync(HttpContext context)
    {
        var (accounts, mcps, actor) = await AuthenticateAsync<GlobalMcps>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalMcpRemoveRequest>(context);
        var id = input?.Id;
        if (!ok || input is null || id is null || !AssetIdPattern().IsMatch(id))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global MCP package.");
            return;
        }
        if (!await mcps.RemoveAsync(actor.Id, id, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Global MCP package not found.");
            return;
        }
        if (!await operations.SyncGlobalMcpsAsync(actor.Id, null, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Global MCP synchronization failed.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.mcp.remove", input.Id, "success",
            context.RequestAborted);
        await ApiSupport.JsonAsync(context, await mcps.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task ListToolsAsync(HttpContext context)
    {
        var (accounts, tools, actor) = await AuthenticateAsync<GlobalTools>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        await ApiSupport.JsonAsync(context, await tools.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task DownloadToolAsync(HttpContext context)
    {
        var (accounts, tools, actor) = await AuthenticateAsync<GlobalTools>(context);
        if (actor is null) return;
        if (!TryRoute(context, "id", out var id) || !AssetIdPattern().IsMatch(id))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global Tool package.");
            return;
        }
        var archive = await tools.DownloadAsync(actor.Id, id, context.RequestAborted);
        if (archive is null)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Download is available for uploaded Tool ZIPs only.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.tool.download", id, "success",
            context.RequestAborted);
        await ApiSupport.SendBytesAsync(
            context, archive, "application/zip",
            $"attachment; filename=\"{id}.zip\"");
    }

    private static async Task ConfigureToolsAsync(HttpContext context)
    {
        var (accounts, tools, actor) = await AuthenticateAsync<GlobalTools>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalToolsRequest>(context);
        if (!ok || input is null || !ValidAssetIds(input.Enabled, 100))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global Tool selection.");
            return;
        }
        try
        {
            await tools.WriteAsync(actor.Id, input.Enabled, context.RequestAborted);
        }
        catch (AssetConflictException exception)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, exception.Message);
            return;
        }
        if (!await operations.SyncGlobalToolsAsync(actor.Id, null, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Global Tool synchronization failed.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.tool.configure", actor.Id.ToString("D"),
            "success", context.RequestAborted);
        await ApiSupport.JsonAsync(context, await tools.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task InstallToolAsync(HttpContext context)
    {
        var (accounts, tools, actor) = await AuthenticateAsync<GlobalTools>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var options = context.RequestServices.GetRequiredService<WebHarnessOptions>();
        // Spool the upload to a temp file instead of buffering it in RAM:
        // ToolMaxBytes defaults to 2 GiB, and ReadBodyAsync's
        // MemoryStream+ToArray would peak at ~2x the archive in the shared
        // API process. The byte[] below is a single copy for inspect/store.
        var tempPath = Path.Combine(
            Path.GetTempPath(), $"wh-tool-{Guid.NewGuid():N}.tmp");
        try
        {
            if (context.Request.ContentLength is { } length &&
                length > options.ToolMaxBytes)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status413PayloadTooLarge,
                    "Request body is too large.");
                return;
            }

            long total = 0;
            await using (var file = new FileStream(
                             tempPath,
                             FileMode.CreateNew,
                             FileAccess.Write,
                             FileShare.None,
                             81920,
                             useAsync: true))
            {
                var buffer = new byte[81920];
                while (true)
                {
                    var read = await context.Request.Body.ReadAsync(
                        buffer, context.RequestAborted);
                    if (read == 0) break;
                    total += read;
                    if (total > options.ToolMaxBytes)
                    {
                        await ApiSupport.ErrorAsync(
                            context, StatusCodes.Status413PayloadTooLarge,
                            "Request body is too large.");
                        return;
                    }

                    await file.WriteAsync(
                        buffer.AsMemory(0, read), context.RequestAborted);
                }
            }

            if (total == 0)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status400BadRequest,
                    "Invalid global Tool ZIP.");
                return;
            }

            var archive = await File.ReadAllBytesAsync(
                tempPath, context.RequestAborted);
            await tools.InstallAsync(actor.Id, archive, context.RequestAborted);
            if (!await operations.SyncGlobalToolsAsync(
                    actor.Id, null, context.RequestAborted))
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status502BadGateway,
                    "Global Tool synchronization failed.");
                return;
            }
            await accounts.AuditAsync(
                actor.Username, "account.tool.install", actor.Id.ToString("D"),
                "success", context.RequestAborted);
            await ApiSupport.JsonAsync(context, await tools.ReadAsync(
                actor.Id,
                (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
                context.RequestAborted));
        }
        catch (Exception exception) when (
            exception is ArchiveException or AssetConflictException or InvalidOperationException)
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest, exception.Message);
        }
        finally
        {
            try
            {
                File.Delete(tempPath);
            }
            catch (Exception cleanup) when (
                cleanup is IOException or UnauthorizedAccessException)
            {
                // Temp cleanup is best-effort.
            }
        }
    }

    private static async Task RemoveToolAsync(HttpContext context)
    {
        var (accounts, tools, actor) = await AuthenticateAsync<GlobalTools>(context);
        var workspaceSvc = context.RequestServices.GetRequiredService<WorkspaceService>();
        if (actor is null) return;
        var operations = context.RequestServices.GetRequiredService<WorkspaceOperations>();
        var (ok, input) = await ApiSupport.ReadJsonAsync<GlobalToolRemoveRequest>(context);
        var id = input?.Id;
        if (!ok || input is null || id is null || !AssetIdPattern().IsMatch(id))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid global Tool package.");
            return;
        }
        if (!await tools.RemoveAsync(actor.Id, id, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status404NotFound,
                "Global Tool package not found.");
            return;
        }
        if (!await operations.SyncGlobalToolsAsync(actor.Id, null, context.RequestAborted))
        {
            await ApiSupport.ErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "Global Tool synchronization failed.");
            return;
        }
        await accounts.AuditAsync(
            actor.Username, "account.tool.remove", input.Id, "success",
            context.RequestAborted);
        await ApiSupport.JsonAsync(context, await tools.ReadAsync(
            actor.Id,
            (await workspaceSvc.AccountWorkspacesAsync(actor.Id, context.RequestAborted)).Count,
            context.RequestAborted));
    }

    private static async Task<(
        AccountService Accounts,
        TService Service,
        Actor? Actor)> AuthenticateAsync<TService>(HttpContext context)
        where TService : notnull
    {
        var accounts = context.RequestServices.GetRequiredService<AccountService>();
        var service = context.RequestServices.GetRequiredService<TService>();
        var actor = await ApiSupport.AuthenticateAsync(context, accounts);
        return (accounts, service, actor);
    }

    private static bool TryRoute(HttpContext context, string name, out string value)
    {
        value = context.Request.RouteValues[name] as string ?? "";
        return value.Length > 0;
    }

    private static bool ValidArchive(string? archive) =>
        archive is { Length: >= 1 and <= ArchiveBase64Max } &&
        Base64Archive.IsValid(archive);

    private static bool ValidAssetIds(IReadOnlyList<string>? ids, int maximum) =>
        ids is not null && ids.Count <= maximum &&
        ids.All(id => AssetIdPattern().IsMatch(id));
}
