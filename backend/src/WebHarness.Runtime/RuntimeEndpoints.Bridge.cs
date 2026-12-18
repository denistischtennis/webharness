using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;

namespace WebHarness.Runtime;

internal static partial class RuntimeEndpoints
{
    private static async Task DrainAsync(Stream stream)
    {
        try
        {
            await stream.CopyToAsync(Stream.Null);
        }
        catch (Exception exception) when (
            exception is IOException or ObjectDisposedException)
        {
            // The child exited while its error pipe was being drained.
        }
    }

    private static BridgeHead? ParseHead(byte[] json)
    {
        using var document = JsonDocument.Parse(json, JsonOptions);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("status", out var status) ||
            status.ValueKind != JsonValueKind.Number ||
            !status.TryGetInt32(out var code) || code is < 200 or > 599 ||
            !root.TryGetProperty("streamed", out var streamed) ||
            streamed.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return null;
        }
        long? contentLength = null;
        if (root.TryGetProperty("contentLength", out var length))
        {
            if (length.ValueKind == JsonValueKind.String &&
                long.TryParse(
                    length.GetString(), NumberStyles.None,
                    CultureInfo.InvariantCulture, out var parsed))
            {
                contentLength = parsed;
            }
            else if (length.ValueKind == JsonValueKind.Number &&
                     length.TryGetInt64(out parsed))
            {
                contentLength = parsed;
            }
        }
        return new BridgeHead(
            code,
            streamed.GetBoolean(),
            OptionalString(root, "contentType"),
            contentLength,
            OptionalString(root, "contentDisposition"));
    }

    private static string? OptionalString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) &&
        value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static async Task<string?> ReadJsonBodyAsync(HttpContext context, string route)
    {
        JsonDocument document;
        try
        {
            if (context.Request.ContentLength == 0)
            {
                return EmptyBodyRoutes.Contains(route) ? "{}" : null;
            }
            if (context.Request.ContentLength is null)
            {
                // Chunked transfer has no ContentLength; read the (Kestrel-capped)
                // body instead of mistaking real JSON for an empty body.
                using var buffer = new MemoryStream();
                await context.Request.Body.CopyToAsync(buffer, context.RequestAborted);
                if (buffer.Length == 0)
                    return EmptyBodyRoutes.Contains(route) ? "{}" : null;
                document = JsonDocument.Parse(buffer.ToArray(), JsonOptions);
            }
            else
            {
                document = await JsonDocument.ParseAsync(
                    context.Request.Body, JsonOptions,
                    context.RequestAborted);
            }
        }
        catch (JsonException)
        {
            return null;
        }
        using (document)
        {
            // Restore the pre-port per-route schemas: an invalid body is a cheap
            // 400 here, before any workspace is touched or started. The runner
            // still re-validates; this is the boundary the TS runtime enforced.
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !ChatBodyValidator.ValidatePostBody(route, root))
            {
                return null;
            }
            return JsonSerializer.Serialize(root);
        }
    }


    private static async Task<WorkspaceRegistration?> ReadRegistrationAsync(
        HttpContext context)
    {
        using var document = await JsonDocument.ParseAsync(
            context.Request.Body, JsonOptions, context.RequestAborted);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return null;

        var allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            "id", "harness", "isolation", "autoStop", "accountId", "ports",
            "vpnEnabled", "vpnConfig", "vpnAuth",
        };
        foreach (var property in root.EnumerateObject())
        {
            if (!allowed.Contains(property.Name)) return null;
        }
        if (!root.TryGetProperty("id", out var idValue) ||
            idValue.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(idValue.GetString(), out var id) ||
            id == Guid.Empty)
        {
            return null;
        }
        var harness = OptionalString(root, "harness");
        if (harness is null || !Harnesses.Contains(harness)) return null;
        var isolation = "sandbox";
        if (root.TryGetProperty("isolation", out var isolationValue))
        {
            if (isolationValue.ValueKind != JsonValueKind.String) return null;
            isolation = isolationValue.GetString() ?? "";
        }
        if (isolation is not ("sandbox" or "container")) return null;
        if (!root.TryGetProperty("autoStop", out var autoStopValue) ||
            autoStopValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return null;
        }
        if (!root.TryGetProperty("accountId", out var accountValue) ||
            accountValue.ValueKind != JsonValueKind.String ||
            !Guid.TryParse(accountValue.GetString(), out var accountId) ||
            accountId == Guid.Empty)
        {
            return null;
        }
        var ports = new List<string>();
        if (root.TryGetProperty("ports", out var portsValue))
        {
            if (portsValue.ValueKind != JsonValueKind.Array ||
                portsValue.GetArrayLength() > 8)
            {
                return null;
            }
            foreach (var port in portsValue.EnumerateArray())
            {
                var portText = port.ValueKind == JsonValueKind.String
                    ? port.GetString() ?? ""
                    : "";
                if (!PortPattern().IsMatch(portText) ||
                    portText.Split(':', '/').Any(part =>
                        part is not ("tcp" or "udp") &&
                        (!int.TryParse(part, out var number) || number > 65_535)))
                {
                    return null;
                }
                ports.Add(portText);
            }
        }
        var vpnEnabled = false;
        if (root.TryGetProperty("vpnEnabled", out var vpnValue))
        {
            if (vpnValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return null;
            vpnEnabled = vpnValue.GetBoolean();
        }
        if ((root.TryGetProperty("vpnConfig", out var vpnConfigValue) &&
                vpnConfigValue.ValueKind != JsonValueKind.String) ||
            (root.TryGetProperty("vpnAuth", out var vpnAuthValue) &&
                vpnAuthValue.ValueKind != JsonValueKind.String))
        {
            return null;
        }
        return new WorkspaceRegistration(
            id,
            harness,
            isolation,
            autoStopValue.GetBoolean(),
            accountId,
            ports,
            vpnEnabled,
            OptionalString(root, "vpnConfig") ?? "",
            OptionalString(root, "vpnAuth") ?? "");
    }

    private static async Task<Guid?> RouteIdAsync(HttpContext context)
    {
        if (Guid.TryParse(
                context.Request.RouteValues["id"] as string, out var id) &&
            id != Guid.Empty)
        {
            return id;
        }
        await WriteErrorAsync(
            context, StatusCodes.Status400BadRequest, "Invalid workspace ID.");
        return null;
    }

    private static Task WriteJsonAsync(
        HttpContext context,
        int status,
        object value)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(value, context.RequestAborted);
    }

    private static Task WriteErrorAsync(
        HttpContext context,
        int status,
        string message)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(
            new { error = message }, context.RequestAborted);
    }

    private static string StatusName(WorkspaceStatus status) =>
        status == WorkspaceStatus.Running ? "running" : "stopped";

    private static string RunnerName(RunnerStatus status) => status switch
    {
        RunnerStatus.Ok => "ok",
        RunnerStatus.Unavailable => "unavailable",
        _ => "stopped",
    };

    private sealed record BridgeHead(
        int Status,
        bool Streamed,
        string? ContentType,
        long? ContentLength,
        string? ContentDisposition);

    [GeneratedRegex(@"^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?$")]
    private static partial Regex PortPattern();
}
