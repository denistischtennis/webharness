using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using WebHarness.Contracts;
using WebHarness.Infrastructure;

namespace WebHarness.Api;

/// <summary>
/// Reproduces the host, origin, content-type, body-size, and response-header
/// checks the browser UI depends on.
/// </summary>
public sealed partial class ApiSecurityMiddleware(
    RequestDelegate next,
    WebHarnessOptions options,
    ILogger<ApiSecurityMiddleware> logger)
{
    private const string ContentSecurityPolicy =
        "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; " +
        "frame-src 'self' blob:; form-action 'self'; img-src 'self' blob: data:; " +
        "media-src 'self' blob:; object-src 'none'; script-src 'self'; " +
        "style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'";

    private readonly bool _wildcard =
        options.ApiHost is "0.0.0.0" or "::" or "[::]";
    private readonly HashSet<string> _trustedHosts = BuildTrustedHosts(options);

    public async Task InvokeAsync(HttpContext context)
    {
        var host = context.Request.Host.Value;
        var origin = context.Request.Headers.Origin.ToString();
        var site = context.Request.Headers["Sec-Fetch-Site"].ToString();
        var originAllowed = origin.Length == 0 ||
            origin == $"http://{host}" ||
            (options.AllowsDevelopmentOrigin &&
                origin == $"http://{options.DevelopmentOrigin}");

        if (host is null ||
            (!_wildcard && !_trustedHosts.Contains(host)) ||
            !originAllowed ||
            (site.Length > 0 && site != "same-origin" && site != "none"))
        {
            await ApiSupport.ErrorAsync(
                context,
                StatusCodes.Status403Forbidden,
                "This server accepts only local requests from the workspace UI.");
            return;
        }

        ApplySecurityHeaders(context.Response);
        // Every response is private: API payloads and the bundled UI alike.
        context.Response.Headers.CacheControl = "no-store";

        if (!await CheckRequestShapeAsync(context)) return;
        ApplyBodyLimit(context);

        try
        {
            await next(context);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            // The browser or runtime closed the connection.
        }
        catch (BadHttpRequestException badRequest)
        {
            if (!context.Response.HasStarted)
            {
                await ApiSupport.ErrorAsync(
                    context,
                    badRequest.StatusCode,
                    badRequest.StatusCode == StatusCodes.Status413PayloadTooLarge
                        ? "Request body is too large."
                        : "The request could not be read.");
            }
        }
        catch (Exception exception)
        {
            LogUnhandledRequest(exception, context.Request.Path.Value ?? string.Empty);
            if (!context.Response.HasStarted)
            {
                await ApiSupport.ErrorAsync(
                    context, StatusCodes.Status500InternalServerError,
                    "Internal server error.");
            }
        }
    }

    [LoggerMessage(
        EventId = 1,
        Level = LogLevel.Error,
        Message = "Unhandled request failure for {Path}.")]
    private partial void LogUnhandledRequest(Exception exception, string path);

    private static HashSet<string> BuildTrustedHosts(WebHarnessOptions options)
    {
        var hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            $"127.0.0.1:{options.ApiPort}",
            $"{options.ApiHost}:{options.ApiPort}",
        };
        if (options.ApiHost.Contains(':'))
        {
            // IPv6 Host headers arrive bracketed, e.g. "[::1]:4310".
            hosts.Add($"[{options.ApiHost}]:{options.ApiPort}");
        }
        if (options.AllowsDevelopmentOrigin)
            hosts.Add(options.DevelopmentOrigin!);
        return hosts;
    }

    private static void ApplySecurityHeaders(HttpResponse response)
    {
        response.Headers["X-Content-Type-Options"] = "nosniff";
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.Headers["X-Frame-Options"] = "DENY";
        response.Headers["Content-Security-Policy"] = ContentSecurityPolicy;
        response.Headers["Permissions-Policy"] =
            "camera=(), microphone=(), geolocation=(), payment=(), usb=()";
    }

    private static async Task<bool> CheckRequestShapeAsync(HttpContext context)
    {
        var method = context.Request.Method;
        if (method != HttpMethods.Post && method != HttpMethods.Put) return true;

        var contentType = context.Request.ContentType?.Split(';')[0].Trim();
        var validBody = (method == HttpMethods.Post &&
                contentType == "application/json") ||
            (method == HttpMethods.Put && contentType == "application/zip");
        if (context.Request.Headers.Origin.Count == 0 || !validBody)
        {
            await ApiSupport.ErrorAsync(
                context,
                StatusCodes.Status403Forbidden,
                "A same-origin supported request is required.");
            return false;
        }
        return true;
    }

    private void ApplyBodyLimit(HttpContext context)
    {
        var limit = BodyLimit(context.Request.Path);
        var feature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (feature is { IsReadOnly: false })
            feature.MaxRequestBodySize = limit;
    }

    private long BodyLimit(PathString path)
    {
        if (path.Value?.Equals(
                "/api/account/tools/install", StringComparison.Ordinal) == true)
        {
            return options.ToolMaxBytes;
        }
        // The accounts-mode host applied one global cap; workspace uploads used the
        // same 12 MiB limit here and were bounded per route inside the runtime.
        return Limits.GlobalBodyLimit;
    }
}
