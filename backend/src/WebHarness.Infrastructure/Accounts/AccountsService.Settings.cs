using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;

namespace WebHarness.Infrastructure.Accounts;

public sealed partial class AccountsService
{
    public async Task<string?> HarnessSettingsAsync(
        Actor actor,
        string harness,
        CancellationToken cancellationToken) =>
        await db.AccountHarnessSettings.AsNoTracking()
            .Where(setting => setting.AccountId == actor.Id && setting.Harness == harness)
            .Select(setting => setting.Settings)
            .SingleOrDefaultAsync(cancellationToken);

    public async Task SaveHarnessSettingsAsync(
        Actor actor,
        string harness,
        string settings,
        CancellationToken cancellationToken) =>
        await SaveHarnessSettingsForAccountAsync(
            actor.Id, harness, settings, cancellationToken);

    public async Task<string?> HarnessSettingsForAccountAsync(
        Guid accountId,
        string harness,
        CancellationToken cancellationToken) =>
        await db.AccountHarnessSettings.AsNoTracking()
            .Where(setting => setting.AccountId == accountId && setting.Harness == harness)
            .Select(setting => setting.Settings)
            .SingleOrDefaultAsync(cancellationToken);

    public async Task SaveHarnessSettingsForAccountAsync(
        Guid accountId,
        string harness,
        string settings,
        CancellationToken cancellationToken)
    {
        // Atomic upsert (the TS INSERT ... ON CONFLICT shape): concurrent first
        // writers must not surface a PK violation.
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO account_harness_settings (account_id, harness, settings)
             VALUES ({accountId}, {harness}, CAST({settings} AS jsonb))
             ON CONFLICT (account_id, harness)
             DO UPDATE SET settings = EXCLUDED.settings
             """,
            cancellationToken);
        db.ChangeTracker.Clear();
    }

    public async Task<IReadOnlyList<AuditEntryDto>> RecentAuditAsync(
        CancellationToken cancellationToken)
    {
        return await db.AuditEntries.AsNoTracking()
            .OrderByDescending(entry => entry.Id)
            .Take(100)
            .Select(entry => new AuditEntryDto(
                entry.Id,
                entry.At,
                entry.ActorUsername,
                entry.Action,
                entry.Target,
                entry.Outcome))
            .ToListAsync(cancellationToken);
    }

    public async Task AuditAsync(
        string actorUsername,
        string action,
        string target,
        string outcome,
        CancellationToken cancellationToken)
    {
        db.AuditEntries.Add(NewAudit(clock.GetUtcNow(), actorUsername, action, target, outcome));
        await db.SaveChangesAsync(cancellationToken);
    }

    private void Audit(string actorUsername, string action, string target) =>
        db.AuditEntries.Add(NewAudit(clock.GetUtcNow(), actorUsername, action, target, "success"));

    private static AuditEntry NewAudit(
        DateTimeOffset at,
        string actorUsername,
        string action,
        string target,
        string outcome) =>
        new()
        {
            At = at,
            ActorUsername = actorUsername,
            Action = action,
            Target = target,
            Outcome = outcome,
        };
}
