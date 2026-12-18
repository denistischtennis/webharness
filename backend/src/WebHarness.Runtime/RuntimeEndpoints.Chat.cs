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
        // Idle deadline per read (reset on every chunk): a runner that emits
        // headers then stalls must not hold the bridge child, the connection,
        // and idle-stop indefinitely. Runner SSE routes heartbeat, so a
        // healthy stream never approaches this bound.
        using var idleDeadline = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted);
        idleDeadline.CancelAfter(BridgeIdleTimeout);
        while (true)
        {
            int read;
            try
            {
                read = await child.StandardOutput.BaseStream.ReadAsync(
                    buffer, idleDeadline.Token);
            }
            catch (Exception exception) when (
                exception is OperationCanceledException or IOException)
            {
                break;
            }
            if (read == 0) break;
            idleDeadline.CancelAfter(BridgeIdleTimeout);
            await context.Response.Body.WriteAsync(
                buffer.AsMemory(0, read), context.RequestAborted);
            if (streamed)
                await context.Response.Body.FlushAsync(context.RequestAborted);
        }
        await context.Response.Body.FlushAsync(context.RequestAborted);
        await Task.WhenAny(stderr, Task.Delay(1_000, CancellationToken.None));
    }
}
