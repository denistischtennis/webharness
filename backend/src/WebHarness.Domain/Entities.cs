namespace WebHarness.Domain;

public static class Roles
{
    public const string Admin = "admin";
    public const string Owner = "owner";
}

public static class HarnessIds
{
    public const string Omp = "omp";
    public const string Grok = "grok";

    public static readonly string[] All = [Omp, Grok];

    /// <summary>
    /// The upstream API format each known harness speaks. Unknown values return
    /// null so callers reject them instead of silently serving the OpenAI catalog.
    /// </summary>
    public static string? ModelApiFormat(string harness) => harness switch
    {
        Omp => "openai",
        Grok => "openai",
        _ => null,
    };
}

public static class Isolations
{
    public const string Sandbox = "sandbox";
    public const string Container = "container";
}

public static class ProvisioningStates
{
    public const string Provisioning = "provisioning";
    public const string Ready = "ready";
    public const string Failed = "failed";
}

public static class ProvisioningPhases
{
    public const string Database = "database";
    public const string Runtime = "runtime";
    public const string Settings = "settings";
    public const string Skills = "skills";
    public const string Mcps = "mcps";
    public const string Tools = "tools";
    public const string Migrate = "migrate";
    public const string Ready = "ready";
}

public sealed class Account
{
    public Guid Id { get; set; }
    public string Username { get; set; } = "";
    public string Role { get; set; } = Roles.Owner;
    public string PasswordHash { get; set; } = "";
    public string PasswordScheme { get; set; } = "scrypt";
    public string Salt { get; set; } = "";
    public bool Disabled { get; set; }
    public int? WorkspaceLimit { get; set; }
    public DateTimeOffset CreatedAt { get; set; }

    public ICollection<Workspace> Workspaces { get; set; } = [];
    public ICollection<AccountSession> Sessions { get; set; } = [];
}

public sealed class AccountSession
{
    public string TokenHash { get; set; } = "";
    public Guid AccountId { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }

    public Account? Account { get; set; }
}

public sealed class Invitation
{
    public string TokenHash { get; set; } = "";
    public string Username { get; set; } = "";
    public string Role { get; set; } = Roles.Owner;
    public DateTimeOffset ExpiresAt { get; set; }
}

public sealed class AuditEntry
{
    public long Id { get; set; }
    public DateTimeOffset At { get; set; }
    public string ActorUsername { get; set; } = "";
    public string Action { get; set; } = "";
    public string Target { get; set; } = "";
    public string Outcome { get; set; } = "success";
}

public sealed class Workspace
{
    public Guid Id { get; set; }
    public Guid OwnerId { get; set; }
    public string Name { get; set; } = "Workspace";
    public string Harness { get; set; } = HarnessIds.Omp;
    public string Isolation { get; set; } = Isolations.Sandbox;
    public bool AutoStop { get; set; } = true;
    public List<string> Ports { get; set; } = [];
    public Guid? VpnId { get; set; }
    public bool VpnEnabled { get; set; } = true;
    public string ProvisioningState { get; set; } = ProvisioningStates.Ready;
    public string ProvisioningPhase { get; set; } = ProvisioningPhases.Ready;
    public string? ProvisioningError { get; set; }
    public DateTimeOffset CreatedAt { get; set; }

    public Account? Owner { get; set; }
    public Vpn? Vpn { get; set; }
    public ICollection<WorkspaceSession> Sessions { get; set; } = [];
}

public sealed class WorkspaceSession
{
    public Guid Id { get; set; }
    public Guid WorkspaceId { get; set; }
    public string Name { get; set; } = "";
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset? ArchivedAt { get; set; }
    public string Folder { get; set; } = "";

    public Workspace? Workspace { get; set; }
}

public sealed class Vpn
{
    public Guid Id { get; set; }
    public Guid AccountId { get; set; }
    public string Name { get; set; } = "";
    public string Config { get; set; } = "";
    public string Auth { get; set; } = "";
    public DateTimeOffset CreatedAt { get; set; }

    public Account? Account { get; set; }
}

public sealed class AccountHarnessSetting
{
    public Guid AccountId { get; set; }
    public string Harness { get; set; } = HarnessIds.Omp;
    public string Settings { get; set; } = "";

    public Account? Account { get; set; }
}

public sealed class AccountModel
{
    public Guid AccountId { get; set; }
    public decimal? BudgetUsd { get; set; }
    public decimal SpendUsd { get; set; }
    public decimal ReservedUsd { get; set; }
    public bool CredentialsActive { get; set; } = true;
}

public sealed class ModelWorkspace
{
    public Guid WorkspaceId { get; set; }
    public Guid AccountId { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public string Harness { get; set; } = HarnessIds.Omp;
}

public sealed class WorkspaceSpend
{
    public Guid WorkspaceId { get; set; }
    public decimal SpendUsd { get; set; }
}

public sealed class ProviderConnection
{
    public Guid AccountId { get; set; }
    public string ProviderId { get; set; } = "";
    public string Auth { get; set; } = "api_key";
    public string Credential { get; set; } = "";
    public DateTimeOffset CreatedAt { get; set; }
}

public sealed class CustomProvider
{
    public Guid AccountId { get; set; }
    public string ProviderId { get; set; } = "";
    public string Name { get; set; } = "";
    public string BaseUrl { get; set; } = "";
    public string ApiFormat { get; set; } = "openai";
    public string Auth { get; set; } = "api_key";
    public string ModelsJson { get; set; } = "[]";
    public DateTimeOffset UpdatedAt { get; set; }
}

public sealed class UsageEvent
{
    public Guid Id { get; set; }
    public DateTimeOffset At { get; set; }
    public Guid AccountId { get; set; }
    public Guid WorkspaceId { get; set; }
    public string Model { get; set; } = "";
    public int? InputTokens { get; set; }
    public int? OutputTokens { get; set; }
    public decimal CostUsd { get; set; }
}

