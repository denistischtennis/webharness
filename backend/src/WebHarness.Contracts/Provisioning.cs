namespace WebHarness.Contracts;

public static class Provisioning
{
    private static readonly Dictionary<string, (int Progress, string Message)> Steps = new()
    {
        ["database"] = (5, "Creating workspace record"),
        ["runtime"] = (20, "Preparing the workspace runtime"),
        ["settings"] = (35, "Applying agent settings"),
        ["skills"] = (55, "Installing Skills"),
        ["mcps"] = (75, "Configuring MCP servers"),
        ["tools"] = (90, "Activating Tools"),
        ["ready"] = (100, "Workspace ready"),
    };

    public static ProvisioningDto Value(string state, string phase, string? error = null)
    {
        var step = Steps.TryGetValue(phase, out var found) ? found : Steps["ready"];
        return new ProvisioningDto(
            state,
            phase,
            step.Progress,
            state == "failed" ? "Workspace creation failed" : step.Message,
            string.IsNullOrEmpty(error) ? null : error[..Math.Min(500, error.Length)]);
    }
}

public sealed record Actor(
    Guid Id,
    string Username,
    string Role,
    string Session,
    DateTimeOffset ExpiresAt);
