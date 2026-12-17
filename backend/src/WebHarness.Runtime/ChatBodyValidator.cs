using System.Text.Json;
using System.Text.RegularExpressions;

namespace WebHarness.Runtime;

/// <summary>
/// Structural equivalents of the zod postSchemas in the TS runtime (chat.ts),
/// covering required fields, types, bounds, and strict-extra-key rejection.
/// The runner still re-validates; this is the cheap boundary before any
/// workspace is touched or started.
/// </summary>
internal static partial class ChatBodyValidator
{
    // Structural equivalents of the zod postSchemas in the TS runtime (chat.ts),
    // covering required fields, types, bounds, and strict-extra-key rejection.
    public static bool ValidatePostBody(string route, JsonElement root)
    {
        static bool OnlyProps(JsonElement obj, params string[] allowed) =>
            obj.EnumerateObject().All(p => allowed.Contains(p.Name, StringComparer.Ordinal));
        static bool HasProps(JsonElement obj, params string[] required) =>
            required.All(name => obj.TryGetProperty(name, out _));
        static string? Str(JsonElement obj, string name) =>
            obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString()
                : null;
        static bool StrLen(JsonElement obj, string name, int min, int max) =>
            Str(obj, name) is { } s && s.Length >= min && s.Length <= max;
        static bool Uuid(JsonElement obj, string name) =>
            Str(obj, name) is { } s && s.Length == 36 && Guid.TryParse(s, out _);
        static bool ValidPath(string? path) =>
            path is { Length: <= 1024 } &&
            !path.StartsWith('/') &&
            !path.Split('/').Contains("..");
        static bool IntIn(JsonElement obj, string name, long min, long max) =>
            obj.TryGetProperty(name, out var v) &&
            v.ValueKind == JsonValueKind.Number &&
            v.TryGetInt64(out var n) && n >= min && n <= max;

        switch (route)
        {
            case "stop":
            case "reconnect":
            case "git-status":
            case "terminal-open":
            case "terminal-close":
            case "extensions-test":
            case "extensions-upgrade":
            case "extensions-rollback":
                return !root.EnumerateObject().Any();
            case "prompt":
            case "steer":
                {
                    if (!OnlyProps(root, "id", "text", "files", "queue") ||
                        !Uuid(root, "id") ||
                        Str(root, "text") is not { } text ||
                        text.Trim().Length > 32_768)
                    {
                        return false;
                    }
                    if (route == "steer" &&
                        Str(root, "queue") is not ("steering" or "followUp"))
                    {
                        return false;
                    }
                    var fileCount = 0;
                    if (root.TryGetProperty("files", out var files))
                    {
                        if (files.ValueKind != JsonValueKind.Array) return false;
                        foreach (var file in files.EnumerateArray())
                        {
                            fileCount++;
                            if (file.ValueKind != JsonValueKind.Object ||
                                !OnlyProps(file, "id", "name", "mime", "data") ||
                                !StrLen(file, "name", 1, 200) ||
                                !StrLen(file, "mime", 0, 200) ||
                                !StrLen(file, "data", 1, 2_800_000) ||
                                (file.TryGetProperty("id", out _) && !Uuid(file, "id")))
                            {
                                return false;
                            }
                        }
                        if (fileCount > 4) return false;
                    }
                    return text.Trim().Length > 0 || fileCount > 0;
                }
            case "permission":
                return OnlyProps(root, "id", "optionId") &&
                    Uuid(root, "id") && StrLen(root, "optionId", 1, 256);
            case "cancel":
                return OnlyProps(root, "id") && Uuid(root, "id");
            case "config":
                return OnlyProps(root, "id", "value") &&
                    StrLen(root, "id", 1, 256) &&
                    root.TryGetProperty("value", out var configValue) &&
                    (configValue.ValueKind == JsonValueKind.True ||
                     configValue.ValueKind == JsonValueKind.False ||
                     (configValue.ValueKind == JsonValueKind.String &&
                      (configValue.GetString()?.Length ?? 0) <= 512));
            case "subagent":
                {
                    if (!StrLen(root, "id", 1, 256)) return false;
                    return Str(root, "action") switch
                    {
                        "cancel" or "retry" =>
                            OnlyProps(root, "action", "id"),
                        "steer" =>
                            OnlyProps(root, "action", "id", "message") &&
                            Str(root, "message") is { } m &&
                            m.Trim().Length is >= 1 and <= 8_000,
                        "priority" =>
                            OnlyProps(root, "action", "id", "priority") &&
                            Str(root, "priority") is ("low" or "medium" or "high"),
                        _ => false,
                    };
                }
            case "history":
                return OnlyProps(root, "cursor", "direction", "limit", "query") &&
                    (!root.TryGetProperty("cursor", out _) || IntIn(root, "cursor", 0, long.MaxValue)) &&
                    (!root.TryGetProperty("direction", out _) ||
                        Str(root, "direction") is ("forward" or "backward")) &&
                    (!root.TryGetProperty("limit", out _) || IntIn(root, "limit", 1, 500)) &&
                    (!root.TryGetProperty("query", out _) ||
                        (Str(root, "query") is { } q && q.Trim().Length is >= 1 and <= 512));
            case "delete":
                return OnlyProps(root, "native") &&
                    (!root.TryGetProperty("native", out var native) ||
                     native.ValueKind is JsonValueKind.True or JsonValueKind.False);
            case "create":
                return OnlyProps(root, "folder") && ValidPath(Str(root, "folder"));
            case "tree":
            case "file":
                return OnlyProps(root, "path") && ValidPath(Str(root, "path"));
            case "mkdir":
                return OnlyProps(root, "path") &&
                    ValidPath(Str(root, "path")) && Str(root, "path")!.Length > 0;
            case "upload":
                {
                    if (!OnlyProps(root, "path", "content", "offset", "eof") ||
                        !ValidPath(Str(root, "path")) ||
                        Str(root, "path")!.Length == 0 ||
                        Str(root, "content") is not { } content ||
                        !Base64Pattern().IsMatch(content))
                    {
                        return false;
                    }
                    var hasOffset = root.TryGetProperty("offset", out _);
                    if (hasOffset && !IntIn(root, "offset", 0, long.MaxValue)) return false;
                    if (root.TryGetProperty("eof", out var eof) &&
                        (eof.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                         !hasOffset))
                    {
                        return false;
                    }
                    return true;
                }
            case "download":
                return OnlyProps(root, "path", "disposition") &&
                    ValidPath(Str(root, "path")) &&
                    Str(root, "disposition") is ("inline" or "attachment");
            case "search-files":
                return OnlyProps(root, "query") &&
                    Str(root, "query") is { } query &&
                    query.Trim().Length is >= 1 and <= 200;
            case "git-diff":
                return OnlyProps(root, "path", "area") &&
                    ValidPath(Str(root, "path")) &&
                    Str(root, "path")!.Length > 0 &&
                    Str(root, "area") is ("staged" or "unstaged");
            case "setting":
                {
                    if (!OnlyProps(root, "id", "value") || !StrLen(root, "id", 1, 100) ||
                        !root.TryGetProperty("value", out var settingValue))
                    {
                        return false;
                    }
                    return settingValue.ValueKind switch
                    {
                        JsonValueKind.True or JsonValueKind.False or JsonValueKind.Number => true,
                        JsonValueKind.String => (settingValue.GetString()?.Length ?? 0) <= 256,
                        JsonValueKind.Array => settingValue.GetArrayLength() <= 16 &&
                            settingValue.EnumerateArray().All(item =>
                                item.ValueKind == JsonValueKind.String &&
                                (item.GetString()?.Length ?? 0) <= 64),
                        _ => false,
                    };
                }
            case "extensions-update":
                return OnlyProps(root, "enabled") &&
                    root.TryGetProperty("enabled", out var enabled) &&
                    enabled.ValueKind == JsonValueKind.Array &&
                    enabled.GetArrayLength() <= 200 &&
                    enabled.EnumerateArray().All(item =>
                        item.ValueKind == JsonValueKind.String &&
                        item.GetString() is { Length: >= 1 and <= 200 });
            case "custom-skill-install":
                return OnlyProps(root, "archive") &&
                    Str(root, "archive") is { } archive &&
                    archive.Length <= 8 * 1024 * 1024 &&
                    Base64Pattern().IsMatch(archive);
            case "custom-skill-remove":
                return OnlyProps(root, "id") &&
                    Str(root, "id") is { } customId &&
                    CustomSkillIdPattern().IsMatch(customId);
            case "global-mcps-sync":
                return OnlyProps(root, "archives") &&
                    root.TryGetProperty("archives", out var archives) &&
                    archives.ValueKind == JsonValueKind.Array &&
                    archives.GetArrayLength() <= 100 &&
                    archives.EnumerateArray().All(item =>
                        item.ValueKind == JsonValueKind.String &&
                        (item.GetString()?.Length ?? 0) <= 8 * 1024 * 1024 &&
                        Base64Pattern().IsMatch(item.GetString() ?? ""));
            case "global-tools-sync":
                return OnlyProps(root, "tools") &&
                    root.TryGetProperty("tools", out var tools) &&
                    tools.ValueKind == JsonValueKind.Array &&
                    tools.GetArrayLength() <= 100 &&
                    tools.EnumerateArray().All(item => item.ValueKind == JsonValueKind.Object);
            case "tasks-run":
                return OnlyProps(root, "command") &&
                    Str(root, "command") is ("test" or "typecheck" or "lint" or "build");
            case "terminal-input":
                return OnlyProps(root, "data") && StrLen(root, "data", 1, 1_048_576);
            case "terminal-resize":
                return OnlyProps(root, "cols", "rows") &&
                    IntIn(root, "cols", 20, 2_000) && IntIn(root, "rows", 5, 600);
            default:
                return HasProps(root);
        }
    }

    [GeneratedRegex(@"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")]
    private static partial Regex Base64Pattern();

    [GeneratedRegex(@"^custom:[a-z0-9][a-z0-9-]{0,63}$")]
    private static partial Regex CustomSkillIdPattern();
}
