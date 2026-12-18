using System.Text.Json.Serialization;

namespace WebHarness.Contracts;

public static class Limits
{
    public const int UsernameMax = 64;
    public const int PasswordMax = 256;
    public const int NewPasswordMin = 8;
    public const int WorkspaceNameMax = 80;
    public const int SessionNameMax = 80;
    public const int WorkspacePathMax = 1024;
    public const int UsageReportMax = 1000;
    public const long ToolArchiveAbsoluteMaxBytes = 2L * 1024 * 1024 * 1024;
    // global-tools-sync bodies are metadata only (archives stay on disk).
    public const int ToolSyncMetadataBodyLimit = 4 * 1024 * 1024;
    public const int WorkspaceUploadChunkBytes = 8 * 1024 * 1024;
    public const int WorkspaceUploadBodyLimit =
        ((WorkspaceUploadChunkBytes + 2) / 3) * 4 + 256 * 1024;
    public const int GlobalBodyLimit = 12 * 1024 * 1024;
}

public sealed record PublicAccountDto(
    Guid Id,
    string Username,
    string Role,
    decimal? BudgetUsd,
    decimal SpendUsd,
    bool CredentialsActive);

public sealed record WorkspaceSessionDto(
    Guid Id,
    string Name,
    DateTimeOffset? ArchivedAt,
    string Folder);

public sealed record ProvisioningDto(
    string State,
    string Phase,
    int Progress,
    string Message,
    string? Error);

public sealed record PublicWorkspaceDto(
    Guid Id,
    string Name,
    string OwnerUsername,
    string Harness,
    string Isolation,
    bool AutoStop,
    IReadOnlyList<string> Ports,
    bool VpnEnabled,
    Guid? VpnId,
    string VpnName,
    ProvisioningDto Provisioning,
    IReadOnlyList<WorkspaceSessionDto> Sessions);

public sealed record PublicVpnWorkspaceDto(Guid Id, string Name, bool Enabled);

public sealed record PublicVpnDto(
    Guid Id,
    string Name,
    string Gateway,
    string Username,
    string Config,
    string Auth,
    IReadOnlyList<PublicVpnWorkspaceDto> Workspaces);

public sealed record HarnessDto(
    string Id,
    string Name,
    string AgentName,
    string Protocol,
    IReadOnlyList<string> Capabilities);

public sealed record ModelDto(
    string Id,
    string Name,
    string ProviderId,
    string Upstream,
    bool Reasoning,
    IReadOnlyList<string> Efforts,
    bool ImageInput,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    long? ContextWindow,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    long? MaxOutputTokens,
    decimal InputUsdPerMillion,
    decimal OutputUsdPerMillion,
    string ApiFormat,
    bool Custom);

public sealed record ProviderDto(
    string Id,
    string Name,
    string Auth,
    bool Connected,
    string BaseUrl,
    string ApiFormat,
    bool Custom);

/// <summary>Identity of the browser bundle in <c>dist/version.json</c>.</summary>
public sealed record WebVersionDto(string? Version, string? GitSha, string? BuiltAt);

public sealed record PortalStateDto(
    string Mode,
    PublicAccountDto? Account,
    IReadOnlyList<PublicWorkspaceDto> Workspaces,
    IReadOnlyList<HarnessDto> Harnesses,
    IReadOnlyList<ModelDto> Models,
    IReadOnlyList<ProviderDto> Providers,
    string ServerVersion,
    WebVersionDto? WebVersion);

public sealed record DiagnosticWorkspaceDto(
    Guid Id,
    string Name,
    string Harness,
    string Container,
    string Runner,
    string? Image,
    string? BundleVersion,
    string? HarnessVersion,
    string? Mcp);

public sealed record ApiMetricsDto(
    long HttpRequests,
    long ProvisioningCompleted,
    double ProvisioningAverageMs,
    long WorkspacesCreated,
    long WorkspacesDeleted,
    long SseConnected,
    long SseDisconnected);

public sealed record RuntimeMetricsDto(
    long Starts,
    long Stops,
    long Deletes,
    long IdleStops,
    long Migrations);

public sealed record GatewayMetricsDto(
    long Requests,
    long UpstreamErrors,
    long Settlements,
    long ReservationsReset,
    double AverageLatencyMs,
    long SettlementFailures);

/// <summary>Content-free operational counters from each host process.</summary>
public sealed record MetricsDto(
    ApiMetricsDto Api,
    RuntimeMetricsDto? Runtime,
    GatewayMetricsDto? Gateway);

public sealed record DiagnosticReportDto(
    DateTimeOffset GeneratedAt,
    string Api,
    string Database,
    string Runtime,
    string ModelGateway,
    string NodeVersion,
    IReadOnlyList<DiagnosticWorkspaceDto> Workspaces,
    string ApiVersion,
    string? RuntimeVersion,
    WebVersionDto? WebVersion,
    MetricsDto? Metrics);

public sealed record LoginRequest(string Username, string Password);

public sealed record RedeemRequest(string Code, string Password);

public sealed record InviteRequest(string Username);

public sealed record InviteResultDto(string Code, DateTimeOffset ExpiresAt);

public sealed record AdminAccountDto(
    Guid Id,
    string Username,
    string Role,
    decimal? BudgetUsd,
    decimal SpendUsd,
    bool CredentialsActive,
    bool Disabled,
    int? WorkspaceLimit,
    int WorkspaceCount);

public sealed record VpnsResponseDto(IReadOnlyList<PublicVpnDto> Vpns);

public sealed record UsageDeleteResultDto(int Deleted);

public sealed record ProviderTestResultDto(bool Ok, int? Status);

public sealed record AccountBudgetDto(
    decimal? BudgetUsd,
    decimal SpendUsd,
    bool CredentialsActive);

public sealed record MigrationPlanDto(
    string CurrentIsolation,
    string EnvironmentLabel,
    string EnvironmentName,
    long HomeBytes,
    string TargetIsolation,
    IReadOnlyList<string> Steps);

public sealed record AdminAccountRow(
    Guid Id,
    string Username,
    string Role,
    bool Disabled,
    int? WorkspaceLimit,
    int WorkspaceCount);

public sealed record AuditEntryDto(
    long Id,
    DateTimeOffset At,
    string ActorUsername,
    string Action,
    string Target,
    string Outcome);

public sealed record CreateWorkspaceRequest(string Name, string Harness, string Isolation = "sandbox");

public sealed record CreateSessionRequest(
    string? Name,
    string? Draft,
    Guid? SourceSessionId,
    string? SourceMessageId,
    string? Folder);

public sealed record RenameSessionRequest(string Name);

public sealed record DeleteSessionRequest(bool? Native);

public sealed record WorkspaceAutoStopRequest([property: JsonRequired] bool Enabled);

public sealed record WorkspacePortsRequest(IReadOnlyList<string> Ports);

/// <summary>
/// Null/absent target means upgrade the current environment in place
/// (new container image or sandbox template); a value different from the
/// workspace's current isolation migrates between backends instead.
/// </summary>
public sealed record MigrateWorkspaceRequest(string? TargetIsolation = null);

public sealed record WorkspaceVpnRequest(
    [property: JsonRequired] Guid? VpnId,
    [property: JsonRequired] bool Enabled);

public sealed record CreateVpnRequest(string Name, string Config, string Auth = "");

public sealed record VpnWorkspaceRequest(Guid WorkspaceId);

public sealed record AccountBudgetRequest([property: JsonRequired] decimal? BudgetUsd);

public sealed record AccountWorkspaceLimitRequest(
    [property: JsonRequired] int? WorkspaceLimit);

public sealed record ProviderConnectRequest(string ProviderId, string ApiKey);

public sealed record CustomModelDto(
    string Id,
    string Name,
    string Upstream,
    bool Reasoning,
    IReadOnlyList<string> Efforts,
    bool ImageInput,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    long? ContextWindow,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    long? MaxOutputTokens,
    decimal InputUsdPerMillion,
    decimal OutputUsdPerMillion);

public sealed record CustomProviderRequest(
    string Id,
    string Name,
    string BaseUrl,
    string ApiFormat,
    string Auth,
    string? ApiKey,
    IReadOnlyList<CustomModelDto> Models);

public sealed record CustomProviderTestRequest(
    string BaseUrl,
    string ApiFormat,
    string Auth,
    string? ApiKey);

public sealed record UsageReportRequest(
    Guid? WorkspaceId,
    string? Model,
    DateTimeOffset? From,
    DateTimeOffset? To,
    int Limit = 200);

public sealed record UsageDeleteRequest(string Before);

public sealed record AccountSettingRequest(
    string Id,
    System.Text.Json.JsonElement Value,
    [property: JsonRequired] string? Harness);

public sealed record GlobalSkillDto(
    string Name,
    string Description,
    bool Preloaded);

public sealed record GlobalSkillsDto(
    IReadOnlyList<GlobalSkillDto> Items,
    int WorkspaceCount);

public sealed record GlobalMcpDto(
    string Id,
    string Name,
    string Description,
    IReadOnlyList<string> Harnesses,
    bool Preloaded,
    bool Enabled);

public sealed record GlobalMcpsDto(
    IReadOnlyList<GlobalMcpDto> Items,
    int WorkspaceCount);

public sealed record GlobalToolDto(
    string Id,
    string Name,
    string Description,
    string Version,
    IReadOnlyList<string> Commands,
    bool Preloaded,
    bool Enabled);

public sealed record GlobalToolsDto(
    IReadOnlyList<GlobalToolDto> Items,
    int WorkspaceCount);

public sealed record GlobalToolSyncDto(
    string Id,
    string Name,
    string Description,
    string Version,
    IReadOnlyList<ToolCommandDto> Commands,
    string? Setup);

public sealed record ToolCommandDto(string Name, string Path);

public sealed record GlobalMcpsRequest(IReadOnlyList<string> Enabled);

public sealed record GlobalToolsRequest(IReadOnlyList<string> Enabled);

public sealed record GlobalSkillInstallRequest(string Archive);

public sealed record GlobalSkillRemoveRequest(string Name);

public sealed record GlobalMcpInstallRequest(string Archive);

public sealed record GlobalMcpRemoveRequest(string Id);

public sealed record GlobalToolRemoveRequest(string Id);

public sealed record ManagedExtensionsRequest(IReadOnlyList<string> Enabled);

public sealed record TaskRunRequest(string Command);

public sealed record EmptyRequest;

public sealed record WorkspacePathRequest(string Path);

public sealed record WorkspaceDownloadRequest(string Path, string Disposition);

public sealed record WorkspaceMkdirRequest(string Path);

public sealed record WorkspaceUploadRequest(string Path, string Content, long? Offset, bool? Eof);

public sealed record WorkspaceFileSearchRequest(string Query);

public sealed record PromptFileDto(Guid? Id, string Name, string Mime, string Data);

public sealed record PromptRequest(
    Guid Id,
    string Text,
    IReadOnlyList<PromptFileDto>? Files);

public sealed record SteerRequest(
    Guid Id,
    string Text,
    IReadOnlyList<PromptFileDto>? Files,
    string? Queue);

public sealed record PermissionRequest(Guid Id, string OptionId);

public sealed record SessionTargetRequest(Guid Id);

public sealed record SessionConfigRequest(string Id, System.Text.Json.JsonElement Value);

public sealed record SessionHistoryRequest(
    long? Cursor,
    string? Direction,
    int? Limit,
    string? Query);

public sealed record SubagentActionRequest(
    string Action,
    string Id,
    string? Message,
    string? Priority);

public sealed record TerminalInputRequest(string Data);

public sealed record TerminalResizeRequest(int Cols, int Rows);

public sealed record GitDiffRequest(string Path, string Area);
