using Microsoft.EntityFrameworkCore;
using WebHarness.Infrastructure;

namespace WebHarness.Tests;

[Collection(DatabaseCollectionDefinition.Name)]
public sealed class DatabaseMigratorTests(PostgresFixture postgres)
{
    [Fact]
    public async Task ConcurrentMigrationsOnAFreshDatabaseBothSucceed()
    {
        var connection = await postgres.CreateDatabaseAsync();
        var first = PostgresFixture.CreateContext(connection);
        var second = PostgresFixture.CreateContext(connection);
        await using var _first = first;
        await using var _second = second;

        // The API and gateway migrate concurrently at startup; on a fresh
        // database the second migrator used to fail mid-flight (e.g. trying
        // to drop a table the first migrator had not created yet).
        await Task.WhenAll(
            DatabaseMigrator.MigrateAsync(first, CancellationToken.None),
            DatabaseMigrator.MigrateAsync(second, CancellationToken.None));

        Assert.Equal(0, await first.Accounts.CountAsync());
        Assert.Equal(0, await second.Accounts.CountAsync());
    }
}
