using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Security;
using WebHarness.ModelGateway;

var builder = WebApplication.CreateBuilder(args);
builder.Configuration.AddEnvironmentVariables();
builder.Logging.ClearProviders();
if (string.Equals(
        Environment.GetEnvironmentVariable("WH_LOG_FORMAT"), "json",
        StringComparison.OrdinalIgnoreCase))
{
    builder.Logging.AddJsonConsole(options => options.IncludeScopes = true);
}
else
{
    builder.Logging.AddSimpleConsole(options => options.IncludeScopes = true);
}

var options = WebHarnessOptions.FromConfiguration(builder.Configuration);
// Fail before listening, exactly as the Node entry point did.
ModelAccountsService.ValidateSecret(options.GatewaySecret);
if (options.GatewaySecretPrevious.Length > 0)
{
    ModelAccountsService.ValidateSecret(
        options.GatewaySecretPrevious, "WH_GATEWAY_SECRET_PREVIOUS");
}
var gateway = await GatewayConfigLoader.LoadAsync(
    options.ModelsFile, CancellationToken.None);

builder.Services.AddSingleton(options);
builder.Services.AddSingleton(gateway);
builder.Services.AddSingleton<GatewayMetrics>();
builder.Services.AddSingleton<ISecretBox>(new AesGcmSecretBox(options.CredentialKey));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddScoped<ModelAccountsService>();
builder.Services.AddWebHarnessData(options);
builder.Services.AddHttpClient(GatewayEndpoints.ClientName, client =>
{
    client.Timeout = Timeout.InfiniteTimeSpan;
})
    // A redirect could bounce the provider key/body to a third party; providers
    // do not legitimately redirect API calls.
    .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
    });
builder.WebHost.ConfigureKestrel(server =>
    server.Limits.MaxRequestBodySize = GatewayEndpoints.BodyLimit);
builder.WebHost.UseUrls($"http://{options.ModelGatewayHost}:{options.ModelGatewayPort}");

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
        .CreateLogger("WebHarness.ModelGateway")
        .BeginScope(new RequestLogScope(requestId));
    await next();
});

// Any escaping failure keeps the documented error envelope instead of an empty 500.
app.Use(async (context, next) =>
{
    try
    {
        await next(context);
    }
    catch (BadHttpRequestException badRequest) when (!context.Response.HasStarted)
    {
        context.Response.StatusCode = badRequest.StatusCode;
        await context.Response.WriteAsJsonAsync(new
        {
            error = new
            {
                message = badRequest.StatusCode == StatusCodes.Status413PayloadTooLarge
                    ? "Request body is too large."
                    : "The request could not be read.",
                type = "workspace_harness",
            },
        });
    }
    catch (Exception) when (!context.Response.HasStarted)
    {
        context.Response.StatusCode = StatusCodes.Status500InternalServerError;
        await context.Response.WriteAsJsonAsync(new
        {
            error = new
            {
                message = "The model gateway could not serve the request.",
                type = "workspace_harness",
            },
        });
    }
});

await using (var scope = app.Services.CreateAsyncScope())
{
    var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
    await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
    // A gateway-only restart must not strand reservations taken before it died.
    var models = scope.ServiceProvider.GetRequiredService<ModelAccountsService>();
    var resetCount = await models.ResetReservationsAsync(CancellationToken.None);
    scope.ServiceProvider.GetRequiredService<GatewayMetrics>()
        .RecordReservationsReset(resetCount);
}

app.MapGet("/healthz", () => Results.Text("ok"));
app.MapGet("/version", () => Results.Json(new { version = BuildInfo.Version }));
app.MapGet("/metrics", (HttpContext context, GatewayMetrics metrics) =>
{
    // Loopback-only: workspace networks reach the gateway by LAN address and
    // must not read operational counters. Null remote address is the
    // in-process test host, treated as loopback.
    var remote = context.Connection.RemoteIpAddress;
    if (remote is not null && !IPAddress.IsLoopback(remote))
    {
        return Results.NotFound();
    }

    return Results.Json(metrics.Snapshot());
});
app.MapGet("/readyz", async (WebHarnessDbContext db, CancellationToken cancellationToken) =>
{
    var database = false;
    try
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(2));
        database = await db.Database.CanConnectAsync(deadline.Token);
    }
    catch (Exception exception) when (
        exception is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
    {
        database = false;
    }

    var catalog = gateway.Providers.Count > 0;
    var ready = database && catalog;
    var payload = new { status = ready ? "ready" : "not_ready", database, gatewayCatalog = catalog };
    return ready
        ? Results.Json(payload)
        : Results.Json(payload, statusCode: StatusCodes.Status503ServiceUnavailable);
});
app.MapGatewayEndpoints();

await app.RunAsync();
