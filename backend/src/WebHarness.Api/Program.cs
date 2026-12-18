using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.FileProviders;
using WebHarness.Contracts;
using WebHarness.Api;
using WebHarness.Api.Endpoints;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Assets;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Runtime;
using WebHarness.Infrastructure.Security;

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
options.ValidateStateDirectory();
// Validate the gateway credential before the catalog or the listener.
ModelAccountsService.ValidateSecret(options.GatewaySecret);
if (options.GatewaySecretPrevious.Length > 0)
{
    ModelAccountsService.ValidateSecret(
        options.GatewaySecretPrevious, "WH_GATEWAY_SECRET_PREVIOUS");
}
var gateway = await GatewayConfigLoader.LoadAsync(
    options.ModelsFile, CancellationToken.None);
var secretBox = new AesGcmSecretBox(options.CredentialKey);

builder.Services.AddSingleton(options);
builder.Services.AddSingleton(gateway);
builder.Services.AddSingleton<ISecretBox>(secretBox);
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<PasswordService>();
builder.Services.AddSingleton<ApiMetrics>();
builder.Services.AddSingleton<RuntimeClient>();
builder.Services.AddSingleton<LiveConnections>();
builder.Services.AddSingleton<LoginLimiter>();
builder.Services.AddSingleton<IFileStore>(_ => new LocalFileStore(options.StateDir));
builder.Services.AddSingleton<GlobalSkills>();
builder.Services.AddSingleton<GlobalMcps>();
builder.Services.AddSingleton<GlobalTools>();
builder.Services.AddSingleton<ProvisioningJobs>();
builder.Services.AddHostedService<ProvisioningWorker>();
builder.Services.AddScoped<AccountService>();
builder.Services.AddScoped<WorkspaceService>();
builder.Services.AddScoped<VpnService>();
builder.Services.AddScoped<SettingsService>();
builder.Services.AddScoped<ModelAccountsService>();
builder.Services.AddScoped<WorkspaceOperations>();
builder.Services.AddWebHarnessData(options);
builder.Services.AddOpenApi();
builder.WebHost.UseUrls($"http://{options.ApiHost}:{options.ApiPort}");

var app = builder.Build();

await using (var startupScope = app.Services.CreateAsyncScope())
{
    var services = startupScope.ServiceProvider;
    var db = services.GetRequiredService<WebHarnessDbContext>();
    await DatabaseMigrator.MigrateAsync(db, CancellationToken.None);
    var models = services.GetRequiredService<ModelAccountsService>();
    // NB: reservations are reset by the gateway at ITS startup only. Resetting
    // them here would zero reservations for requests the still-running
    // gateway has in flight, weakening budget admission until they settle.
    var orphaned = await models.ForgetOrphanedWorkspacesAsync(
        CancellationToken.None);
    if (orphaned > 0)
    {
        Console.Error.WriteLine(
            $"Removed {orphaned} orphaned model-workspace row(s) at startup.");
    }
    var workspaces = services.GetRequiredService<WorkspaceService>();
    var operations = services.GetRequiredService<WorkspaceOperations>();
    foreach (var workspace in await workspaces.RuntimeWorkspacesAsync(CancellationToken.None))
    {
        if (!await operations.RegisterRuntimeAsync(workspace, CancellationToken.None))
        {
            throw new InvalidOperationException(
                $"Workspace {workspace.Id} could not be registered with the runtime.");
        }
    }
    // Workspaces a previous process left mid-provisioning are re-enqueued rather
    // than stranded in the provisioning state forever.
    var jobs = services.GetRequiredService<ProvisioningJobs>();
    foreach (var workspace in await workspaces.ProvisioningWorkspacesAsync(CancellationToken.None))
    {
        await jobs.EnqueueAsync(
            new ProvisioningJob(workspace.Id, workspace.AccountId, workspace.Harness),
            CancellationToken.None);
    }
}

// Correlation: adopt a valid incoming X-Request-Id or mint one, echo it on
// the response, count the request, and scope every log line of this request
// (and downstream runtime calls) with it.
var apiMetrics = app.Services.GetRequiredService<ApiMetrics>();
var requestLoggerFactory = app.Services.GetRequiredService<ILoggerFactory>();
app.Use(async (context, next) =>
{
    var requestId =
        context.Request.Headers.TryGetValue("X-Request-Id", out var incoming) &&
        incoming.Count == 1 && CorrelationContext.IsValid(incoming[0])
            ? incoming[0]!
            : Guid.NewGuid().ToString("N");
    context.Items["requestId"] = requestId;
    context.Response.Headers["X-Request-Id"] = requestId;
    apiMetrics.RecordHttpRequest();
    using var scope = requestLoggerFactory
        .CreateLogger("WebHarness.Api")
        .BeginScope(new RequestLogScope(requestId));
    using var correlation = CorrelationContext.Push(requestId);
    await next();
});

app.UseMiddleware<ApiSecurityMiddleware>();

// Unmatched /api routes get the JSON error shape every other handler returns
// (a MapFallback endpoint would shadow the static-file pipeline for "/").
app.Use(async (context, next) =>
{
    await next(context);
    if (context.Response.StatusCode == StatusCodes.Status404NotFound &&
        !context.Response.HasStarted &&
        context.Request.Path.StartsWithSegments("/api"))
    {
        await ApiSupport.ErrorAsync(
            context,
            StatusCodes.Status404NotFound,
            "The requested route does not exist.");
    }
});

var dist = WebHarnessOptions.ResolvePath("dist");
if (Directory.Exists(dist))
{
    var files = new PhysicalFileProvider(dist);
    app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = files });
    app.UseStaticFiles(new StaticFileOptions { FileProvider = files });
}

app.MapGet("/healthz", () => Results.Text("ok"));
app.MapGet("/readyz", async (
    WebHarnessDbContext db,
    RuntimeClient runtime,
    GatewayConfig catalog,
    CancellationToken cancellationToken) =>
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

    var runtimeResult = await runtime.CallJsonAsync(
        HttpMethod.Get, "/version", null, cancellationToken, TimeSpan.FromSeconds(2));
    var runtimeReady = runtimeResult.Ok;
    var catalogReady = catalog.Providers.Count > 0;
    var ready = database && runtimeReady && catalogReady;
    var payload = new
    {
        status = ready ? "ready" : "not_ready",
        database,
        runtime = runtimeReady,
        gatewayCatalog = catalogReady,
    };
    return ready
        ? Results.Json(payload)
        : Results.Json(payload, statusCode: StatusCodes.Status503ServiceUnavailable);
});
app.MapPortalEndpoints();
app.MapWorkspaceEndpoints();
app.MapAdminEndpoints();
app.MapAssetEndpoints();
app.MapModelEndpoints();
app.MapDiagnosticsEndpoints();
app.MapProxyEndpoints();
if (app.Environment.IsDevelopment())
{
    // Built-in generator: our Func<HttpContext, Task> registrations go
    // through the typed overloads (Delegate casts at the call sites) and
    // carry Produces/Accepts metadata, which is what makes the generator
    // include them with typed responses and path parameters (ADR 0006).
    app.MapOpenApi();
}

await app.RunAsync();

public partial class Program;
