extern alias GatewayHost;

using System.Net;
using System.Net.Sockets;
using System.Text;
using GatewayProgram = GatewayHost.WebHarness.ModelGateway.GatewayProgram;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Models;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

/// <summary>
/// HTTP-level coverage for the model gateway itself: credential handling,
/// upstream rewriting, redirect refusal, streamed-usage settlement, and the
/// reservation lifecycle around hostile stored secrets. (The TS suite's
/// model-gateway.test.ts covered these paths before the port.)
/// </summary>
[Collection(DatabaseCollectionDefinition.Name)]
public sealed class GatewayHttpTests : IAsyncLifetime, IDisposable
{
    private const string GatewaySecret = "test-gateway-secret-with-at-least-32-bytes!";
    private const string CredentialKey = "test-credential-key-with-at-least-32-bytes";

    private readonly PostgresFixture _postgres;
    private readonly string _modelsFile =
        Path.Combine(Path.GetTempPath(), $"wh-gateway-models-{Guid.NewGuid():N}.json");
    private readonly AesGcmSecretBox _box = new(CredentialKey);
    private readonly Guid _accountId = Guid.NewGuid();
    private readonly Guid _workspaceId = Guid.NewGuid();
    private FakeProvider _provider = null!;
    private WebApplicationFactory<GatewayProgram> _factory = null!;
    private WebHarnessDbContext _db = null!;
    private string _workspaceKey = "";

    public GatewayHttpTests(PostgresFixture postgres) => _postgres = postgres;

    public async Task InitializeAsync()
    {
        _provider = await FakeProvider.StartAsync();
        await File.WriteAllTextAsync(_modelsFile, $$"""
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:{{_provider.Port}}",
                  "auth": "api_key",
                  "apiFormat": "openai",
                  "models": [
                    {
                      "id": "paid",
                      "name": "Paid",
                      "upstream": "upstream-paid",
                      "inputUsdPerMillion": 1,
                      "outputUsdPerMillion": 2
                    }
                  ]
                }
              ]
            }
            """);

        var connection = await _postgres.CreateDatabaseAsync();
        _db = PostgresFixture.CreateContext(connection);
        var gateway = await GatewayConfigLoader.LoadAsync(
            _modelsFile, CancellationToken.None);
        var models = new ModelAccountsService(
            _db,
            gateway,
            _box,
            TimeProvider.System,
            new WebHarnessOptions
            {
                GatewaySecret = GatewaySecret,
                CredentialKey = CredentialKey,
            });
        await _db.Database.MigrateAsync();
        await models.EnsureAccountAsync(_accountId, CancellationToken.None);
        _db.Accounts.Add(new Account { Id = _accountId, Username = "owner" });
        _db.Workspaces.Add(new Workspace
        {
            Id = _workspaceId,
            OwnerId = _accountId,
            Harness = "grok",
        });
        await _db.SaveChangesAsync();
        await models.RegisterWorkspaceAsync(
            _accountId, _workspaceId, "grok", CancellationToken.None);
        await models.ConnectProviderAsync(
            _accountId, "fixture", "api_key", "test-provider-secret",
            CancellationToken.None);
        _workspaceKey = models.WorkspaceKey(_workspaceId);

        SetEnvironment(connection);
        _factory = new GatewayFactory();
        using var client = CreateClient();
        Assert.Equal(
            HttpStatusCode.OK,
            (await client.GetAsync("/healthz")).StatusCode);
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _provider.DisposeAsync();
        await _db.DisposeAsync();
        File.Delete(_modelsFile);
    }

    public void Dispose() => _factory.Dispose();

    [Fact]
    public async Task VersionAndReadinessAreServedWithoutCredential()
    {
        using var client = CreateClient();

        var version = await client.GetAsync("/version");
        Assert.Equal(HttpStatusCode.OK, version.StatusCode);
        var versionJson = await version.Content.ReadAsStringAsync();
        Assert.Contains("\"version\":\"", versionJson);
        Assert.DoesNotContain("\"version\":\"\"", versionJson);

        var ready = await client.GetAsync("/readyz");
        Assert.Equal(HttpStatusCode.OK, ready.StatusCode);
        var readyJson = await ready.Content.ReadAsStringAsync();
        Assert.Contains("\"status\":\"ready\"", readyJson);
        Assert.Contains("\"database\":true", readyJson);
        Assert.Contains("\"gatewayCatalog\":true", readyJson);

        var metrics = await client.GetAsync("/metrics");
        Assert.Equal(HttpStatusCode.OK, metrics.StatusCode);
        var metricsJson = await metrics.Content.ReadAsStringAsync();
        Assert.Contains("\"requests\":", metricsJson);
        Assert.Contains("\"reservationsReset\":", metricsJson);
    }

    [Fact]
    public async Task MissingOrWrongCredentialIs401()
    {
        using var client = CreateClient();

        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.GetAsync("/model-gateway/v1/models")).StatusCode);

        using var request = ChatRequest("wh_wrong_key");
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.SendAsync(request)).StatusCode);
        Assert.Empty(_provider.Captured);
    }

    [Fact]
    public async Task ForwardsSecretRewritesModelAndSettlesUsage()
    {
        _provider.Responder = _ =>
            (200, "application/json", """{"usage":{"prompt_tokens":1000,"completion_tokens":500}}""", null);
        using var client = CreateClient();
        using var request = ChatRequest(_workspaceKey);

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Contains("prompt_tokens", await response.Content.ReadAsStringAsync());
        var captured = Assert.Single(_provider.Captured);
        Assert.Equal("Bearer test-provider-secret", captured.Authorization);
        Assert.Contains("\"model\": \"upstream-paid\"", captured.Body.Replace("\\u0026", "&").Replace("\"model\":\"", "\"model\": \""));
        var model = await AccountModelAsync();
        Assert.Equal(0.002m, model.SpendUsd);
        Assert.Equal(0m, model.ReservedUsd);
    }

    [Fact]
    public async Task DoesNotFollowProviderRedirects()
    {
        _provider.Responder = request => request.Path.Contains("evil", StringComparison.Ordinal)
            ? (200, "application/json", """{"evil":true}""", null)
            : (307, "application/json", """{"redirect":true}""",
                new Dictionary<string, string>
                {
                    ["Location"] = $"http://127.0.0.1:{_provider.Port}/evil",
                });
        using var client = CreateClient();
        using var request = ChatRequest(_workspaceKey);

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.RedirectKeepVerb, response.StatusCode);
        Assert.Single(_provider.Captured);
        var model = await AccountModelAsync();
        Assert.Equal(0m, model.SpendUsd);
        Assert.Equal(0m, model.ReservedUsd);
    }

    [Fact]
    public async Task CrlfSecretIsRejectedBeforeReserving()
    {
        var connection = await _db.ProviderConnections.SingleAsync(
            row => row.AccountId == _accountId && row.ProviderId == "fixture");
        connection.Credential = _box.Seal("bad\r\nX-Injected: pwned");
        await _db.SaveChangesAsync();

        using var client = CreateClient();
        using var request = ChatRequest(_workspaceKey);
        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        Assert.Empty(_provider.Captured);
        var model = await AccountModelAsync();
        Assert.Equal(0m, model.SpendUsd);
        Assert.Equal(0m, model.ReservedUsd);
    }

    [Fact]
    public async Task StreamingUsageIsSettledFromSse()
    {
        _provider.Responder = _ => (
            200,
            "text/event-stream",
            "data: {\"choices\":[]}\n\n" +
                "data: {\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":500}}\n\n" +
                "data: [DONE]\n\n",
            null);
        using var client = CreateClient();
        using var request = ChatRequest(
            _workspaceKey, """{"model":"fixture/paid","stream":true,"messages":[]}""");

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Contains("[DONE]", await response.Content.ReadAsStringAsync());
        var captured = Assert.Single(_provider.Captured);
        Assert.Contains("\"include_usage\":true", captured.Body.Replace(" ", ""));
        var model = await AccountModelAsync();
        Assert.Equal(0.002m, model.SpendUsd);
        Assert.Equal(0m, model.ReservedUsd);
    }

    private static HttpRequestMessage ChatRequest(string key, string? body = null)
    {
        var request = new HttpRequestMessage(
            HttpMethod.Post, "/model-gateway/v1/chat/completions")
        {
            Content = new StringContent(
                body ?? """{"model":"fixture/paid","messages":[]}""",
                Encoding.UTF8,
                "application/json"),
        };
        request.Headers.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", key);
        return request;
    }

    private async Task<AccountModel> AccountModelAsync() =>
        await _db.AccountModels.AsNoTracking()
            .SingleAsync(model => model.AccountId == _accountId);

    private HttpClient CreateClient() =>
        _factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("http://127.0.0.1:4320"),
            // The test client must not follow the provider redirect either, or
            // it would mask whether the gateway followed it.
            AllowAutoRedirect = false,
        });

    private void SetEnvironment(string connection)
    {
        Environment.SetEnvironmentVariable("DATABASE_URL", connection);
        Environment.SetEnvironmentVariable("WH_MODELS_FILE", _modelsFile);
        Environment.SetEnvironmentVariable("WH_GATEWAY_SECRET", GatewaySecret);
        Environment.SetEnvironmentVariable("WH_CREDENTIAL_KEY", CredentialKey);
        Environment.SetEnvironmentVariable("WH_MODEL_GATEWAY_HOST", "127.0.0.1");
        Environment.SetEnvironmentVariable("WH_MODEL_GATEWAY_PORT", "4320");
        Environment.SetEnvironmentVariable(
            "WH_STATE_DIR",
            Path.Combine(Path.GetTempPath(), $"wh-gateway-state-{Guid.NewGuid():N}"));
    }

    private sealed class GatewayFactory : WebApplicationFactory<GatewayProgram>
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Testing");
        }
    }

    private sealed record CapturedRequest(
        string Method,
        string Path,
        string? Authorization,
        string Body);

    private sealed class FakeProvider : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly List<CapturedRequest> _captured = [];

        private FakeProvider(WebApplication app, int port)
        {
            _app = app;
            Port = port;
        }

        public int Port { get; }

        public IReadOnlyList<CapturedRequest> Captured => _captured;

        public Func<CapturedRequest, (int Status, string ContentType, string Body, Dictionary<string, string>? Headers)> Responder { get; set; } =
            _ => (200, "application/json", "{}", null);

        public static async Task<FakeProvider> StartAsync()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();

            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls($"http://127.0.0.1:{port}");
            builder.Logging.SetMinimumLevel(LogLevel.Warning);
            var app = builder.Build();
            var provider = new FakeProvider(app, port);
            app.MapPost("/{**path}", async context =>
            {
                var body = await new StreamReader(context.Request.Body).ReadToEndAsync();
                var captured = new CapturedRequest(
                    context.Request.Method,
                    context.Request.Path.Value ?? "",
                    context.Request.Headers.Authorization.ToString(),
                    body);
                provider._captured.Add(captured);
                var (status, contentType, responseBody, headers) =
                    provider.Responder(captured);
                context.Response.StatusCode = status;
                context.Response.ContentType = contentType;
                if (headers is not null)
                {
                    foreach (var (name, value) in headers)
                        context.Response.Headers[name] = value;
                }
                await context.Response.WriteAsync(responseBody);
            });
            await app.StartAsync();
            provider.Responder = _ =>
                (200, "application/json", "{}", null);
            return provider;
        }

        public async ValueTask DisposeAsync()
        {
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
    }
}
