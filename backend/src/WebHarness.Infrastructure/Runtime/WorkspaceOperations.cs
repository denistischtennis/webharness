using System.Text.Json;
using System.Text.Json.Nodes;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Assets;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Settings;

namespace WebHarness.Infrastructure.Runtime;

/// <summary>
/// Coordinates the host database, the model registry, and the workspace runtime
/// for operations that must keep all three in step.
/// </summary>
public sealed class WorkspaceOperations(
    WorkspaceService accounts,
    SettingsService accountSettings,
    ModelAccountsService models,
    RuntimeClient runtime,
    GlobalSkills skills,
    GlobalMcps mcps,
    GlobalTools tools)
{
    public async Task<bool> RegisterRuntimeAsync(
        RuntimeWorkspace workspace,
        CancellationToken cancellationToken)
    {
        await models.RegisterWorkspaceAsync(
            workspace.AccountId, workspace.Id, workspace.Harness, cancellationToken);
        var result = await runtime.CallJsonAsync(
            HttpMethod.Post,
            "/api/workspaces/register",
            workspace,
            cancellationToken);
        return result.Status == 204;
    }

    public async Task<bool> RegisterAsync(
        Actor actor,
        Guid workspaceId,
        bool requireReady,
        CancellationToken cancellationToken)
    {
        var workspace = await accounts.WorkspaceAsync(actor, workspaceId, cancellationToken);
        if (workspace is null) return false;
        if (requireReady && workspace.Provisioning.State != ProvisioningStates.Ready)
            return false;
        var runtimeWorkspace = await accounts.RuntimeWorkspaceAsync(
            actor, workspaceId, cancellationToken);
        return runtimeWorkspace is not null &&
            await RegisterRuntimeAsync(runtimeWorkspace, cancellationToken);
    }

    public async Task<bool> WorkspaceBusyAsync(
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var result = await runtime.CallJsonAsync(
            HttpMethod.Get,
            $"/api/workspaces/{workspaceId:D}/busy",
            null,
            cancellationToken);
        if (result.Status != 200 || result.Json is not { } payload) return true;
        return !payload.TryGetProperty("busy", out var busy) ||
            busy.ValueKind != JsonValueKind.False;
    }

    public async Task<JsonObject?> ReadAccountSettingsAsync(
        Guid accountId,
        string harness,
        CancellationToken cancellationToken)
    {
        var stored = await accountSettings.HarnessSettingsForAccountAsync(
            accountId, harness, cancellationToken);
        var cached = HarnessSettings.ParseCached(stored);
        if (cached is not null) return cached;

        var workspace = (await accounts.AccountWorkspacesAsync(accountId, cancellationToken))
            .FirstOrDefault(candidate => candidate.Harness == harness);
        if (workspace is null)
            return new JsonObject { ["groups"] = new JsonArray() };

        var result = await runtime.CallJsonAsync(
            HttpMethod.Get,
            $"/api/workspaces/{workspace.Id:D}/settings",
            null,
            cancellationToken);
        if (result.Status != 200 || result.Json is not { } payload) return null;
        var settings = HarnessSettings.ParseResponse(payload);
        if (settings is null) return null;
        await accountSettings.SaveHarnessSettingsForAccountAsync(
            accountId, harness, HarnessSettings.SerializeCached(settings),
            cancellationToken);
        return settings;
    }

    public async Task<bool> WriteSettingAsync(
        Guid workspaceId,
        string id,
        JsonElement value,
        CancellationToken cancellationToken)
    {
        var result = await runtime.CallJsonAsync(
            HttpMethod.Post,
            $"/api/workspaces/{workspaceId:D}/setting",
            new
            {
                id,
                value = JsonSerializer.SerializeToElement(value),
            },
            cancellationToken);
        return result.Status < 400;
    }

    public async Task<bool> SyncWorkspaceSettingsAsync(
        Guid accountId,
        string harness,
        Guid workspaceId,
        CancellationToken cancellationToken)
    {
        var stored = await accountSettings.HarnessSettingsForAccountAsync(
            accountId, harness, cancellationToken);
        var settings = HarnessSettings.ParseCached(stored);
        if (settings is null) return true;
        if (settings["groups"] is not JsonArray groups) return true;
        foreach (var group in groups)
        {
            if (group?["settings"] is not JsonArray entries) continue;
            foreach (var entry in entries)
            {
                if (entry is not JsonObject setting ||
                    setting["id"]?.GetValue<string>() is not { } id ||
                    setting["value"] is not { } value)
                {
                    continue;
                }
                var element = JsonSerializer.SerializeToElement(value);
                if (!await WriteSettingAsync(workspaceId, id, element, cancellationToken))
                    return false;
            }
        }
        return true;
    }

    public async Task<bool> SyncGlobalSkillsAsync(
        Guid accountId,
        Guid? workspaceId,
        CancellationToken cancellationToken)
    {
        var archives = await skills.CustomArchivesAsync(accountId, cancellationToken);
        var workspaces = await SelectedWorkspacesAsync(
            accountId, workspaceId, cancellationToken);
        foreach (var workspace in workspaces)
        {
            if (!await RegisterRuntimeAsync(workspace, cancellationToken)) return false;
            foreach (var archive in archives)
            {
                var installed = await runtime.CallJsonAsync(
                    HttpMethod.Post,
                    $"/api/workspaces/{workspace.Id:D}/custom-skill-install",
                    new { archive },
                    cancellationToken);
                if (installed.Status >= 400) return false;
            }
        }
        return true;
    }

    public async Task<bool> RemoveGlobalSkillAsync(
        Guid accountId,
        string name,
        CancellationToken cancellationToken)
    {
        foreach (var workspace in
                 await accounts.AccountWorkspacesAsync(accountId, cancellationToken))
        {
            if (!await RegisterRuntimeAsync(workspace, cancellationToken)) return false;
            var removed = await runtime.CallJsonAsync(
                HttpMethod.Post,
                $"/api/workspaces/{workspace.Id:D}/custom-skill-remove",
                new { id = $"custom:{name}" },
                cancellationToken);
            if (removed.Status >= 400) return false;
        }
        return await skills.RemoveAsync(accountId, name, cancellationToken);
    }

    public async Task<bool> SyncGlobalMcpsAsync(
        Guid accountId,
        Guid? workspaceId,
        CancellationToken cancellationToken)
    {
        var archives = (await mcps.EnabledPackagesAsync(accountId, cancellationToken))
            .Select(item => item.Archive)
            .ToList();
        foreach (var workspace in
                 await SelectedWorkspacesAsync(accountId, workspaceId, cancellationToken))
        {
            if (!await RegisterRuntimeAsync(workspace, cancellationToken)) return false;
            var synced = await runtime.CallJsonAsync(
                HttpMethod.Post,
                $"/api/workspaces/{workspace.Id:D}/global-mcps-sync",
                new { archives },
                cancellationToken);
            if (synced.Status != 204) return false;
        }
        return true;
    }

    public async Task<bool> SyncGlobalToolsAsync(
        Guid accountId,
        Guid? workspaceId,
        CancellationToken cancellationToken)
    {
        var packages = new JsonArray();
        foreach (var package in
                 await tools.EnabledPackagesAsync(accountId, cancellationToken))
        {
            var commands = new JsonArray();
            foreach (var command in package.Commands)
                commands.Add(new JsonObject { ["name"] = command.Name, ["path"] = command.Path });
            var entry = new JsonObject
            {
                ["id"] = package.Id,
                ["name"] = package.Name,
                ["description"] = package.Description,
                ["version"] = package.Version,
                ["commands"] = commands,
            };
            if (package.Setup is { Length: > 0 } setup)
                entry["setup"] = setup;
            packages.Add(entry);
        }

        foreach (var workspace in
                 await SelectedWorkspacesAsync(accountId, workspaceId, cancellationToken))
        {
            if (!await RegisterRuntimeAsync(workspace, cancellationToken)) return false;
            var synced = await runtime.CallJsonAsync(
                HttpMethod.Post,
                $"/api/workspaces/{workspace.Id:D}/global-tools-sync",
                new JsonObject { ["tools"] = packages.DeepClone() },
                cancellationToken,
                TimeSpan.FromMinutes(5));
            if (synced.Status != 204) return false;
        }
        return true;
    }

    public async Task ProvisionAsync(
        Guid accountId,
        Guid workspaceId,
        string harness,
        Func<string, Task> progress,
        CancellationToken cancellationToken)
    {
        await progress(ProvisioningPhases.Runtime);
        await skills.EnsureAsync(accountId, cancellationToken);
        var workspace = (await accounts.AccountWorkspacesAsync(accountId, cancellationToken))
            .FirstOrDefault(candidate => candidate.Id == workspaceId)
            ?? throw new InvalidOperationException(
                "Workspace runtime could not be initialized.");
        if (!await RegisterRuntimeAsync(workspace, cancellationToken))
            throw new InvalidOperationException(
                "Workspace runtime could not be initialized.");

        await progress(ProvisioningPhases.Settings);
        if (!await SyncWorkspaceSettingsAsync(
                accountId, harness, workspaceId, cancellationToken))
        {
            throw new InvalidOperationException(
                "Workspace defaults could not be initialized.");
        }

        await progress(ProvisioningPhases.Skills);
        if (!await SyncGlobalSkillsAsync(accountId, workspaceId, cancellationToken))
            throw new InvalidOperationException("Global Skills could not be installed.");

        await progress(ProvisioningPhases.Mcps);
        if (!await SyncGlobalMcpsAsync(accountId, workspaceId, cancellationToken))
            throw new InvalidOperationException("Global MCPs could not be installed.");

        await progress(ProvisioningPhases.Tools);
        if (!await SyncGlobalToolsAsync(accountId, workspaceId, cancellationToken))
            throw new InvalidOperationException("Global Tools could not be installed.");

        await progress(ProvisioningPhases.Ready);
    }

    private async Task<IReadOnlyList<RuntimeWorkspace>> SelectedWorkspacesAsync(
        Guid accountId,
        Guid? workspaceId,
        CancellationToken cancellationToken)
    {
        var workspaces = await accounts.AccountWorkspacesAsync(accountId, cancellationToken);
        return workspaceId is { } id
            ? workspaces.Where(workspace => workspace.Id == id).ToList()
            : workspaces;
    }
}
