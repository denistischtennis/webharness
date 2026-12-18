using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace WebHarness.Infrastructure;

public sealed class WebHarnessOptions
{
    public string DatabaseUrl { get; init; } = "";
    public string RuntimeSocket { get; init; } = "";
    public string ModelsFile { get; init; } = "";
    public string GatewaySecret { get; init; } = "";

    /// <summary>
    /// Previous gateway signing secret accepted only during rotation overlap
    /// (see docs/deployment.md "Rotating secrets"). Empty when not rotating.
    /// </summary>
    public string GatewaySecretPrevious { get; init; } = "";
    public string CredentialKey { get; init; } = "";
    public string StateDir { get; init; } = "";
    public string? GlobalSkillsSource { get; init; }
    public string? GlobalMcpsSource { get; init; }
    public string? GlobalToolsSource { get; init; }
    public long ToolMaxBytes { get; init; } = Contracts.Limits.ToolArchiveAbsoluteMaxBytes;
    /// <summary>
    /// Operator opt-in (<c>WH_ALLOW_PRIVATE_PROVIDER_URLS=1</c>): account-owned
    /// custom providers may point at loopback/RFC1918 addresses (e.g. a local
    /// model server). Off by default — custom provider URLs must resolve to
    /// globally routable addresses (SSRF guard, see ProviderUrlPolicy).
    /// </summary>
    public bool AllowPrivateProviderUrls { get; init; }
    public int IdleStopMinutes { get; init; } = 30;
    public int ContainerCommandTimeoutMs { get; init; } = 120_000;
    public string ApiHost { get; init; } = "127.0.0.1";
    public string ApplicationEnvironment { get; init; } = "Production";
    public int ApiPort { get; init; } = 4310;
    public string ModelGatewayHost { get; init; } = "127.0.0.1";
    public int ModelGatewayPort { get; init; } = 4320;
    public string SbxTemplate { get; init; } = "";
    public string SbxNetwork { get; init; } = "";
    public string DockerImage { get; init; } = "";
    public string? DevelopmentOrigin { get; init; }

    /// <summary>The vite dev origin is trusted only outside production.</summary>
    public bool AllowsDevelopmentOrigin =>
        !ApplicationEnvironment.Equals("Production", StringComparison.OrdinalIgnoreCase) &&
        !string.IsNullOrEmpty(DevelopmentOrigin);

    /// <summary>
    /// Resolves a repository-relative path from the working directory or any of the
    /// executable's ancestors, so the API finds the build output however it is started.
    /// </summary>
    public static string ResolvePath(string value)
    {
        if (Path.IsPathRooted(value)) return value;
        foreach (var start in new[] { Environment.CurrentDirectory, AppContext.BaseDirectory })
        {
            for (var directory = new DirectoryInfo(start);
                 directory is not null;
                 directory = directory.Parent)
            {
                var candidate = Path.Combine(directory.FullName, value);
                if (File.Exists(candidate) || Directory.Exists(candidate)) return candidate;
            }
        }

        return Path.GetFullPath(value);
    }

    public static WebHarnessOptions FromConfiguration(IConfiguration configuration)
    {
        var env = configuration.AsEnumerable().Where(pair => pair.Value is not null)
            .ToDictionary(pair => pair.Key, pair => pair.Value!, StringComparer.OrdinalIgnoreCase);
        string Read(string name, string? fallback = null) =>
            env.TryGetValue(name, out var value) && value.Length > 0 ? value : fallback ?? "";

        // Collect every problem instead of throwing on the first one: operators
        // source one .env into three processes and should see the full list.
        var errors = new List<string>();

        var toolMax = Contracts.Limits.ToolArchiveAbsoluteMaxBytes;
        var rawToolMax = Read("WH_TOOL_MAX_BYTES");
        if (rawToolMax.Length > 0)
        {
            if (!long.TryParse(rawToolMax, out toolMax) ||
                toolMax < 1024 * 1024 ||
                toolMax > Contracts.Limits.ToolArchiveAbsoluteMaxBytes)
            {
                errors.Add("WH_TOOL_MAX_BYTES must be an integer between 1 MiB and 2 GiB.");
                toolMax = Contracts.Limits.ToolArchiveAbsoluteMaxBytes;
            }
        }

        var apiHost = Read("WH_API_HOST", "127.0.0.1");
        if (!System.Net.IPAddress.TryParse(apiHost, out _))
        {
            errors.Add("WH_API_HOST must be a valid IPv4 or IPv6 address.");
            apiHost = "127.0.0.1";
        }

        var apiPort = 4310;
        var rawApiPort = Read("WH_API_PORT");
        if (rawApiPort.Length > 0 && (!int.TryParse(rawApiPort, out apiPort) || apiPort is < 1 or > 65535))
        {
            errors.Add("WH_API_PORT must be a valid port.");
            apiPort = 4310;
        }

        var gatewayPort = 4320;
        var rawGatewayPort = Read("WH_MODEL_GATEWAY_PORT");
        if (rawGatewayPort.Length > 0 &&
            (!int.TryParse(rawGatewayPort, out gatewayPort) || gatewayPort is < 1 or > 65535))
        {
            errors.Add("WH_MODEL_GATEWAY_PORT must be a valid port.");
            gatewayPort = 4320;
        }

        var options = new WebHarnessOptions
        {
            DatabaseUrl = Read("DATABASE_URL"),
            RuntimeSocket = Read("WH_RUNTIME_SOCKET"),
            ModelsFile = Read("WH_MODELS_FILE") is { Length: > 0 } modelsFile
                ? ResolvePath(modelsFile)
                : "",
            GatewaySecret = Read("WH_GATEWAY_SECRET"),
            GatewaySecretPrevious = Read("WH_GATEWAY_SECRET_PREVIOUS"),
            CredentialKey = Read("WH_CREDENTIAL_KEY"),
            StateDir = ResolvePath(Read("WH_STATE_DIR", ".workspace-harness")),
            GlobalSkillsSource = Read(
                "WH_GLOBAL_SKILLS_SOURCE",
                ResolvePath(Path.Combine("defaults", "v2", "skills"))),
            GlobalMcpsSource = Read(
                "WH_GLOBAL_MCPS_SOURCE",
                ResolvePath(Path.Combine("defaults", "v2", "mcps"))),
            GlobalToolsSource = Read(
                "WH_GLOBAL_TOOLS_SOURCE",
                ResolvePath(Path.Combine("defaults", "v2", "tools"))),
            ToolMaxBytes = toolMax,
            AllowPrivateProviderUrls =
                Read("WH_ALLOW_PRIVATE_PROVIDER_URLS") == "1",
            IdleStopMinutes = ParseInt(
                Read("WH_IDLE_STOP_MINUTES"), 30, "WH_IDLE_STOP_MINUTES", errors),
            ContainerCommandTimeoutMs = ParseInt(
                Read("WH_CONTAINER_COMMAND_TIMEOUT_MS"), 120_000, "WH_CONTAINER_COMMAND_TIMEOUT_MS", errors),
            ApiHost = apiHost,
            ApiPort = apiPort,
            ApplicationEnvironment = Read("ASPNETCORE_ENVIRONMENT", "Production"),
            ModelGatewayHost = Read("WH_MODEL_GATEWAY_HOST", "127.0.0.1"),
            ModelGatewayPort = gatewayPort,
            SbxTemplate = Read("WH_SBX_TEMPLATE"),
            SbxNetwork = Read("WH_SBX_NETWORK"),
            DockerImage = Read("WH_CONTAINER_IMAGE"),
            DevelopmentOrigin = Read("WH_DEV_TRUSTED_ORIGIN", null) is { Length: > 0 } origin
                ? ValidateDevelopmentOrigin(origin, errors)
                : null,
        };
        if (errors.Count > 0)
        {
            throw new InvalidOperationException(
                "Invalid webharness configuration:\n- " + string.Join("\n- ", errors));
        }

        return options;
    }

    private static string? ValidateDevelopmentOrigin(string origin, List<string> errors)
    {
        // Must be a bare host[:port] (or [ipv6][:port]); a scheme, path, userinfo,
        // or whitespace would silently widen the trusted-host set.
        var valid =
            System.Text.RegularExpressions.Regex.IsMatch(
                origin,
                "^([a-zA-Z0-9.-]+|\\[[0-9a-fA-F:.]+\\])(:[0-9]{1,5})?$");
        if (!valid)
        {
            errors.Add(
                "WH_DEV_TRUSTED_ORIGIN must be a bare host or host:port without a scheme or path.");
            return null;
        }

        return origin;
    }

    private static int ParseInt(string raw, int fallback, string name, List<string> errors)
    {
        if (raw.Length == 0) return fallback;
        if (!int.TryParse(raw, out var value) || value < 0)
        {
            errors.Add($"{name} must be a non-negative integer.");
            return fallback;
        }

        return value;
    }

    public string NpgsqlConnectionString()
    {
        if (DatabaseUrl.Length == 0)
            throw new InvalidOperationException("DATABASE_URL is required.");

        if (!DatabaseUrl.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase) &&
            !DatabaseUrl.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase))
        {
            return DatabaseUrl;
        }

        var uri = new Uri(DatabaseUrl);
        var userInfo = uri.UserInfo.Split(':', 2);
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = uri.Host,
            Port = uri.IsDefaultPort ? 5432 : uri.Port,
            Username = Uri.UnescapeDataString(userInfo[0]),
            Password = userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : "",
            Database = uri.AbsolutePath.Trim('/'),
            // Fail fast instead of pinning request handlers when Postgres stalls.
            MaxPoolSize = 10,
            Timeout = 5,
        };

        foreach (var part in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var pair = part.Split('=', 2);
            if (pair.Length != 2) continue;
            var value = Uri.UnescapeDataString(pair[1]);
            switch (pair[0])
            {
                case "sslmode":
                    builder.SslMode = value switch
                    {
                        "disable" => SslMode.Disable,
                        "require" => SslMode.Require,
                        "verify-ca" => SslMode.VerifyCA,
                        "verify-full" => SslMode.VerifyFull,
                        _ => builder.SslMode,
                    };
                    break;
            }
        }

        return builder.ConnectionString;
    }

    public void ValidateStateDirectory()
    {
        if (StateDir.Length == 0 || !Path.IsPathFullyQualified(StateDir))
            throw new InvalidOperationException("WH_STATE_DIR must be an absolute path.");
        if (OperatingSystem.IsWindows())
            throw new InvalidOperationException("WebHarness requires a Unix host.");
        if (Directory.Exists(StateDir) &&
            new DirectoryInfo(StateDir).ResolveLinkTarget(returnFinalTarget: false) is not null)
        {
            throw new InvalidOperationException(
                "WH_STATE_DIR must not be a symbolic link.");
        }
        Directory.CreateDirectory(StateDir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        if (!OperatingSystem.IsWindows())
        {
            var mode = File.GetUnixFileMode(StateDir);
            if ((mode & (UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute |
                         UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute)) != 0)
            {
                throw new InvalidOperationException(
                    "WH_STATE_DIR must be an operator-owned directory with mode 0700.");
            }
        }
    }
}

public static class ServiceCollectionExtensions
{
    public static IServiceCollection AddWebHarnessData(
        this IServiceCollection services,
        WebHarnessOptions options)
    {
        var connection = options.NpgsqlConnectionString();
        services.AddDbContext<WebHarnessDbContext>(builder =>
            builder.UseNpgsql(connection, npgsql =>
                    npgsql
                        .MigrationsAssembly(typeof(WebHarnessDbContext).Assembly.FullName)
                        .CommandTimeout(30))
                .UseSnakeCaseNamingConvention());
        return services;
    }
}
