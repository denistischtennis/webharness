using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Security;

namespace WebHarness.Infrastructure.Models;

public sealed record ModelState(decimal? BudgetUsd, decimal SpendUsd, bool CredentialsActive);

public sealed record ProviderCredential(string ProviderId, string Auth, string Secret);

public sealed record WorkspaceModelAccess(
    Guid WorkspaceId,
    Guid AccountId,
    string Model,
    IReadOnlyList<string> Models);

public sealed record UsageReport(
    decimal? BudgetUsd,
    decimal SpendUsd,
    IReadOnlyList<UsageThreshold> Thresholds,
    IReadOnlyList<UsageEntry> Entries);

public sealed record UsageThreshold(string Percent, bool Reached);

public sealed record UsageEntry(
    Guid Id,
    DateTimeOffset At,
    Guid WorkspaceId,
    string Model,
    int? InputTokens,
    int? OutputTokens,
    decimal CostUsd);

public sealed partial class ModelAccountsService(
    WebHarnessDbContext db,
    GatewayConfig gateway,
    ISecretBox box,
    TimeProvider clock,
    WebHarnessOptions options)
{
    private const decimal ReservationUsd = 0.25m;
    private const int DefaultMaxOutputTokens = 8192;
    private static readonly int[] ThresholdPercents = [50, 80, 95];
    private readonly string _gatewaySecret = ValidateSecret(options.GatewaySecret);
    private readonly string? _gatewaySecretPrevious = ResolvePreviousSecret(options);

    private static string? ResolvePreviousSecret(WebHarnessOptions options)
    {
        if (options.GatewaySecretPrevious.Length == 0)
        {
            return null;
        }

        var previous = ValidateSecret(
            options.GatewaySecretPrevious, "WH_GATEWAY_SECRET_PREVIOUS");
        if (string.Equals(previous, options.GatewaySecret, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                "WH_GATEWAY_SECRET_PREVIOUS must differ from WH_GATEWAY_SECRET.");
        }

        return previous;
    }

    [GeneratedRegex("^wh_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$")]
    private static partial Regex WorkspaceKeyPattern();

    public async Task<int> ResetReservationsAsync(CancellationToken cancellationToken) =>
        await db.AccountModels
            .Where(model => model.ReservedUsd != 0)
            .ExecuteUpdateAsync(
                update => update.SetProperty(model => model.ReservedUsd, 0m),
                cancellationToken);

    public async Task EnsureAccountAsync(Guid id, CancellationToken cancellationToken)
    {
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO account_models (account_id, credentials_active)
             VALUES ({id}, true)
             ON CONFLICT (account_id) DO NOTHING
             """,
            cancellationToken);
    }

    public async Task<ModelState> ProfileAsync(Guid id, CancellationToken cancellationToken)
    {
        var row = await db.AccountModels.AsNoTracking()
            .SingleOrDefaultAsync(model => model.AccountId == id, cancellationToken);
        return row is null
            ? new ModelState(null, 0, false)
            : new ModelState(row.BudgetUsd, row.SpendUsd, row.CredentialsActive);
    }

    public async Task<IReadOnlyDictionary<Guid, ModelState>> ProfilesAsync(
        IReadOnlyList<Guid> ids,
        CancellationToken cancellationToken)
    {
        if (ids.Count == 0) return new Dictionary<Guid, ModelState>();
        var rows = await db.AccountModels.AsNoTracking()
            .Where(model => ids.Contains(model.AccountId))
            .ToListAsync(cancellationToken);
        return rows.ToDictionary(
            row => row.AccountId,
            row => new ModelState(row.BudgetUsd, row.SpendUsd, row.CredentialsActive));
    }

    public async Task<decimal> WorkspaceSpendAsync(
        Guid workspaceId,
        CancellationToken cancellationToken) =>
        await db.WorkspaceSpends.AsNoTracking()
            .Where(spend => spend.WorkspaceId == workspaceId)
            .Select(spend => spend.SpendUsd)
            .SingleOrDefaultAsync(cancellationToken);

    public async Task<bool> HealthyAsync(CancellationToken cancellationToken)
    {
        try
        {
            await db.Database.ExecuteSqlRawAsync("SELECT 1", cancellationToken);
            return true;
        }
        catch (Exception exception) when (
            exception is not OperationCanceledException)
        {
            return false;
        }
    }

    public async Task<UsageReport> UsageReportAsync(
        Guid accountId,
        UsageReportRequest filters,
        CancellationToken cancellationToken)
    {
        var query = db.UsageEvents.AsNoTracking()
            .Where(entry => entry.AccountId == accountId);
        if (filters.WorkspaceId is { } workspaceId)
            query = query.Where(entry => entry.WorkspaceId == workspaceId);
        if (!string.IsNullOrEmpty(filters.Model))
            query = query.Where(entry => entry.Model == filters.Model);
        if (filters.From is { } from)
            query = query.Where(entry => entry.At >= from);
        if (filters.To is { } to)
            query = query.Where(entry => entry.At <= to);
        var limit = Math.Clamp(filters.Limit, 1, Limits.UsageReportMax);
        var entries = await query
            .OrderByDescending(entry => entry.At)
            .Take(limit)
            .Select(entry => new UsageEntry(
                entry.Id,
                entry.At,
                entry.WorkspaceId,
                entry.Model,
                entry.InputTokens,
                entry.OutputTokens,
                entry.CostUsd))
            .ToListAsync(cancellationToken);
        var profile = await ProfileAsync(accountId, cancellationToken);
        return new UsageReport(
            profile.BudgetUsd,
            profile.SpendUsd,
            ThresholdPercents
                .Select(percent => new UsageThreshold(
                    percent.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    profile.BudgetUsd is { } budget && budget > 0 &&
                        profile.SpendUsd / budget >= percent / 100m))
                .ToList(),
            entries);
    }

    public async Task<int> DeleteUsageAsync(
        Guid accountId,
        DateTimeOffset before,
        CancellationToken cancellationToken) =>
        await db.UsageEvents
            .Where(entry => entry.AccountId == accountId && entry.At < before)
            .ExecuteDeleteAsync(cancellationToken);

    public async Task<ModelState> SetBudgetAsync(
        Guid accountId,
        decimal? budgetUsd,
        CancellationToken cancellationToken)
    {
        // One statement, so a concurrent gateway reservation cannot turn the insert
        // into a duplicate-key failure, and a brand-new row keeps the schema default
        // of inactive credentials instead of inheriting the CLR default.
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO account_models (account_id, budget_usd)
             VALUES ({accountId}, {budgetUsd})
             ON CONFLICT (account_id) DO UPDATE SET budget_usd = EXCLUDED.budget_usd
             """,
            cancellationToken);
        var row = await db.AccountModels.AsNoTracking().SingleAsync(
            model => model.AccountId == accountId,
            cancellationToken);
        return new ModelState(row.BudgetUsd, row.SpendUsd, row.CredentialsActive);
    }

    public async Task ConnectProviderAsync(
        Guid accountId,
        string providerId,
        string auth,
        string secret,
        CancellationToken cancellationToken)
    {
        var provider = gateway.Providers.FirstOrDefault(candidate => candidate.Id == providerId);
        if (provider is null || provider.Auth != auth || auth == "none")
            throw new InvalidOperationException("Unknown provider.");
        await EnsureAccountAsync(accountId, cancellationToken);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO provider_connections (account_id, provider_id, auth, credential)
             VALUES ({accountId}, {providerId}, {auth}, {box.Seal(secret)})
             ON CONFLICT (account_id, provider_id) DO UPDATE
             SET auth = EXCLUDED.auth, credential = EXCLUDED.credential, created_at = now()
             """,
            cancellationToken);
    }

    public async Task<bool> DisconnectProviderAsync(
        Guid accountId,
        string providerId,
        CancellationToken cancellationToken) =>
        await db.ProviderConnections
            .Where(connection =>
                connection.AccountId == accountId && connection.ProviderId == providerId)
            .ExecuteDeleteAsync(cancellationToken) > 0;

    public async Task<HashSet<string>> ConnectedProvidersAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var ids = await db.ProviderConnections.AsNoTracking()
            .Where(connection => connection.AccountId == accountId)
            .Select(connection => connection.ProviderId)
            .ToListAsync(cancellationToken);
        return ids.ToHashSet(StringComparer.Ordinal);
    }

    public async Task<IReadOnlyList<ProviderDefinition>> CustomProvidersAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var rows = await db.CustomProviders.AsNoTracking()
            .Where(provider => provider.AccountId == accountId)
            .OrderBy(provider => provider.Name)
            .ThenBy(provider => provider.ProviderId)
            .ToListAsync(cancellationToken);
        return rows.Select(row => new ProviderDefinition(
            row.ProviderId,
            row.Name,
            row.BaseUrl,
            row.Auth,
            row.ApiFormat,
            DeserializeModels(row.ModelsJson))).ToList();
    }

    public async Task<(IReadOnlyList<ProviderDto> Providers, IReadOnlyList<ModelDto> Models)>
        CatalogsAsync(Guid accountId, CancellationToken cancellationToken)
    {
        var custom = await CustomProvidersAsync(accountId, cancellationToken);
        var connected = await ConnectedProvidersAsync(accountId, cancellationToken);
        var providers = new List<ProviderDto>();
        var models = new List<ModelDto>();
        foreach (var provider in gateway.Providers)
        {
            providers.Add(new ProviderDto(
                provider.Id,
                provider.Name,
                provider.Auth,
                provider.Auth == "none" || connected.Contains(provider.Id),
                provider.BaseUrl,
                provider.ApiFormat,
                false));
            models.AddRange(provider.Models.Select(model => ToModelDto(
                $"{provider.Id}/{model.Id}", provider, model, false)));
        }
        foreach (var provider in custom)
        {
            providers.Add(new ProviderDto(
                provider.Id,
                provider.Name,
                provider.Auth,
                provider.Auth == "none" || connected.Contains(provider.Id),
                provider.BaseUrl,
                provider.ApiFormat,
                true));
            models.AddRange(provider.Models.Select(model => ToModelDto(
                $"{provider.Id}/{model.Id}", provider, model, true)));
        }
        return (providers, models);
    }

    public async Task SaveCustomProviderAsync(
        Guid accountId,
        CustomProviderRequest input,
        CancellationToken cancellationToken)
    {
        if (gateway.Providers.Any(provider => provider.Id == input.Id))
            throw new InvalidOperationException("Provider ID is reserved by the operator.");
        await EnsureAccountAsync(accountId, cancellationToken);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        // Serialize concurrent first-writers for the same provider: the PK-violation
        // the load-then-insert shape used to surface becomes a clean update.
        await AdvisoryLocks.LockCustomProviderAsync(
            db, accountId, input.Id, cancellationToken);
        var row = await db.CustomProviders.SingleOrDefaultAsync(
            provider => provider.AccountId == accountId && provider.ProviderId == input.Id,
            cancellationToken);
        if (row is null)
        {
            row = new CustomProvider
            {
                AccountId = accountId,
                ProviderId = input.Id,
            };
            db.CustomProviders.Add(row);
        }
        row.Name = input.Name;
        row.BaseUrl = input.BaseUrl;
        row.ApiFormat = input.ApiFormat;
        row.Auth = input.Auth;
        row.ModelsJson = JsonSerializer.Serialize(input.Models, GatewayConfigLoader.JsonOptions);
        row.UpdatedAt = clock.GetUtcNow();

        if (input.Auth == "none")
        {
            await db.ProviderConnections
                .Where(connection =>
                    connection.AccountId == accountId && connection.ProviderId == input.Id)
                .ExecuteDeleteAsync(cancellationToken);
        }
        else if (!string.IsNullOrEmpty(input.ApiKey))
        {
            var connection = await db.ProviderConnections.SingleOrDefaultAsync(
                candidate => candidate.AccountId == accountId &&
                    candidate.ProviderId == input.Id,
                cancellationToken);
            if (connection is null)
            {
                db.ProviderConnections.Add(new ProviderConnection
                {
                    AccountId = accountId,
                    ProviderId = input.Id,
                    Auth = "api_key",
                    Credential = box.Seal(input.ApiKey),
                    CreatedAt = clock.GetUtcNow(),
                });
            }
            else
            {
                connection.Auth = "api_key";
                connection.Credential = box.Seal(input.ApiKey);
                connection.CreatedAt = clock.GetUtcNow();
            }
        }

        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    public async Task<bool> DeleteCustomProviderAsync(
        Guid accountId,
        string providerId,
        CancellationToken cancellationToken)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        await db.ProviderConnections
            .Where(connection =>
                connection.AccountId == accountId && connection.ProviderId == providerId)
            .ExecuteDeleteAsync(cancellationToken);
        var deleted = await db.CustomProviders
            .Where(provider => provider.AccountId == accountId && provider.ProviderId == providerId)
            .ExecuteDeleteAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return deleted > 0;
    }

    public async Task<ResolvedAccountModel?> ResolveAccountModelAsync(
        Guid accountId,
        string id,
        CancellationToken cancellationToken)
    {
        var separator = id.IndexOf('/', StringComparison.Ordinal);
        if (separator < 1) return null;
        var providerId = id[..separator];
        var modelId = id[(separator + 1)..];
        var provider = gateway.Providers.FirstOrDefault(candidate => candidate.Id == providerId);
        ModelDefinition? model = provider?.Models.FirstOrDefault(candidate => candidate.Id == modelId);
        var customProvider = false;
        if (provider is null || model is null)
        {
            var custom = (await CustomProvidersAsync(accountId, cancellationToken))
                .FirstOrDefault(candidate => candidate.Id == providerId);
            provider = custom;
            customProvider = custom is not null;
            model = custom?.Models.FirstOrDefault(candidate => candidate.Id == modelId);
        }
        return provider is null || model is null
            ? null
            : new ResolvedAccountModel(provider, model, customProvider);
    }

    public async Task<ProviderCredential?> ProviderCredentialAsync(
        Guid accountId,
        string providerId,
        CancellationToken cancellationToken)
    {
        var row = await db.ProviderConnections.AsNoTracking()
            .SingleOrDefaultAsync(
                connection => connection.AccountId == accountId &&
                    connection.ProviderId == providerId,
                cancellationToken);
        return row is null
            ? null
            : new ProviderCredential(providerId, row.Auth, box.Open(row.Credential));
    }

    public async Task RegisterWorkspaceAsync(
        Guid accountId,
        Guid workspaceId,
        string harness,
        CancellationToken cancellationToken)
    {
        if (HarnessIds.ModelApiFormat(harness) is null)
            throw new InvalidOperationException($"Unknown workspace harness '{harness}'.");
        await EnsureAccountAsync(accountId, cancellationToken);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO model_workspaces (workspace_id, account_id, harness)
             VALUES ({workspaceId}, {accountId}, {harness})
             ON CONFLICT (workspace_id) DO UPDATE SET harness = EXCLUDED.harness
             """,
            cancellationToken);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO workspace_spend (workspace_id) VALUES ({workspaceId})
             ON CONFLICT (workspace_id) DO NOTHING
             """,
            cancellationToken);
    }

    public async Task ForgetWorkspaceAsync(Guid workspaceId, CancellationToken cancellationToken)
    {
        await db.ModelWorkspaces
            .Where(workspace => workspace.WorkspaceId == workspaceId)
            .ExecuteDeleteAsync(cancellationToken);
        await db.WorkspaceSpends
            .Where(spend => spend.WorkspaceId == workspaceId)
            .ExecuteDeleteAsync(cancellationToken);
    }

    /// <summary>
    /// Deletes model rows left behind by workspace deletions whose cleanup
    /// did not complete (keeps the gateway credential table reconciled at
    /// API startup). Returns how many model-workspace rows were removed.
    /// </summary>
    public async Task<int> ForgetOrphanedWorkspacesAsync(CancellationToken cancellationToken)
    {
        var removed = await db.ModelWorkspaces
            .Where(workspace => !db.Workspaces.Any(
                candidate => candidate.Id == workspace.WorkspaceId))
            .ExecuteDeleteAsync(cancellationToken);
        await db.WorkspaceSpends
            .Where(spend => !db.Workspaces.Any(
                candidate => candidate.Id == spend.WorkspaceId))
            .ExecuteDeleteAsync(cancellationToken);
        return removed;
    }

    public async Task<bool> RevokeAsync(Guid accountId, CancellationToken cancellationToken) =>
        await db.AccountModels
            .Where(model => model.AccountId == accountId)
            .ExecuteUpdateAsync(
                update => update.SetProperty(model => model.CredentialsActive, false),
                cancellationToken) > 0;

    public async Task<bool> RestoreAsync(Guid accountId, CancellationToken cancellationToken) =>
        await db.AccountModels
            .Where(model => model.AccountId == accountId)
            .ExecuteUpdateAsync(
                update => update.SetProperty(model => model.CredentialsActive, true),
                cancellationToken) > 0;

    public string WorkspaceKey(Guid workspaceId) =>
        Tokens.WorkspaceKey(_gatewaySecret, workspaceId);

    /// <summary>
    /// Current secret first, then the previous one while a rotation overlap
    /// is configured. Workspaces restarted during the overlap receive keys
    /// signed with the current secret; keys signed with the previous secret
    /// keep working until the overlap is removed.
    /// </summary>
    private IEnumerable<string> AcceptedGatewaySecrets()
    {
        yield return _gatewaySecret;
        if (_gatewaySecretPrevious is not null)
        {
            yield return _gatewaySecretPrevious;
        }
    }

    public static string ValidateSecret(string secret, string name = "WH_GATEWAY_SECRET")
    {
        if (Encoding.UTF8.GetByteCount(secret) < 32)
            throw new InvalidOperationException(
                $"{name} must contain at least 32 bytes.");
        if (secret.StartsWith("change-me", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                $"{name} must not be the known template value from .env.example.");
        return secret;
    }

    public async Task<WorkspaceModelAccess> AuthenticateAsync(
        string key,
        CancellationToken cancellationToken)
    {
        var match = WorkspaceKeyPattern().Match(key);
        if (!match.Success || !Guid.TryParse(match.Groups[1].Value, out var workspaceId))
            throw new InvalidOperationException("Invalid workspace credential.");
        var suppliedBytes = Encoding.UTF8.GetBytes(key);
        var accepted = false;
        foreach (var secret in AcceptedGatewaySecrets())
        {
            var expectedBytes = Encoding.UTF8.GetBytes(Tokens.WorkspaceKey(secret, workspaceId));
            if (expectedBytes.Length == suppliedBytes.Length &&
                CryptographicOperations.FixedTimeEquals(expectedBytes, suppliedBytes))
            {
                accepted = true;
                break;
            }
        }

        if (!accepted)
        {
            throw new InvalidOperationException("Invalid workspace credential.");
        }

        var row = await db.ModelWorkspaces.AsNoTracking()
            .Join(
                db.AccountModels.AsNoTracking(),
                workspace => workspace.AccountId,
                model => model.AccountId,
                (workspace, model) => new { workspace, model })
            .SingleOrDefaultAsync(
                candidate => candidate.workspace.WorkspaceId == workspaceId,
                cancellationToken);
        // Disabled accounts lose gateway access even if the separate revoke
        // toggle was not applied (they share one DB now). Rows without an
        // accounts entry (legacy/test fixtures) are governed by the flag above.
        var accountDisabled = row is not null && await db.Accounts.AsNoTracking()
            .AnyAsync(
                account => account.Id == row.workspace.AccountId && account.Disabled,
                cancellationToken);
        // A deleted workspace's credential must die with the workspace even
        // if the post-delete cleanup missed the model rows (startup sweeps
        // orphans, but this closes the window immediately).
        var workspaceExists = row is not null && await db.Workspaces.AsNoTracking()
            .AnyAsync(
                workspace => workspace.Id == workspaceId,
                cancellationToken);
        if (row is null || !workspaceExists || !row.model.CredentialsActive || accountDisabled)
            throw new InvalidOperationException(
                "Model access is not active for this account.");

        var requiredFormat = HarnessIds.ModelApiFormat(row.workspace.Harness)
            ?? throw new InvalidOperationException("Unknown workspace harness.");
        var (_, models) = await CatalogsAsync(row.workspace.AccountId, cancellationToken);
        var allowed = models
            .Where(model => model.ApiFormat == requiredFormat)
            .Select(model => model.Id)
            .ToList();
        if (allowed.Count == 0)
            throw new InvalidOperationException(
                "No model supports this workspace harness.");
        return new WorkspaceModelAccess(
            workspaceId,
            row.workspace.AccountId,
            allowed[0],
            allowed);
    }

    public async Task<bool> ReserveAsync(
        Guid accountId,
        decimal amount,
        CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(amount);
        var updated = await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             UPDATE account_models
             SET reserved_usd = reserved_usd + {amount}
             WHERE account_id = {accountId}
               AND credentials_active
               AND (budget_usd IS NULL OR spend_usd + reserved_usd + {amount} <= budget_usd)
             """,
            cancellationToken);
        return updated > 0;
    }

    public async Task SettleAsync(
        Guid accountId,
        Guid workspaceId,
        string model,
        decimal reserved,
        decimal actual,
        int? inputTokens,
        int? outputTokens,
        CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(reserved);
        ArgumentOutOfRangeException.ThrowIfNegative(actual);
        if (inputTokens is < 0 || outputTokens is < 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(inputTokens), "Token counts must not be negative.");
        }

        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        await db.Database.ExecuteSqlInterpolatedAsync(
            $"""
             UPDATE account_models
             SET reserved_usd = GREATEST(0, reserved_usd - {reserved}),
                 spend_usd = spend_usd + {actual}
             WHERE account_id = {accountId}
             """,
            cancellationToken);
        if (actual > 0)
        {
            await db.Database.ExecuteSqlInterpolatedAsync(
                $"""
                 INSERT INTO workspace_spend (workspace_id, spend_usd)
                 VALUES ({workspaceId}, {actual})
                 ON CONFLICT (workspace_id) DO UPDATE
                 SET spend_usd = workspace_spend.spend_usd + EXCLUDED.spend_usd
                 """,
                cancellationToken);
        }
        db.UsageEvents.Add(new UsageEvent
        {
            Id = Guid.NewGuid(),
            At = clock.GetUtcNow(),
            AccountId = accountId,
            WorkspaceId = workspaceId,
            Model = model,
            InputTokens = inputTokens,
            OutputTokens = outputTokens,
            CostUsd = actual,
        });
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    /// <summary>
    /// Worst-case admission reservation: requested (or model-default) output
    /// tokens at the output price, plus a capped input allowance, floored at
    /// the historical flat reservation. Sizing from price × tokens — instead
    /// of a flat $0.25 — keeps concurrent requests from multiplying past the
    /// budget when one expensive generation settles far above the reserve.
    /// </summary>
    public static decimal ReservationFor(
        ModelDefinition model,
        int? requestedMaxOutputTokens = null)
    {
        if (model.InputUsdPerMillion == 0 && model.OutputUsdPerMillion == 0)
        {
            return 0;
        }

        var outputTokens = requestedMaxOutputTokens is > 0
            ? requestedMaxOutputTokens.Value
            : (int)(model.MaxOutputTokens ?? DefaultMaxOutputTokens);
        if (model.MaxOutputTokens is { } modelMax)
        {
            outputTokens = (int)Math.Min(outputTokens, modelMax);
        }

        var outputCost = outputTokens * model.OutputUsdPerMillion / 1_000_000m;
        var inputAllowanceTokens =
            (int)Math.Min(model.ContextWindow ?? 128_000, 32_000);
        var inputCost =
            inputAllowanceTokens * model.InputUsdPerMillion / 1_000_000m;
        return Math.Max(ReservationUsd, outputCost + inputCost);
    }

    private static ModelDto ToModelDto(
        string id,
        ProviderDefinition provider,
        ModelDefinition model,
        bool custom) =>
        new(
            id,
            model.Name,
            provider.Id,
            model.Upstream,
            model.Reasoning,
            model.Efforts,
            model.ImageInput,
            model.ContextWindow,
            model.MaxOutputTokens,
            model.InputUsdPerMillion,
            model.OutputUsdPerMillion,
            provider.ApiFormat,
            custom);

    private static List<ModelDefinition> DeserializeModels(string json) =>
        JsonSerializer.Deserialize<List<CustomModelDto>>(
            json, GatewayConfigLoader.JsonOptions)
            ?.Select(model => new ModelDefinition(
                model.Id,
                model.Name,
                model.Upstream,
                model.Reasoning,
                model.Efforts,
                model.ImageInput,
                model.ContextWindow,
                model.MaxOutputTokens,
                model.InputUsdPerMillion,
                model.OutputUsdPerMillion))
            .ToList()
        ?? [];
}
