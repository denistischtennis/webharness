using System.Net.Sockets;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;
using WebHarness.Runtime;

var options = RuntimeOptions.FromEnvironment();
var builder = WebApplication.CreateSlimBuilder(args);
builder.Logging.ClearProviders();
if (string.Equals(
        Environment.GetEnvironmentVariable("WH_LOG_FORMAT"), "json",
        StringComparison.OrdinalIgnoreCase))
{
    builder.Logging.AddJsonConsole(options => options.IncludeScopes = true);
}
else
{
    builder.Logging.AddSimpleConsole(console =>
    {
        console.SingleLine = true;
        console.IncludeScopes = true;
    });
}

builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.WebHost.ConfigureKestrel(kestrel =>
{
    kestrel.AddServerHeader = false;
    kestrel.Limits.MaxRequestBodySize = 12 * 1024 * 1024;
    kestrel.ListenUnixSocket(options.SocketPath,
        listen => listen.Protocols = HttpProtocols.Http1);
});

var app = builder.Build();
app.Use(async (context, next) =>
{
    var requestId =
        context.Request.Headers.TryGetValue("X-Request-Id", out var incoming) &&
        incoming.Count == 1 && CorrelationContext.IsValid(incoming[0])
            ? incoming[0]!
            : Guid.NewGuid().ToString("N");
    using var correlation = CorrelationContext.Push(requestId);
    using var logScope = context.RequestServices
        .GetRequiredService<ILoggerFactory>()
        .CreateLogger("WebHarness.Runtime")
        .BeginScope(new RequestLogScope(requestId));
    try
    {
        await next(context);
    }
    catch (Exception exception) when (!context.Response.HasStarted)
    {
        var (status, message) = exception switch
        {
            WorkspaceConflictException conflict =>
                (StatusCodes.Status409Conflict, conflict.Message),
            SbxUnavailableException =>
                (StatusCodes.Status503ServiceUnavailable,
                    "The sandbox command is not available."),
            SbxCommandException =>
                (StatusCodes.Status502BadGateway,
                    "The sandbox command failed."),
            DockerUnavailableException =>
                (StatusCodes.Status503ServiceUnavailable,
                    "Docker is not available to the workspace runtime."),
            DockerCommandException =>
                (StatusCodes.Status502BadGateway,
                    "The Docker command failed."),
            Microsoft.AspNetCore.Http.BadHttpRequestException bad =>
                (bad.StatusCode, "The request could not be read."),
            _ => (StatusCodes.Status500InternalServerError,
                "Internal runtime error."),
        };
        if (status == StatusCodes.Status500InternalServerError)
        {
            RuntimeLog.Unhandled(
                context.RequestServices.GetRequiredService<ILoggerFactory>()
                    .CreateLogger("WebHarness.Runtime"),
                exception);
        }
        context.Response.Clear();
        context.Response.StatusCode = status;
        await context.Response.WriteAsJsonAsync(new { error = message });
    }
    catch (Exception) when (context.Response.HasStarted)
    {
        context.Abort();
    }
});

var registry = new WorkspaceRegistry(options.RegistrationsPath);
try
{
    var restored = registry.Load();
    if (restored > 0)
    {
        Console.WriteLine($"Restored {restored} workspace registrations from snapshot.");
    }
}
catch (Exception exception) when (
    exception is IOException or System.Text.Json.JsonException or
    InvalidOperationException or UnauthorizedAccessException)
{
    Console.Error.WriteLine(
        $"warning: could not load runtime registrations ({exception.Message}); starting empty");
}

var sandboxes = new SbxWorkspaceRuntime(
    options.Sbx, options.AllowDefaultEgress, registry);
using var containers = new DockerWorkspaceRuntime(options.Docker, registry);
var runtimeMetrics = new RuntimeMetrics();
using var manager = new RoutingWorkspaceRuntime(
    sandboxes, containers, registry, metrics: runtimeMetrics);
RuntimeEndpoints.MapRuntimeEndpoints(app, manager, options, runtimeMetrics);

await manager.VerifyAsync(CancellationToken.None);
await PrepareSocketAsync(options.SocketPath);
await app.StartAsync();
if (OperatingSystem.IsLinux())
{
    File.SetUnixFileMode(
        options.SocketPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
}
Console.WriteLine("Workspace runtime listening on its private socket.");
await app.WaitForShutdownAsync();
manager.Close();
try
{
    File.Delete(options.SocketPath);
}
catch (IOException)
{
    // The socket is already gone.
}
return;

static async Task PrepareSocketAsync(string path)
{
    var directory = Path.GetDirectoryName(path);
    if (!string.IsNullOrEmpty(directory) && !Directory.Exists(directory))
    {
        Directory.CreateDirectory(directory);
        if (OperatingSystem.IsLinux())
        {
            // The socket is 0600, but a world-traversable directory would still
            // let other local users probe/connect attempts; TS created it 0700.
            File.SetUnixFileMode(
                directory,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }
    if (!Path.Exists(path)) return;

    string kind;
    try
    {
        var result = await CommandRunner.CaptureAsync(
            "stat",
            ["-c", "%F", path],
            null,
            TimeSpan.FromSeconds(5),
            CommandKind.Generic,
            CancellationToken.None);
        kind = Encoding.UTF8.GetString(result.Stdout).Trim();
    }
    catch (Exception exception) when (
        exception is CommandUnavailableException or CommandFailedException)
    {
        throw new InvalidOperationException(
            "WH_RUNTIME_SOCKET must name a Unix-domain socket.", exception);
    }
    if (kind != "socket")
    {
        throw new InvalidOperationException(
            "WH_RUNTIME_SOCKET must name a Unix-domain socket.");
    }
    if (await ProbesAsync(path))
    {
        throw new InvalidOperationException(
            "Another runtime is already listening on WH_RUNTIME_SOCKET.");
    }
    File.Delete(path);
}

static async Task<bool> ProbesAsync(string path)
{
    using var socket = new Socket(
        AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
    try
    {
        await socket.ConnectAsync(
            new UnixDomainSocketEndPoint(path), timeout.Token);
        return true;
    }
    catch (Exception exception) when (
        exception is SocketException or OperationCanceledException)
    {
        // Refused/timeout: no live listener (a backlog-full stale socket also
        // lands here instead of hanging startup forever).
        return false;
    }
}
