using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;

namespace WebHarness.Runtime;

internal static partial class RuntimeEndpoints
{
    private const int MaxBridgeHeader = 8 * 1024;
    private static readonly TimeSpan BridgeIdleTimeout = TimeSpan.FromMinutes(5);
    private static readonly Guid BridgeSession =
        Guid.Parse("00000000-0000-4000-8000-000000000000");
    private static readonly HashSet<string> StreamRoutes =
    [
        "events",
        "file-events",
        "terminal-events",
    ];
    private static readonly HashSet<string> LongActions =
    [
        "custom-skill-install",
        "custom-skill-remove",
        "extensions-test",
        "extensions-update",
        "extensions-upgrade",
        "extensions-rollback",
        "global-mcps-sync",
        "global-tools-sync",
        "tasks-run",
    ];
    private static readonly HashSet<string> Harnesses = ["omp", "grok"];

    // Routes whose schema is z.object({}).strict(); only these may omit a body
    // (cancel requires {id}, so it is deliberately not in this set).
    private static readonly HashSet<string> EmptyBodyRoutes =
    [
        "stop", "reconnect", "git-status", "terminal-open", "terminal-close",
        "extensions-test", "extensions-upgrade", "extensions-rollback",
    ];
    private static readonly JsonDocumentOptions JsonOptions = new()
    {
        AllowTrailingCommas = false,
        CommentHandling = JsonCommentHandling.Disallow,
        MaxDepth = 64,
    };

    private static readonly (string Route, string Method)[] ChatRoutes =
    [
        ("session", "GET"),
        ("events", "GET"),
        ("activity", "GET"),
        ("prompt", "POST"),
        ("steer", "POST"),
        ("permission", "POST"),
        ("cancel", "POST"),
        ("stop", "POST"),
        ("subagent", "POST"),
        ("reconnect", "POST"),
        ("config", "POST"),
        ("delete", "POST"),
        ("create", "POST"),
        ("history", "POST"),
        ("search-files", "POST"),
    ];

    private static readonly (string Route, string Method)[] WorkspaceRoutes =
    [
        ("file-events", "GET"),
        ("settings", "GET"),
        ("extensions", "GET"),
        ("extensions-test", "POST"),
        ("extensions-update", "POST"),
        ("custom-skill-install", "POST"),
        ("custom-skill-remove", "POST"),
        ("global-mcps-sync", "POST"),
        ("global-tools-sync", "POST"),
        ("extensions-upgrade-preview", "GET"),
        ("activity", "GET"),
        ("tasks", "GET"),
        ("tasks-run", "POST"),
        ("extensions-upgrade", "POST"),
        ("extensions-rollback", "POST"),
        ("setting", "POST"),
        ("tree", "POST"),
        ("mkdir", "POST"),
        ("upload", "POST"),
        ("file", "POST"),
        ("download", "POST"),
        ("git-status", "POST"),
        ("git-diff", "POST"),
    ];

    private static readonly (string Route, string Method)[] TerminalRoutes =
    [
        ("terminal-open", "POST"),
        ("terminal-events", "GET"),
        ("terminal-input", "POST"),
        ("terminal-resize", "POST"),
        ("terminal-close", "POST"),
    ];

    public static void MapRuntimeEndpoints(
        WebApplication app,
        IWorkspaceRuntime manager,
        RuntimeOptions options,
        RuntimeMetrics metrics)
    {
        app.MapGet("/healthz", () => Results.Text("ok"));
        app.MapGet("/metrics", () => Results.Json(metrics.Snapshot()));
        app.MapGet(
            "/version",
            () => Results.Json(new { version = BuildInfo.Version }));
        app.MapGet(
            "/api/workspaces/{id}",
            context => WorkspaceStateAsync(context, manager));
        app.MapGet(
            "/api/workspaces/{id}/diagnostic",
            context => DiagnosticAsync(context, manager));
        app.MapGet(
            "/api/workspaces/{id}/runner-diagnostic",
            context => RunnerDiagnosticAsync(context, manager));
        app.MapGet(
            "/api/workspaces/{id}/busy",
            context => BusyAsync(context, manager));
        app.MapGet(
            "/api/workspaces/{id}/migrate/plan",
            context => MigrationPlanAsync(context, manager));
        app.MapPost(
            "/api/workspaces/{id}/migrate",
            context => MigrateAsync(context, manager));
        app.MapPost(
            "/api/workspaces/register",
            context => RegisterAsync(context, manager));
        app.MapPost(
            "/api/workspaces/{id}/stop",
            context => StopAsync(context, manager));
        app.MapPost(
            "/api/workspaces/{id}/delete",
            context => DeleteAsync(context, manager));

        foreach (var (route, method) in ChatRoutes)
        {
            var path = $"/api/workspaces/{{id}}/sessions/{{sessionId}}/{route}";
            app.MapMethods(
                path,
                [method],
                context => ChatAsync(
                    context, manager, route, method, sessionFromRoute: true,
                    terminalId: null));
        }
        foreach (var (route, method) in WorkspaceRoutes)
        {
            var bodyLimit = BodyLimitFor(route, options);
            app.MapMethods(
                $"/api/workspaces/{{id}}/{route}",
                [method],
                context =>
                {
                    ApplyBodyLimit(context, bodyLimit);
                    return ChatAsync(
                        context, manager, route, method, sessionFromRoute: false,
                        terminalId: null);
                });
        }
        foreach (var (route, method) in TerminalRoutes)
        {
            var path = route == "terminal-open"
                ? "/api/workspaces/{id}/terminals"
                : $"/api/workspaces/{{id}}/terminals/{{terminalId}}/" +
                    route["terminal-".Length..];
            app.MapMethods(
                path,
                [method],
                context => ChatAsync(
                    context, manager, route, method, sessionFromRoute: false,
                    terminalId: route == "terminal-open" ? null : "{terminalId}"));
        }
    }

    // Kestrel keeps the server default of 12 MiB; only the POST routes whose
    // JSON bodies carry base64 payloads need a per-request override.
    // global-tools-sync is metadata-only (archives are read from disk by the
    // runner), so its cap is a few MiB regardless of the archive size limit;
    // without this, a chunked sync body could buffer multiple GiB here.
    private static long? BodyLimitFor(string route, RuntimeOptions options) =>
        route switch
        {
            "upload" => Limits.WorkspaceUploadBodyLimit,
            "global-tools-sync" => Limits.ToolSyncMetadataBodyLimit,
            _ => null,
        };

    private static void ApplyBodyLimit(HttpContext context, long? limit)
    {
        if (limit is null) return;
        var feature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (feature is null || feature.IsReadOnly) return;
        feature.MaxRequestBodySize = limit.Value;
    }

    private static async Task WorkspaceStateAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        var status = await manager.StatusAsync(id.Value, context.RequestAborted);
        await WriteJsonAsync(
            context,
            StatusCodes.Status200OK,
            new { status = StatusName(status) });
    }

    private static async Task DiagnosticAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        var diagnostic = await manager.DiagnosticAsync(
            id.Value, context.RequestAborted);
        await WriteJsonAsync(
            context,
            StatusCodes.Status200OK,
            new
            {
                status = StatusName(diagnostic.Status),
                runner = RunnerName(diagnostic.Runner),
                image = diagnostic.Image,
                baseImage = diagnostic.BaseImage,
                harness = diagnostic.Harness,
            });
    }

    private static async Task RunnerDiagnosticAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        if (await manager.StatusAsync(id.Value, context.RequestAborted) !=
            WorkspaceStatus.Running)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status409Conflict, "Workspace is stopped.");
            return;
        }
        await ChatAsync(
            context, manager, "diagnostic", "GET", sessionFromRoute: false,
            terminalId: null, workspaceId: id);
    }

    private static async Task BusyAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        var busy = await manager.StatusAsync(id.Value, context.RequestAborted) ==
                   WorkspaceStatus.Running &&
                   await manager.RunnerBusyAsync(
                       id.Value, context.RequestAborted);
        await WriteJsonAsync(
            context, StatusCodes.Status200OK, new { busy });
    }

    private static async Task MigrationPlanAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        var plan = await manager.PlanMigrationAsync(id.Value, context.RequestAborted);
        await WriteJsonAsync(context, StatusCodes.Status200OK, plan);
    }

    private static async Task MigrateAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        MigrationRequest? input;
        try
        {
            using var document = await JsonDocument.ParseAsync(
                context.Request.Body, JsonOptions, context.RequestAborted);
            var root = document.RootElement;
            input = null;
            if (root.ValueKind == JsonValueKind.Object)
            {
                string? target = null;
                var valid = true;
                foreach (var property in root.EnumerateObject())
                {
                    if (property.Name != "targetIsolation")
                    {
                        valid = false;
                        break;
                    }

                    if (property.Value.ValueKind == JsonValueKind.String)
                    {
                        target = property.Value.GetString();
                    }
                    else if (property.Value.ValueKind != JsonValueKind.Null)
                    {
                        valid = false;
                        break;
                    }
                }

                if (valid)
                {
                    input = new MigrationRequest(target);
                }
            }
        }
        catch (Exception exception) when (
            exception is JsonException or FormatException)
        {
            input = null;
        }

        if (input is null)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status400BadRequest, "Invalid migration request.");
            return;
        }

        await manager.MigrateAsync(id.Value, input, context.RequestAborted);
        await WriteJsonAsync(context, StatusCodes.Status200OK, new { migrated = true });
    }

    private static async Task RegisterAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        WorkspaceRegistration? input;
        try
        {
            input = await ReadRegistrationAsync(context);
        }
        catch (Exception exception) when (
            exception is JsonException or FormatException)
        {
            input = null;
        }
        if (input is null)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace registration.");
            return;
        }
        await manager.RegisterAsync(input, context.RequestAborted);
        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }

    private static async Task StopAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        await manager.StopAsync(id.Value, context.RequestAborted);
        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }

    private static async Task DeleteAsync(
        HttpContext context,
        IWorkspaceRuntime manager)
    {
        var id = await RouteIdAsync(context);
        if (id is null) return;
        await manager.DeleteAsync(id.Value, context.RequestAborted);
        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }
}
