using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;
using Microsoft.Extensions.Configuration;

namespace WebHarness.Infrastructure;

public sealed class WebHarnessDbContextFactory : IDesignTimeDbContextFactory<WebHarnessDbContext>
{
    public WebHarnessDbContext CreateDbContext(string[] args)
    {
        var configuration = new ConfigurationBuilder()
            .AddEnvironmentVariables()
            .Build();
        var options = WebHarnessOptions.FromConfiguration(configuration);
        var connection = options.DatabaseUrl.Length > 0
            ? options.NpgsqlConnectionString()
            : "Host=127.0.0.1;Port=5432;Username=postgres;Password=postgres;Database=webharness";
        var builder = new DbContextOptionsBuilder<WebHarnessDbContext>()
            .UseNpgsql(connection, npgsql =>
                npgsql.MigrationsAssembly(typeof(WebHarnessDbContext).Assembly.FullName))
            .UseSnakeCaseNamingConvention();
        return new WebHarnessDbContext(builder.Options);
    }
}
