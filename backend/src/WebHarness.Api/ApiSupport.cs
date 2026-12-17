using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using WebHarness.Contracts;
using WebHarness.Domain;
using WebHarness.Infrastructure.Accounts;

namespace WebHarness.Api;

internal static partial class ApiSupport
{
    public const string SessionCookieName = "wh_session";
    public static readonly TimeSpan SessionLifetime = TimeSpan.FromHours(12);

    public static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web)
        {
            PropertyNameCaseInsensitive = false,
            UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
            Converters = { new UtcDateTimeOffsetConverter() },
        };

    public static Actor? Actor(HttpContext context) =>
        context.Items["actor"] as Actor;

    public static string? SessionToken(HttpContext context)
    {
        if (!context.Request.Headers.TryGetValue("Cookie", out var header)) return null;
        var matches = header
            .SelectMany(value => value?.Split(';') ?? [])
            .Select(cookie => cookie.Trim())
            .Where(cookie => cookie.StartsWith(
                $"{SessionCookieName}=", StringComparison.Ordinal))
            .ToList();
        return matches.Count == 1
            ? matches[0][(SessionCookieName.Length + 1)..]
            : null;
    }

    public static async Task<Actor?> AuthenticateAsync(
        HttpContext context,
        AccountsService accounts,
        bool admin = false)
    {
        var actor = await accounts.ActorAsync(
            SessionToken(context), context.RequestAborted);
        if (actor is null)
        {
            await ErrorAsync(context, StatusCodes.Status401Unauthorized,
                "Sign in required.");
            return null;
        }
        if (admin && actor.Role != Roles.Admin)
        {
            await ErrorAsync(context, StatusCodes.Status403Forbidden,
                "Administrator access required.");
            return null;
        }
        context.Items["actor"] = actor;
        return actor;
    }

    public static Task ErrorAsync(HttpContext context, int status, string message)
    {
        context.Response.StatusCode = status;
        context.Response.ContentType = "application/json";
        context.Response.Headers.CacheControl = "no-store";
        return context.Response.WriteAsJsonAsync(
            new { error = message }, JsonOptions, "application/json");
    }

    public static Task JsonAsync<T>(
        HttpContext context,
        T value,
        int status = StatusCodes.Status200OK)
    {
        context.Response.StatusCode = status;
        context.Response.ContentType = "application/json";
        context.Response.Headers.CacheControl = "no-store";
        return context.Response.WriteAsJsonAsync(
            value, JsonOptions, "application/json");
    }

    public static Task NoContentAsync(HttpContext context)
    {
        context.Response.StatusCode = StatusCodes.Status204NoContent;
        return Task.CompletedTask;
    }

    public static async Task<(bool Ok, T? Value)> ReadJsonAsync<T>(
        HttpContext context)
    {
        try
        {
            var value = await JsonSerializer.DeserializeAsync<T>(
                context.Request.Body,
                JsonOptions,
                context.RequestAborted);
            return value is null ? (false, default) : (true, value);
        }
        catch (JsonException)
        {
            return (false, default);
        }
    }

    public static async Task<JsonDocument?> ReadDocumentAsync(HttpContext context)
    {
        try
        {
            return await JsonDocument.ParseAsync(
                context.Request.Body,
                cancellationToken: context.RequestAborted);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static async Task<bool> ReadEmptyObjectAsync(HttpContext context)
    {
        using var document = await ReadDocumentAsync(context);
        if (document is null ||
            document.RootElement.ValueKind != JsonValueKind.Object)
        {
            return false;
        }
        return !document.RootElement.EnumerateObject().Any();
    }

    public static async Task<byte[]?> ReadBodyAsync(
        HttpContext context,
        long maximumBytes)
    {
        if (context.Request.ContentLength is { } length && length > maximumBytes)
        {
            await ErrorAsync(context, StatusCodes.Status413PayloadTooLarge,
                "Request body is too large.");
            return null;
        }

        using var buffer = new MemoryStream();
        await context.Request.Body.CopyToAsync(
            buffer, context.RequestAborted);
        if (buffer.Length > maximumBytes)
        {
            await ErrorAsync(context, StatusCodes.Status413PayloadTooLarge,
                "Request body is too large.");
            return null;
        }
        return buffer.ToArray();
    }

    public static async Task SendBytesAsync(
        HttpContext context,
        byte[] bytes,
        string contentType,
        string? disposition = null)
    {
        context.Response.StatusCode = StatusCodes.Status200OK;
        context.Response.ContentType = contentType;
        context.Response.ContentLength = bytes.Length;
        context.Response.Headers.CacheControl = "no-store";
        if (disposition is not null)
            context.Response.Headers.ContentDisposition = disposition;
        await context.Response.Body.WriteAsync(bytes, context.RequestAborted);
    }

    public static void SetSessionCookie(
        HttpContext context,
        string value,
        TimeSpan maxAge)
    {
        context.Response.Cookies.Append(
            SessionCookieName,
            value,
            new CookieOptions
            {
                Path = "/api",
                HttpOnly = true,
                SameSite = SameSiteMode.Strict,
                MaxAge = maxAge,
                Secure = false,
            });
    }

    [GeneratedRegex(
        @"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$",
        RegexOptions.CultureInvariant)]
    private static partial Regex TimestampPattern();

    /// <summary>Accepts exactly the RFC 3339 instants the browser schema sends.</summary>
    public static bool TryTimestamp(string? value, out DateTimeOffset timestamp)
    {
        timestamp = default;
        return value is { Length: > 0 } && TimestampPattern().IsMatch(value) &&
            DateTimeOffset.TryParse(
                value,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AdjustToUniversal,
                out timestamp);
    }

    public static byte[] SerializeBody(object value) =>
        JsonSerializer.SerializeToUtf8Bytes(value, JsonOptions);

    public static string? RemoteIp(HttpContext context) =>
        context.Connection.RemoteIpAddress?.ToString();

    public static Guid? RouteId(HttpContext context, string name) =>
        context.Request.RouteValues.TryGetValue(name, out var value) &&
        Guid.TryParse(value as string, out var id)
            ? id
            : null;

    /// <summary>Matches the millisecond UTC format emitted by the Node host.</summary>
    private sealed class UtcDateTimeOffsetConverter : JsonConverter<DateTimeOffset>
    {
        public override DateTimeOffset Read(
            ref Utf8JsonReader reader,
            Type typeToConvert,
            JsonSerializerOptions options) =>
            DateTimeOffset.Parse(
                reader.GetString() ?? string.Empty,
                CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind);

        public override void Write(
            Utf8JsonWriter writer,
            DateTimeOffset value,
            JsonSerializerOptions options) =>
            writer.WriteStringValue(value.UtcDateTime.ToString(
                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
    }
}
