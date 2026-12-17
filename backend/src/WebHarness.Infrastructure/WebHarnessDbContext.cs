using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;
using WebHarness.Domain;

namespace WebHarness.Infrastructure;

public sealed class WebHarnessDbContext(DbContextOptions<WebHarnessDbContext> options)
    : DbContext(options)
{
    public DbSet<Account> Accounts => Set<Account>();
    public DbSet<AccountSession> AccountSessions => Set<AccountSession>();
    public DbSet<Invitation> Invitations => Set<Invitation>();
    public DbSet<AuditEntry> AuditEntries => Set<AuditEntry>();
    public DbSet<Workspace> Workspaces => Set<Workspace>();
    public DbSet<WorkspaceSession> WorkspaceSessions => Set<WorkspaceSession>();
    public DbSet<Vpn> Vpns => Set<Vpn>();
    public DbSet<AccountHarnessSetting> AccountHarnessSettings => Set<AccountHarnessSetting>();
    public DbSet<AccountModel> AccountModels => Set<AccountModel>();
    public DbSet<ModelWorkspace> ModelWorkspaces => Set<ModelWorkspace>();
    public DbSet<WorkspaceSpend> WorkspaceSpends => Set<WorkspaceSpend>();
    public DbSet<ProviderConnection> ProviderConnections => Set<ProviderConnection>();
    public DbSet<CustomProvider> CustomProviders => Set<CustomProvider>();
    public DbSet<UsageEvent> UsageEvents => Set<UsageEvent>();

    // Degrade like the TS #parsePorts instead of poisoning every workspace query.
    private static List<string> DeserializePorts(string value)
    {
        try
        {
            return JsonSerializer.Deserialize<List<string>>(
                value, (JsonSerializerOptions?)null) ?? new List<string>();
        }
        catch (JsonException)
        {
            return new List<string>();
        }
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasDefaultSchema("public");

        modelBuilder.Entity<Account>(entity =>
        {
            entity.ToTable("accounts");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Username).HasMaxLength(64).IsRequired();
            entity.HasIndex(x => x.Username).IsUnique();
            entity.Property(x => x.Role).HasMaxLength(16).IsRequired();
            entity.ToTable(t => t.HasCheckConstraint(
                "accounts_role_check",
                "role IN ('admin', 'owner')"));
            entity.ToTable(t => t.HasCheckConstraint(
                "accounts_workspace_limit_check",
                "workspace_limit IS NULL OR workspace_limit >= 0"));
        });

        modelBuilder.Entity<AccountSession>(entity =>
        {
            entity.ToTable("account_sessions");
            entity.HasKey(x => x.TokenHash);
            entity.Property(x => x.TokenHash).HasMaxLength(64);
            entity.HasOne(x => x.Account)
                .WithMany(x => x.Sessions)
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            entity.HasIndex(x => new { x.AccountId, x.ExpiresAt });
        });

        modelBuilder.Entity<Invitation>(entity =>
        {
            entity.ToTable("invitations");
            entity.HasKey(x => x.TokenHash);
            entity.Property(x => x.TokenHash).HasMaxLength(64);
            entity.Property(x => x.Username).HasMaxLength(64).IsRequired();
            entity.HasIndex(x => x.Username).IsUnique();
            entity.Property(x => x.Role).HasMaxLength(16);
            entity.ToTable(t => t.HasCheckConstraint(
                "invitations_role_check",
                "role IN ('admin', 'owner')"));
        });

        modelBuilder.Entity<AuditEntry>(entity =>
        {
            entity.ToTable("audit");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Id).UseIdentityAlwaysColumn();
            entity.Property(x => x.ActorUsername).HasMaxLength(64);
            entity.Property(x => x.Action).HasMaxLength(100);
            entity.Property(x => x.Target).HasMaxLength(200);
            entity.Property(x => x.Outcome).HasMaxLength(16);
            entity.ToTable(t => t.HasCheckConstraint(
                "audit_outcome_check",
                "outcome IN ('success', 'denied', 'failed')"));
            entity.HasIndex(x => x.Id).IsDescending();
        });

        modelBuilder.Entity<Workspace>(entity =>
        {
            entity.ToTable("workspaces");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Name).HasMaxLength(80).IsRequired();
            entity.Property(x => x.Harness).HasMaxLength(32).IsRequired();
            entity.Property(x => x.Isolation).HasMaxLength(16).IsRequired();
            var ports = entity.Property(x => x.Ports)
                .HasColumnType("jsonb")
                .HasConversion(
                    value => JsonSerializer.Serialize(value, (JsonSerializerOptions?)null),
                    value => DeserializePorts(value));
            ports.Metadata.SetValueComparer(new ValueComparer<List<string>>(
                (left, right) => left != null && right != null
                    ? left.SequenceEqual(right, StringComparer.Ordinal)
                    : left == right,
                value => value.Aggregate(
                    0,
                    (hash, item) => HashCode.Combine(hash, item.GetHashCode(StringComparison.Ordinal))),
                value => value.ToList()));
            entity.Property(x => x.ProvisioningState).HasMaxLength(32);
            entity.Property(x => x.ProvisioningPhase).HasMaxLength(32);
            entity.Property(x => x.ProvisioningError).HasMaxLength(500);
            entity.HasOne(x => x.Owner)
                .WithMany(x => x.Workspaces)
                .HasForeignKey(x => x.OwnerId)
                .OnDelete(DeleteBehavior.Restrict);
            entity.HasOne(x => x.Vpn)
                .WithMany()
                .HasForeignKey(x => x.VpnId)
                .OnDelete(DeleteBehavior.SetNull);
            entity.ToTable(t => t.HasCheckConstraint(
                "workspaces_isolation_check",
                "isolation IN ('sandbox', 'container')"));
            entity.ToTable(t => t.HasCheckConstraint(
                "workspaces_harness_check",
                "harness IN ('omp', 'grok')"));
            entity.HasIndex(x => x.OwnerId);
            entity.Property<uint>("xmin")
                .HasColumnName("xmin")
                .HasColumnType("xid")
                .ValueGeneratedOnAddOrUpdate()
                .IsConcurrencyToken();
        });

        modelBuilder.Entity<WorkspaceSession>(entity =>
        {
            entity.ToTable("workspace_sessions");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Name).HasMaxLength(80).IsRequired();
            entity.Property(x => x.Folder).HasMaxLength(1024).IsRequired();
            entity.HasOne(x => x.Workspace)
                .WithMany(x => x.Sessions)
                .HasForeignKey(x => x.WorkspaceId)
                .OnDelete(DeleteBehavior.Cascade);
            entity.HasIndex(x => new { x.WorkspaceId, x.ArchivedAt, x.CreatedAt, x.Id });
        });

        modelBuilder.Entity<Vpn>(entity =>
        {
            entity.ToTable("vpns");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Name).HasMaxLength(80).IsRequired();
            entity.Property(x => x.Config).IsRequired();
            entity.Property(x => x.Auth).IsRequired();
            entity.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            entity.HasIndex(x => x.AccountId);
        });

        modelBuilder.Entity<AccountHarnessSetting>(entity =>
        {
            entity.ToTable("account_harness_settings");
            entity.HasKey(x => new { x.AccountId, x.Harness });
            entity.Property(x => x.Harness).HasMaxLength(32);
            entity.Property(x => x.Settings).HasColumnType("jsonb").IsRequired();
            entity.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<AccountModel>(entity =>
        {
            entity.ToTable("account_models");
            entity.HasKey(x => x.AccountId);
            entity.Property(x => x.BudgetUsd).HasPrecision(14, 6);
            entity.Property(x => x.SpendUsd).HasPrecision(14, 6);
            entity.Property(x => x.ReservedUsd).HasPrecision(14, 6);
            entity.ToTable(t => t.HasCheckConstraint(
                "account_models_budget_check",
                "budget_usd IS NULL OR budget_usd >= 0"));
            entity.ToTable(t => t.HasCheckConstraint(
                "account_models_spend_check",
                "spend_usd >= 0 AND reserved_usd >= 0"));
        });

        modelBuilder.Entity<ModelWorkspace>(entity =>
        {
            entity.ToTable("model_workspaces");
            entity.HasKey(x => x.WorkspaceId);
            entity.Property(x => x.Harness).HasMaxLength(32);
            entity.HasIndex(x => x.AccountId);
        });

        modelBuilder.Entity<WorkspaceSpend>(entity =>
        {
            entity.ToTable("workspace_spend");
            entity.HasKey(x => x.WorkspaceId);
            entity.Property(x => x.SpendUsd).HasPrecision(14, 6);
            entity.ToTable(t => t.HasCheckConstraint(
                "workspace_spend_check",
                "spend_usd >= 0"));
        });

        modelBuilder.Entity<ProviderConnection>(entity =>
        {
            entity.ToTable("provider_connections");
            entity.HasKey(x => new { x.AccountId, x.ProviderId });
            entity.Property(x => x.ProviderId).HasMaxLength(100);
            entity.Property(x => x.Auth).HasMaxLength(16);
            entity.ToTable(t => t.HasCheckConstraint(
                "provider_connections_auth_check",
                "auth IN ('api_key', 'oauth')"));
        });

        modelBuilder.Entity<CustomProvider>(entity =>
        {
            entity.ToTable("custom_providers");
            entity.HasKey(x => new { x.AccountId, x.ProviderId });
            entity.Property(x => x.ProviderId).HasMaxLength(100);
            entity.Property(x => x.Name).HasMaxLength(200);
            entity.Property(x => x.BaseUrl).HasMaxLength(2048);
            entity.Property(x => x.ApiFormat).HasMaxLength(16);
            entity.Property(x => x.Auth).HasMaxLength(16);
            entity.Property(x => x.ModelsJson);
            entity.ToTable(t => t.HasCheckConstraint(
                "custom_providers_format_check",
                "api_format IN ('openai', 'anthropic')"));
            entity.ToTable(t => t.HasCheckConstraint(
                "custom_providers_auth_check",
                "auth IN ('api_key', 'none')"));
        });

        modelBuilder.Entity<UsageEvent>(entity =>
        {
            entity.ToTable("usage_events");
            entity.HasKey(x => x.Id);
            entity.Property(x => x.Model).HasMaxLength(200);
            entity.Property(x => x.CostUsd).HasPrecision(14, 6);
            entity.ToTable(t => t.HasCheckConstraint(
                "usage_events_tokens_check",
                "(input_tokens IS NULL OR input_tokens >= 0) AND (output_tokens IS NULL OR output_tokens >= 0)"));
            entity.ToTable(t => t.HasCheckConstraint(
                "usage_events_cost_check",
                "cost_usd >= 0"));
            entity.HasIndex(x => new { x.AccountId, x.At }).IsDescending(false, true);
        });

    }
}
