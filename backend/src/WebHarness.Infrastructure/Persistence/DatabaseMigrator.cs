using Microsoft.EntityFrameworkCore;

namespace WebHarness.Infrastructure;

/// <summary>
/// Applies EF Core migrations under a session advisory lock. The API, model
/// gateway, and CLI all migrate at startup against the same database; on a
/// fresh database two concurrent migrators interleave schema changes and one
/// fails (observed as e.g. <c>table "global_assets" does not exist</c> from
/// the second migrator while the first is mid-flight). Holding
/// <c>pg_advisory_lock</c> on the context's own connection serializes them;
/// the lock is per-database, so unrelated databases never block each other.
/// </summary>
public static class DatabaseMigrator
{
    private const long LockKey = 727_272_727;

    public static async Task MigrateAsync(
        WebHarnessDbContext db, CancellationToken cancellationToken)
    {
        await db.Database.OpenConnectionAsync(cancellationToken);
        try
        {
            await ExecuteAsync(db, $"SELECT pg_advisory_lock({LockKey})", cancellationToken);
            try
            {
                await db.Database.MigrateAsync(cancellationToken);
            }
            finally
            {
                await ExecuteAsync(db, $"SELECT pg_advisory_unlock({LockKey})", cancellationToken);
            }
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }

    private static async Task ExecuteAsync(
        WebHarnessDbContext db, string sql, CancellationToken cancellationToken)
    {
        var connection = db.Database.GetDbConnection();
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        await command.ExecuteNonQueryAsync(cancellationToken);
    }
}
