using System.Text.Json;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure;

/// <summary>
/// Reads <c>dist/version.json</c>, written by <c>scripts/write-version.mjs</c>
/// on every browser build. Returns null when the bundle was built without the
/// stamp (older build tooling) so version reporting stays best-effort and
/// never blocks serving the portal or diagnostics.
/// </summary>
public static class WebVersionReader
{
    public static WebVersionDto? Read()
    {
        try
        {
            var path = Path.Combine(WebHarnessOptions.ResolvePath("dist"), "version.json");
            if (!File.Exists(path))
            {
                return null;
            }

            using var document = JsonDocument.Parse(File.ReadAllText(path));
            var root = document.RootElement;
            return new WebVersionDto(
                StringValue(root, "version"),
                StringValue(root, "gitSha"),
                StringValue(root, "builtAt"));
        }
        catch (Exception exception) when (
            exception is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string? StringValue(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
}
