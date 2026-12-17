using Microsoft.EntityFrameworkCore;
using Npgsql;
using Testcontainers.PostgreSql;
using WebHarness.Infrastructure;

namespace WebHarness.Tests;

public sealed class PostgresFixture : IAsyncLifetime
{
    private readonly PostgreSqlContainer _container =
        new PostgreSqlBuilder("postgres:17-bookworm").Build();

    public Task InitializeAsync() => _container.StartAsync();

    public async Task DisposeAsync() => await _container.DisposeAsync();

    public async Task<string> CreateDatabaseAsync()
    {
        var database = $"wh_test_{Guid.NewGuid():N}";
        await using (var connection = new NpgsqlConnection(_container.GetConnectionString()))
        {
            await connection.OpenAsync();
            await using var command = connection.CreateCommand();
            command.CommandText = $"CREATE DATABASE \"{database}\"";
            await command.ExecuteNonQueryAsync();
        }

        var builder = new NpgsqlConnectionStringBuilder(_container.GetConnectionString())
        {
            Database = database,
        };
        return builder.ConnectionString;
    }

    public static WebHarnessDbContext CreateContext(string connectionString) =>
        new(new DbContextOptionsBuilder<WebHarnessDbContext>()
            .UseNpgsql(
                connectionString,
                npgsql => npgsql.MigrationsAssembly(
                    typeof(WebHarnessDbContext).Assembly.FullName))
            .UseSnakeCaseNamingConvention()
            .Options);
}

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class DatabaseCollectionDefinition : ICollectionFixture<PostgresFixture>
{
    public const string Name = "database";
}
