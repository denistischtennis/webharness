using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Tests;

[Collection(DatabaseCollectionDefinition.Name)]
public sealed class ApiTests : IAsyncLifetime, IDisposable
{
    private const string Password = "test-password-42";
    private readonly PostgresFixture _postgres;
    private readonly string _stateDir =
        Path.Combine(Path.GetTempPath(), $"wh-api-state-{Guid.NewGuid():N}");
    private readonly string _modelsFile =
        Path.Combine(Path.GetTempPath(), $"wh-api-models-{Guid.NewGuid():N}.json");
    private ApiFactory _factory = null!;

    public ApiTests(PostgresFixture postgres) => _postgres = postgres;

    public async Task InitializeAsync()
    {
        var connection = await _postgres.CreateDatabaseAsync();
        await File.WriteAllTextAsync(_modelsFile, """
            {
              "providers": [
                {
                  "id": "fixture",
                  "name": "Fixture",
                  "baseUrl": "http://127.0.0.1:4399",
                  "auth": "api_key",
                  "models": [
                    {
                      "id": "model",
                      "name": "Model",
                      "upstream": "upstream",
                      "inputUsdPerMillion": 0,
                      "outputUsdPerMillion": 0
                    }
                  ]
                }
              ]
            }
            """);
        SetEnvironment(connection);
        _factory = new ApiFactory();
        using var client = CreateClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/healthz")).StatusCode);

        await using var scope = _factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
        var (passwordHash, passwordSalt) = PasswordService.CreateCredential(Password);
        db.Accounts.Add(new Account
        {
            Id = Guid.NewGuid(),
            Username = "admin",
            Role = Roles.Admin,
            PasswordHash = passwordHash,
            PasswordScheme = PasswordService.ScryptScheme,
            Salt = passwordSalt,
            CreatedAt = DateTimeOffset.UtcNow,
        });
        await db.SaveChangesAsync();
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        Directory.Delete(_stateDir, recursive: true);
        File.Delete(_modelsFile);
    }

    public void Dispose() => _factory.Dispose();

    [Fact]
    public async Task HealthAndSecurityHeadersAreServedWithoutAuthentication()
    {
        using var client = CreateClient();

        var response = await client.GetAsync("/healthz");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("ok", await response.Content.ReadAsStringAsync());
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("DENY", response.Headers.GetValues("X-Frame-Options").Single());
        Assert.Contains(
            "default-src 'self'",
            response.Headers.GetValues("Content-Security-Policy").Single());
    }

    [Fact]
    public async Task ReadyzReportsDependenciesWithoutAuthentication()
    {
        using var client = CreateClient();

        var response = await client.GetAsync("/readyz");

        // No runtime listens on the fixture socket, so readiness must fail
        // closed with per-dependency detail while liveness stays green.
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal("not_ready", json.RootElement.GetProperty("status").GetString());
        Assert.True(json.RootElement.GetProperty("database").GetBoolean());
        Assert.False(json.RootElement.GetProperty("runtime").GetBoolean());
        Assert.True(json.RootElement.GetProperty("gatewayCatalog").GetBoolean());
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/healthz")).StatusCode);
    }

    [Fact]
    public async Task MigrateValidatesTargetAndReportsRuntimeFailure()
    {
        using var client = CreateClient();
        await SignInAsync(client);
        var workspaceId = Guid.NewGuid();
        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
            var admin = await db.Accounts.SingleAsync(account => account.Username == "admin");
            db.Workspaces.Add(new Workspace
            {
                Id = workspaceId,
                OwnerId = admin.Id,
                Name = "migrate-target",
                CreatedAt = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();
        }

        async Task<HttpStatusCode> Migrate(string body)
        {
            using var request = new HttpRequestMessage(
                HttpMethod.Post, $"/api/workspaces/{workspaceId:D}/migrate")
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            };
            request.Headers.Add("Origin", "http://127.0.0.1:4310");
            return (await client.SendAsync(request)).StatusCode;
        }

        // Same isolation via an explicit target is a client error (omit the
        // target to upgrade in place), as is an unknown isolation value.
        Assert.Equal(HttpStatusCode.BadRequest, await Migrate("""{"targetIsolation":"sandbox"}"""));
        Assert.Equal(HttpStatusCode.BadRequest, await Migrate("""{"targetIsolation":"bogus"}"""));
        // A real migration needs the runtime, which the fixture does not run:
        // the busy check is fail-safe (unreachable runtime counts as busy),
        // so migration is refused before the provisioning barrier is touched.
        Assert.Equal(HttpStatusCode.Conflict, await Migrate("""{"targetIsolation":"container"}"""));
        Assert.Equal(HttpStatusCode.Conflict, await Migrate("""{}"""));

        await using (var scope = _factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<WebHarnessDbContext>();
            var workspace = await db.Workspaces.SingleAsync(candidate => candidate.Id == workspaceId);
            Assert.Equal("sandbox", workspace.Isolation);
            Assert.Equal("ready", workspace.ProvisioningState);
        }
    }

    [Fact]
    public async Task LoginSetsAnHttpOnlyApiCookie()
    {
        using var client = CreateClient();

        var response = await SignInAsync(client);

        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var cookie = response.Headers.GetValues("Set-Cookie").Single();
        Assert.Contains("wh_session=", cookie);
        Assert.Contains("path=/api", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task PortalRequiresNoAuthenticationButReportsAccountsMode()
    {
        using var client = CreateClient();

        var anonymous = await client.GetAsync("/api/portal?schema=2");

        Assert.Equal(HttpStatusCode.OK, anonymous.StatusCode);
        using var anonymousJson = JsonDocument.Parse(
            await anonymous.Content.ReadAsStringAsync());
        Assert.Equal("accounts", anonymousJson.RootElement
            .GetProperty("mode").GetString());
        Assert.Equal(JsonValueKind.Null, anonymousJson.RootElement
            .GetProperty("account").ValueKind);
        Assert.False(string.IsNullOrWhiteSpace(anonymousJson.RootElement
            .GetProperty("serverVersion").GetString()));
        Assert.True(anonymousJson.RootElement.GetProperty("webVersion").ValueKind
            is JsonValueKind.Object or JsonValueKind.Null);

        await SignInAsync(client);
        var signedIn = await client.GetAsync("/api/portal?schema=2");
        using var signedInJson = JsonDocument.Parse(
            await signedIn.Content.ReadAsStringAsync());
        Assert.Equal("admin", signedInJson.RootElement
            .GetProperty("account").GetProperty("username").GetString());
        Assert.Equal("accounts", signedInJson.RootElement
            .GetProperty("mode").GetString());
    }

    [Fact]
    public async Task PostRequestsRequireJsonAndSameOrigin()
    {
        using var client = CreateClient();
        using var noOrigin = new HttpRequestMessage(HttpMethod.Post, "/api/login")
        {
            Content = JsonContent.Create(new { username = "admin", password = Password }),
        };
        var missingOrigin = await client.SendAsync(noOrigin);
        Assert.Equal(HttpStatusCode.Forbidden, missingOrigin.StatusCode);

        using var form = new HttpRequestMessage(HttpMethod.Post, "/api/login")
        {
            Content = new StringContent("username=admin&password=x", Encoding.UTF8),
        };
        form.Headers.Add("Origin", "http://127.0.0.1:4310");
        var wrongContentType = await client.SendAsync(form);
        Assert.Equal(HttpStatusCode.Forbidden, wrongContentType.StatusCode);
    }

    [Fact]
    public async Task LoginRejectsUnknownFields()
    {
        using var client = CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/login")
        {
            Content = new StringContent(
                """{"username":"admin","password":"test-password-42","extra":true}""",
                Encoding.UTF8,
                "application/json"),
        };
        request.Headers.Add("Origin", "http://127.0.0.1:4310");

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task BadCredentialsAndLogoutInvalidateTheSession()
    {
        using var client = CreateClient();
        using var bad = new HttpRequestMessage(HttpMethod.Post, "/api/login")
        {
            Content = JsonContent.Create(new { username = "admin", password = "wrong-password" }),
        };
        bad.Headers.Add("Origin", "http://127.0.0.1:4310");
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.SendAsync(bad)).StatusCode);

        await SignInAsync(client);
        using var logout = new HttpRequestMessage(HttpMethod.Post, "/api/logout")
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        };
        logout.Headers.Add("Origin", "http://127.0.0.1:4310");
        Assert.Equal(
            HttpStatusCode.NoContent,
            (await client.SendAsync(logout)).StatusCode);

        var portal = await client.GetAsync("/api/portal?schema=2");
        using var json = JsonDocument.Parse(
            await portal.Content.ReadAsStringAsync());
        Assert.Equal(JsonValueKind.Null, json.RootElement
            .GetProperty("account").ValueKind);
    }

    [Fact]
    public async Task AdminRoutesRequireAnAuthenticatedAdministrator()
    {
        using var client = CreateClient();

        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await client.GetAsync("/api/admin/accounts")).StatusCode);

        await SignInAsync(client);
        Assert.Equal(
            HttpStatusCode.OK,
            (await client.GetAsync("/api/admin/accounts")).StatusCode);
    }

    private HttpClient CreateClient() =>
        _factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("http://127.0.0.1:4310"),
        });

    private static async Task<HttpResponseMessage> SignInAsync(HttpClient client)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/login")
        {
            Content = JsonContent.Create(new { username = "admin", password = Password }),
        };
        request.Headers.Add("Origin", "http://127.0.0.1:4310");
        return await client.SendAsync(request);
    }

    private void SetEnvironment(string connection)
    {
        Environment.SetEnvironmentVariable("DATABASE_URL", connection);
        Environment.SetEnvironmentVariable("WH_STATE_DIR", _stateDir);
        Environment.SetEnvironmentVariable("WH_MODELS_FILE", _modelsFile);
        Environment.SetEnvironmentVariable("WH_API_HOST", "127.0.0.1");
        Environment.SetEnvironmentVariable("WH_API_PORT", "4310");
        Environment.SetEnvironmentVariable(
            "WH_RUNTIME_SOCKET",
            Path.Combine(_stateDir, "runtime.sock"));
        Environment.SetEnvironmentVariable(
            "WH_GATEWAY_SECRET",
            "test-gateway-secret-with-at-least-32-bytes!");
        Environment.SetEnvironmentVariable(
            "WH_CREDENTIAL_KEY",
            "test-credential-key-with-at-least-32-bytes");
    }

    private sealed class ApiFactory : WebApplicationFactory<Program>
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Testing");
        }
    }
}
