using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Contracts;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Security;
using WebHarness.ModelGateway;

var builder = WebApplication.CreateBuilder(args);
builder.Configuration.AddEnvironmentVariables();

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
    await models.ResetReservationsAsync(CancellationToken.None);
}

app.MapGet("/healthz", () => Results.Text("ok"));
app.MapGet("/version", () => Results.Json(new { version = BuildInfo.Version }));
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
