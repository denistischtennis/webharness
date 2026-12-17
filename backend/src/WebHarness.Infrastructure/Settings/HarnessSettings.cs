using System.Text.Json;
using System.Text.Json.Nodes;

namespace WebHarness.Infrastructure.Settings;

public static class HarnessSettings
{
    public const int CacheVersion = 4;
    private static readonly HashSet<string> Scopes =
        new(StringComparer.Ordinal) { "global", "harness" };
    private static readonly HashSet<string> Types =
        new(StringComparer.Ordinal) { "boolean", "select", "number", "ordered" };

    public static JsonObject? ParseCached(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return null;
        try
        {
            var root = JsonNode.Parse(raw) as JsonObject;
            if (root is null ||
                root["version"]?.GetValue<int>() != CacheVersion)
            {
                return null;
            }
            var groups = root["groups"] as JsonArray;
            // Validate exactly like a fresh runner response: a corrupt cache must
            // degrade to a refetch, never to InvalidOperationException on read.
            if (groups is null || !ValidateGroups(groups)) return null;
            var copy = JsonNode.Parse(groups.ToJsonString()) as JsonArray;
            return copy is null
                ? null
                : new JsonObject { ["groups"] = copy };
        }
        catch (JsonException)
        {
            return null;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    public static JsonObject? ParseResponse(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object) return null;
        if (!payload.TryGetProperty("groups", out var groups) ||
            groups.ValueKind != JsonValueKind.Array)
        {
            return null;
        }
        var root = JsonNode.Parse(payload.GetRawText()) as JsonObject;
        if (root is null) return null;
        return ValidateGroups(root["groups"] as JsonArray)
            ? new JsonObject { ["groups"] = root["groups"]!.DeepClone() }
            : null;
    }

    public static string SerializeCached(JsonObject groupsRoot)
    {
        var root = new JsonObject
        {
            ["version"] = CacheVersion,
            ["groups"] = groupsRoot["groups"]?.DeepClone(),
        };
        return root.ToJsonString();
    }

    public static JsonObject? FindSetting(JsonObject groupsRoot, string id)
    {
        var groups = groupsRoot["groups"] as JsonArray;
        if (groups is null) return null;
        foreach (var group in groups)
        {
            if (group?["settings"] is not JsonArray settings) continue;
            foreach (var setting in settings)
            {
                if (setting is JsonObject candidate &&
                    candidate["id"]?.GetValue<string>() == id)
                {
                    return candidate;
                }
            }
        }
        return null;
    }

    public static bool SettingAccepts(JsonObject setting, JsonElement value)
    {
        var type = setting["type"]?.GetValue<string>();
        switch (type)
        {
            case "boolean":
                return value.ValueKind is JsonValueKind.True or JsonValueKind.False;
            case "number":
                {
                    if (value.ValueKind != JsonValueKind.Number) return false;
                    if (!value.TryGetDouble(out var number) ||
                        !double.IsFinite(number) || Math.Floor(number) != number)
                    {
                        return false;
                    }
                    double minimum = 0, maximum = 0;
                    var hasMin = setting["min"] is JsonValue minValue &&
                        minValue.TryGetValue(out minimum);
                    var hasMax = setting["max"] is JsonValue maxValue &&
                        maxValue.TryGetValue(out maximum);
                    return hasMin && hasMax &&
                        number >= minimum && number <= maximum;
                }
            case "ordered":
                {
                    if (value.ValueKind != JsonValueKind.Array) return false;
                    var entries = value.EnumerateArray().ToList();
                    if (entries.Any(entry => entry.ValueKind != JsonValueKind.String))
                        return false;
                    var options = setting["options"] as JsonArray;
                    if (options is null) return false;
                    var allowed = options
                        .Select(option => option?["value"]?.GetValue<string>())
                        .Where(option => option is not null)
                        .ToHashSet(StringComparer.Ordinal);
                    var values = entries.Select(entry => entry.GetString()!).ToList();
                    return values.Count == options.Count &&
                        values.ToHashSet(StringComparer.Ordinal).Count == values.Count &&
                        values.All(allowed.Contains);
                }
            case "select":
                {
                    if (value.ValueKind != JsonValueKind.String) return false;
                    var selected = value.GetString();
                    var options = setting["options"] as JsonArray;
                    return options is not null && options.Any(option =>
                        option?["value"]?.GetValue<string>() == selected);
                }
            default:
                return false;
        }
    }

    public static JsonObject? UpdateSetting(
        JsonObject groupsRoot,
        string id,
        JsonElement value)
    {
        var target = FindSetting(groupsRoot, id);
        if (target is null || !SettingAccepts(target, value)) return null;
        var copy = groupsRoot.DeepClone() as JsonObject;
        if (copy is null) return null;
        var setting = FindSetting(copy, id);
        if (setting is null) return null;
        setting["value"] = JsonNode.Parse(value.GetRawText());
        return copy;
    }

    public static bool ValidateInputValue(JsonElement value)
    {
        return value.ValueKind switch
        {
            JsonValueKind.True or JsonValueKind.False => true,
            JsonValueKind.String => value.GetString()!.Length <= 256,
            JsonValueKind.Number => value.TryGetDouble(out var number) &&
                double.IsFinite(number),
            JsonValueKind.Array => ValidateStringArray(value, 16, 64),
            _ => false,
        };
    }

    private static bool ValidateStringArray(
        JsonElement value,
        int maximum,
        int stringMaximum)
    {
        var count = 0;
        foreach (var entry in value.EnumerateArray())
        {
            count++;
            if (count > maximum ||
                entry.ValueKind != JsonValueKind.String ||
                entry.GetString()!.Length > stringMaximum ||
                entry.GetString()!.Length == 0)
            {
                return false;
            }
        }
        return true;
    }

    private static bool ValidateGroups(JsonArray? groups)
    {
        if (groups is null) return false;
        foreach (var node in groups)
        {
            if (node is not JsonObject group) return false;
            if (!ValidText(group["id"], 1, 100) ||
                !ValidText(group["label"], 1, 100))
            {
                return false;
            }
            if (group["settings"] is not JsonArray settings) return false;
            foreach (var nodeSetting in settings)
            {
                if (nodeSetting is not JsonObject setting) return false;
                if (!ValidateSetting(setting)) return false;
            }
        }
        return true;
    }

    private static bool ValidateSetting(JsonObject setting)
    {
        if (!ValidText(setting["id"], 1, 100) ||
            !ValidText(setting["label"], 1, 100))
        {
            return false;
        }
        if (setting["description"] is not JsonValue description ||
            description.GetValueKind() != JsonValueKind.String ||
            description.GetValue<string>().Length > 500)
        {
            return false;
        }
        if (setting["scope"] is not JsonValue scope ||
            scope.GetValueKind() != JsonValueKind.String ||
            !Scopes.Contains(scope.GetValue<string>()))
        {
            return false;
        }
        if (setting["type"] is not JsonValue type ||
            type.GetValueKind() != JsonValueKind.String ||
            !Types.Contains(type.GetValue<string>()))
        {
            return false;
        }
        var kind = type.GetValue<string>();
        if (setting["value"] is null) return false;
        return kind switch
        {
            "boolean" => setting["value"]!.GetValueKind()
                is JsonValueKind.True or JsonValueKind.False,
            "select" => setting["value"]!.GetValueKind() == JsonValueKind.String &&
                ValidateOptions(setting["options"] as JsonArray),
            "number" => setting["value"]!.GetValueKind() == JsonValueKind.Number &&
                IsNumber(setting["min"]) &&
                IsNumber(setting["max"]) &&
                IsNumber(setting["step"]),
            "ordered" => setting["value"] is JsonArray value &&
                value.Count is >= 1 and <= 16 &&
                ValidateOptions(setting["options"] as JsonArray),
            _ => false,
        };
    }

    private static bool ValidateOptions(JsonArray? options)
    {
        if (options is null || options.Count is < 1 or > 32) return false;
        foreach (var node in options)
        {
            if (node is not JsonObject option ||
                !ValidText(option["label"], 1, 100) ||
                option["value"] is not JsonValue value ||
                value.GetValueKind() != JsonValueKind.String ||
                value.GetValue<string>().Length > 64)
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsNumber(JsonNode? node) =>
        node is JsonValue value &&
        value.GetValueKind() == JsonValueKind.Number &&
        value.TryGetValue<double>(out var number) &&
        double.IsFinite(number);

    private static bool ValidText(JsonNode? node, int minimum, int maximum) =>
        node is JsonValue value &&
        value.GetValueKind() == JsonValueKind.String &&
        value.GetValue<string>().Length >= minimum &&
        value.GetValue<string>().Length <= maximum;
}
