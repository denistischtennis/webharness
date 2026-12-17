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
    private static long? BodyLimitFor(string route, RuntimeOptions options) =>
        route switch
        {
            "global-tools-sync" =>
                Base64Length(options.ToolMaxBytes) + Limits.ToolSyncBodyLimitPadding,
            "upload" => Limits.WorkspaceUploadBodyLimit,
            _ => null,
        };

    private static long Base64Length(long bytes) => ((bytes + 2) / 3) * 4;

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

    private static async Task ChatAsync(
        HttpContext context,
        IWorkspaceRuntime manager,
        string route,
        string method,
        bool sessionFromRoute,
        string? terminalId,
        Guid? workspaceId = null)
    {
        var id = workspaceId ?? await RouteIdAsync(context);
        if (id is null) return;
        Guid sessionId;
        if (sessionFromRoute)
        {
            if (!Guid.TryParse(
                    context.Request.RouteValues["sessionId"] as string,
                    out sessionId))
            {
                await WriteErrorAsync(
                    context, StatusCodes.Status400BadRequest,
                    "Invalid workspace ID.");
                return;
            }
        }
        else
        {
            sessionId = BridgeSession;
        }
        var resolvedTerminalId = terminalId == "{terminalId}"
            ? context.Request.RouteValues["terminalId"] as string
            : null;
        if (terminalId == "{terminalId}" &&
            (!Guid.TryParse(resolvedTerminalId, out _)))
        {
            await WriteErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid workspace ID.");
            return;
        }

        var input = method == "POST" ? await ReadJsonBodyAsync(context, route) : "{}";
        if (input is null)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status400BadRequest,
                "Invalid chat action.");
            return;
        }

        var passive = route is "events" or "file-events" or "activity" or "file";
        if (!passive) manager.Touch(id.Value);
        if (passive && await manager.StatusAsync(
                id.Value, context.RequestAborted) != WorkspaceStatus.Running)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status409Conflict,
                "Workspace stopped while idle.");
            return;
        }
        if (route == "stop" && await manager.StatusAsync(
                id.Value, context.RequestAborted) != WorkspaceStatus.Running)
        {
            context.Response.StatusCode = StatusCodes.Status204NoContent;
            return;
        }

        if (route is "session" or "prompt" or "steer" or "stop" or "delete" or
            "history" or "subagent")
        {
            await manager.StartAsync(id.Value, context.RequestAborted);
            await manager.WaitUntilReadyAsync(
                id.Value, sessionId, context.RequestAborted);
        }
        else if (route == "events")
        {
            await manager.WaitUntilReadyAsync(
                id.Value, sessionId, context.RequestAborted);
        }
        else if (route is "file-events" or "activity" or "file")
        {
            await manager.WaitUntilRunnerReadyAsync(
                id.Value, context.RequestAborted);
        }
        else if (route is "settings" or "setting" or "extensions" or
            "extensions-test" or "extensions-update" or "custom-skill-install" or
            "custom-skill-remove" or "global-mcps-sync" or "global-tools-sync" or
            "diagnostic" or "tasks" or "tasks-run" or "extensions-upgrade" or
            "extensions-upgrade-preview" or "extensions-rollback" or "tree" or
            "mkdir" or "upload" or "create" or "search-files" or "download" or
            "git-status" or "git-diff" ||
            route.StartsWith("terminal-", StringComparison.Ordinal))
        {
            await manager.StartAsync(id.Value, context.RequestAborted);
            await manager.WaitUntilRunnerReadyAsync(
                id.Value, context.RequestAborted);
        }
        // permission/cancel/reconnect/config deliberately do not start (or wake)
        // a stopped workspace; they fall through to RequireRunningAsync (409).

        var handle = await manager.RequireRunningAsync(
            id.Value, context.RequestAborted);
        if (context.Response.HasStarted || context.RequestAborted.IsCancellationRequested)
            return;

        var arguments = new List<string>
        {
            "node",
            "--experimental-strip-types",
            RuntimePaths.Bridge,
            method,
            route,
            id.Value.ToString("D"),
            sessionId.ToString("D"),
        };
        if (resolvedTerminalId is not null) arguments.Add(resolvedTerminalId);

        Process? child = null;
        var passiveConnection = manager.Connect(id.Value, passive);
        try
        {
            try
            {
                child = manager.ExecStream(handle, arguments);
            }
            catch (Exception exception) when (
                exception is SbxUnavailableException or
                    DockerUnavailableException or CommandUnavailableException)
            {
                await WriteErrorAsync(
                    context, StatusCodes.Status502BadGateway,
                    "Could not open a workspace runner connection.");
                return;
            }

            await ProxyBridgeAsync(
                context, child, input, route, LongActions.Contains(route));
        }
        finally
        {
            if (child is not null)
            {
                try
                {
                    CommandRunner.Kill(child);
                }
                finally
                {
                    child.Dispose();
                }
            }
            passiveConnection.Dispose();
            if (!passive) manager.Touch(id.Value);
        }
    }

    private static async Task ProxyBridgeAsync(
        HttpContext context,
        Process child,
        string input,
        string route,
        bool longAction)
    {
        var stderr = DrainAsync(child.StandardError.BaseStream);
        try
        {
            await child.StandardInput.WriteAsync(
                input.AsMemory(), context.RequestAborted);
            await child.StandardInput.WriteAsync(
                "\n".AsMemory(), context.RequestAborted);
            await child.StandardInput.FlushAsync(context.RequestAborted);
        }
        catch (IOException)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "The workspace runner failed to respond.");
            return;
        }

        using var headerDeadline = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted);
        headerDeadline.CancelAfter(
            TimeSpan.FromSeconds(longAction ? 300 : 15));

        var buffer = new byte[16 * 1024];
        var header = new MemoryStream();
        byte[]? pending = null;
        var newline = -1;
        try
        {
            while (newline < 0)
            {
                var read = await child.StandardOutput.BaseStream.ReadAsync(
                    buffer, headerDeadline.Token);
                if (read == 0) break;
                newline = Array.IndexOf(buffer, (byte)'\n', 0, read);
                if (newline < 0)
                {
                    if (header.Length + read > MaxBridgeHeader) break;
                    header.Write(buffer, 0, read);
                }
                else
                {
                    if (header.Length + newline > MaxBridgeHeader) break;
                    header.Write(buffer, 0, newline);
                    pending = buffer.AsSpan(newline + 1, read - newline - 1)
                        .ToArray();
                }
            }
        }
        catch (OperationCanceledException) when (
            !context.RequestAborted.IsCancellationRequested)
        {
            newline = -1;
        }
        catch (IOException)
        {
            newline = -1;
        }

        BridgeHead? head = null;
        if (newline >= 0)
        {
            try
            {
                head = ParseHead(header.ToArray());
            }
            catch (JsonException)
            {
                head = null;
            }
        }
        if (head is null)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "The workspace runner failed to respond.");
            return;
        }
        if (head.Status == StatusCodes.Status200OK &&
            StreamRoutes.Contains(route) && !head.Streamed)
        {
            await WriteErrorAsync(
                context, StatusCodes.Status502BadGateway,
                "The workspace runner failed to respond.");
            return;
        }

        context.Response.StatusCode = head.Status;
        context.Response.ContentType = head.ContentType ??
            (head.Streamed && StreamRoutes.Contains(route)
                ? "text/event-stream"
                : "application/json");
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers.ContentSecurityPolicy = "sandbox";
        context.Response.Headers["X-Content-Type-Options"] = "nosniff";
        if (head.ContentLength is { } length)
            context.Response.ContentLength = length;
        if (head.ContentDisposition is { } disposition)
            context.Response.Headers.ContentDisposition = disposition;
        await context.Response.StartAsync(context.RequestAborted);

        var streamed = head.Streamed && StreamRoutes.Contains(route);
        if (pending is { Length: > 0 })
        {
            await context.Response.Body.WriteAsync(
                pending, context.RequestAborted);
            if (streamed) await context.Response.Body.FlushAsync(
                context.RequestAborted);
        }
        while (true)
        {
            int read;
            try
            {
                read = await child.StandardOutput.BaseStream.ReadAsync(
                    buffer, context.RequestAborted);
            }
            catch (Exception exception) when (
                exception is OperationCanceledException or IOException)
            {
                break;
            }
            if (read == 0) break;
            await context.Response.Body.WriteAsync(
                buffer.AsMemory(0, read), context.RequestAborted);
            if (streamed)
                await context.Response.Body.FlushAsync(context.RequestAborted);
        }
        await context.Response.Body.FlushAsync(context.RequestAborted);
        await Task.WhenAny(stderr, Task.Delay(1_000, CancellationToken.None));
    }

    private static async Task DrainAsync(Stream stream)
    {
        try
        {
            await stream.CopyToAsync(Stream.Null);
        }
        catch (Exception exception) when (
            exception is IOException or ObjectDisposedException)
        {
            // The child exited while its error pipe was being drained.
        }
    }

    private static BridgeHead? ParseHead(byte[] json)
    {
        using var document = JsonDocument.Parse(json, JsonOptions);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("status", out var status) ||
            status.ValueKind != JsonValueKind.Number ||
            !status.TryGetInt32(out var code) || code is < 200 or > 599 ||
            !root.TryGetProperty("streamed", out var streamed) ||
            streamed.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return null;
        }
        long? contentLength = null;
        if (root.TryGetProperty("contentLength", out var length))
        {
            if (length.ValueKind == JsonValueKind.String &&
                long.TryParse(
                    length.GetString(), NumberStyles.None,
                    CultureInfo.InvariantCulture, out var parsed))
            {
                contentLength = parsed;
            }
            else if (length.ValueKind == JsonValueKind.Number &&
                     length.TryGetInt64(out parsed))
            {
                contentLength = parsed;
            }
        }
        return new BridgeHead(
            code,
            streamed.GetBoolean(),
            OptionalString(root, "contentType"),
            contentLength,
            OptionalString(root, "contentDisposition"));
    }

    private static string? OptionalString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) &&
        value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static async Task<string?> ReadJsonBodyAsync(HttpContext context, string route)
    {
        JsonDocument document;
        try
        {
            if (context.Request.ContentLength == 0)
            {
                return EmptyBodyRoutes.Contains(route) ? "{}" : null;
            }
            if (context.Request.ContentLength is null)
            {
                // Chunked transfer has no ContentLength; read the (Kestrel-capped)
                // body instead of mistaking real JSON for an empty body.
                using var buffer = new MemoryStream();
                await context.Request.Body.CopyToAsync(buffer, context.RequestAborted);
                if (buffer.Length == 0)
                    return EmptyBodyRoutes.Contains(route) ? "{}" : null;
                document = JsonDocument.Parse(buffer.ToArray(), JsonOptions);
            }
            else
            {
                document = await JsonDocument.ParseAsync(
                    context.Request.Body, JsonOptions,
                    context.RequestAborted);
            }
        }
        catch (JsonException)
        {
            return null;
        }
        using (document)
        {
            // Restore the pre-port per-route schemas: an invalid body is a cheap
            // 400 here, before any workspace is touched or started. The runner
            // still re-validates; this is the boundary the TS runtime enforced.
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !ChatBodyValidator.ValidatePostBody(route, root))
            {
                return null;
            }
            return JsonSerializer.Serialize(root);
        }
    }


    private static async Task<WorkspaceRegistration?> ReadRegistrationAsync(
        HttpContext context)
    {
        using var document = await JsonDocument.ParseAsync(
            context.Request.Body, JsonOptions, context.RequestAborted);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return null;

        var allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            "id", "harness", "isolation", "autoStop", "accountId", "ports",
            "vpnEnabled", "vpnConfig", "vpnAuth",
        };
        foreach (var property in root.EnumerateObject())
        {
            if (!allowed.Contains(property.Name)) return null;
        }
        if (!root.TryGetProperty("id", out var idValue) ||
            idValue.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(idValue.GetString(), out var id) ||
            id == Guid.Empty)
        {
            return null;
        }
        var harness = OptionalString(root, "harness");
        if (harness is null || !Harnesses.Contains(harness)) return null;
        var isolation = "sandbox";
        if (root.TryGetProperty("isolation", out var isolationValue))
        {
            if (isolationValue.ValueKind != JsonValueKind.String) return null;
            isolation = isolationValue.GetString() ?? "";
        }
        if (isolation is not ("sandbox" or "container")) return null;
        if (!root.TryGetProperty("autoStop", out var autoStopValue) ||
            autoStopValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return null;
        }
        if (!root.TryGetProperty("accountId", out var accountValue) ||
            accountValue.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(accountValue.GetString(), out var accountId) ||
            accountId == Guid.Empty)
        {
            return null;
        }
        var ports = new List<string>();
        if (root.TryGetProperty("ports", out var portsValue))
        {
            if (portsValue.ValueKind != JsonValueKind.Array ||
                portsValue.GetArrayLength() > 8)
            {
                return null;
            }
            foreach (var port in portsValue.EnumerateArray())
            {
                var portText = port.ValueKind == JsonValueKind.String
                    ? port.GetString() ?? ""
                    : "";
                if (!PortPattern().IsMatch(portText) ||
                    portText.Split(':', '/').Any(part =>
                        part is not ("tcp" or "udp") &&
                        (!int.TryParse(part, out var number) || number > 65_535)))
                {
                    return null;
                }
                ports.Add(portText);
            }
        }
        var vpnEnabled = false;
        if (root.TryGetProperty("vpnEnabled", out var vpnValue))
        {
            if (vpnValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return null;
            vpnEnabled = vpnValue.GetBoolean();
        }
        if ((root.TryGetProperty("vpnConfig", out var vpnConfigValue) &&
                vpnConfigValue.ValueKind != JsonValueKind.String) ||
            (root.TryGetProperty("vpnAuth", out var vpnAuthValue) &&
                vpnAuthValue.ValueKind != JsonValueKind.String))
        {
            return null;
        }
        return new WorkspaceRegistration(
            id,
            harness,
            isolation,
            autoStopValue.GetBoolean(),
            accountId,
            ports,
            vpnEnabled,
            OptionalString(root, "vpnConfig") ?? "",
            OptionalString(root, "vpnAuth") ?? "");
    }

    private static async Task<Guid?> RouteIdAsync(HttpContext context)
    {
        if (Guid.TryParse(
                context.Request.RouteValues["id"] as string, out var id) &&
            id != Guid.Empty)
        {
            return id;
        }
        await WriteErrorAsync(
            context, StatusCodes.Status400BadRequest, "Invalid workspace ID.");
        return null;
    }

    private static Task WriteJsonAsync(
        HttpContext context,
        int status,
        object value)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(value, context.RequestAborted);
    }

    private static Task WriteErrorAsync(
        HttpContext context,
        int status,
        string message)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(
            new { error = message }, context.RequestAborted);
    }

    private static string StatusName(WorkspaceStatus status) =>
        status == WorkspaceStatus.Running ? "running" : "stopped";

    private static string RunnerName(RunnerStatus status) => status switch
    {
        RunnerStatus.Ok => "ok",
        RunnerStatus.Unavailable => "unavailable",
        _ => "stopped",
    };

    private sealed record BridgeHead(
        int Status,
        bool Streamed,
        string? ContentType,
        long? ContentLength,
        string? ContentDisposition);

    [GeneratedRegex(@"^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?$")]
    private static partial Regex PortPattern();
}
