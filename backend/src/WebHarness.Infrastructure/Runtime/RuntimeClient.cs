using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Runtime;

public sealed class RuntimeClient : IDisposable
{
    private readonly HttpClient _http;

    public RuntimeClient(WebHarnessOptions options)
    {
        var socketPath = options.RuntimeSocket;
        if (socketPath.Length == 0 || !Path.IsPathFullyQualified(socketPath))
            throw new InvalidOperationException(
                "WH_RUNTIME_SOCKET must be an absolute path in accounts mode.");

        var handler = new SocketsHttpHandler
        {
            ConnectCallback = async (_, cancellationToken) =>
            {
                var socket = new Socket(
                    AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                try
                {
                    await socket.ConnectAsync(
                        new UnixDomainSocketEndPoint(socketPath),
                        cancellationToken);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            },
        };
        _http = new HttpClient(handler)
        {
            BaseAddress = new Uri("http://localhost"),
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    /// <summary>Sends a streaming request without imposing a response deadline.</summary>
    public Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request,
        CancellationToken cancellationToken)
    {
        ApplyCorrelationHeader(request);
        return _http.SendAsync(
            request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
    }

    private static void ApplyCorrelationHeader(HttpRequestMessage request)
    {
        if (CorrelationContext.Current is { } requestId &&
            !request.Headers.Contains("X-Request-Id"))
        {
            request.Headers.TryAddWithoutValidation("X-Request-Id", requestId);
        }
    }

    public async Task<RuntimeResult> CallJsonAsync(
        HttpMethod method,
        string path,
        object? body,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        using var deadline =
            CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout ?? TimeSpan.FromSeconds(30));
        using var request = new HttpRequestMessage(method, path);
        ApplyCorrelationHeader(request);
        if (body is not null)
        {
            request.Content = new StringContent(
                JsonSerializer.Serialize(body, JsonOptions),
                Encoding.UTF8,
                "application/json");
        }

        try
        {
            using var response = await _http.SendAsync(
                request, HttpCompletionOption.ResponseContentRead, deadline.Token);
            var text = await response.Content.ReadAsStringAsync(deadline.Token);
            return new RuntimeResult((int)response.StatusCode, text);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new RuntimeResult(504, "");
        }
        catch (HttpRequestException)
        {
            return new RuntimeResult(503, "");
        }
    }

    public static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web);

    public void Dispose() => _http.Dispose();
}

public sealed record RuntimeResult(int Status, string Text)
{
    public bool Ok => Status is >= 200 and < 300;

    public JsonElement? Json
    {
        get
        {
            if (Text.Length == 0) return null;
            try
            {
                using var document = JsonDocument.Parse(Text);
                return document.RootElement.Clone();
            }
            catch (JsonException)
            {
                return null;
            }
        }
    }
}

public static class RuntimeProxy
{
    private static readonly HashSet<string> ForwardedRequestHeaders =
        new(StringComparer.OrdinalIgnoreCase)
        {
            "accept",
            "content-type",
            "last-event-id",
            "if-none-match",
            "x-request-id",
        };

    public static async Task ForwardAsync(
        HttpContext context,
        RuntimeClient runtime,
        HttpMethod method,
        string path,
        ReadOnlyMemory<byte>? body,
        string? contentType,
        Func<int, Task>? onResult,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, path);
        if (body is { } bytes)
        {
            var content = new ByteArrayContent(bytes.ToArray());
            if (System.Net.Http.Headers.MediaTypeHeaderValue.TryParse(
                    contentType ?? "application/json", out var parsed))
            {
                content.Headers.ContentType = parsed;
            }
            request.Content = content;
        }
        else if (method == HttpMethod.Post || method == HttpMethod.Put ||
            method == HttpMethod.Patch || method == HttpMethod.Delete)
        {
            var content = new StreamContent(context.Request.Body);
            var mediaType = context.Request.ContentType ?? "application/json";
            if (System.Net.Http.Headers.MediaTypeHeaderValue.TryParse(
                    mediaType, out var parsed))
            {
                content.Headers.ContentType = parsed;
            }
            request.Content = content;
        }

        foreach (var header in context.Request.Headers)
        {
            if (!ForwardedRequestHeaders.Contains(header.Key)) continue;
            var values = header.Value.ToArray();
            if (!request.Headers.TryAddWithoutValidation(header.Key, values))
                request.Content?.Headers.TryAddWithoutValidation(header.Key, values);
        }

        // Detach the send phase from browser disconnect/revocation (the TS
        // forwarder deliberately let an accepted write outlive its browser
        // connection): the runtime must still receive audited POSTs (prompt,
        // permission, delete, ...) even if the client goes away before headers.
        // The bridge enforces its own header deadlines (15s/300s); this outer
        // bound only stops a wedged runtime from holding the request forever.
        using var sendDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(300));
        HttpResponseMessage response;
        try
        {
            response = await runtime.SendAsync(request, sendDeadline.Token);
        }
        catch (OperationCanceledException)
        {
            if (onResult is not null) await onResult(503);
            try
            {
                await WriteErrorAsync(
                    context, 503, "The workspace service is offline.");
            }
            catch (Exception exception) when (
                exception is OperationCanceledException or IOException)
            {
                // The browser is gone; the 503 was still auditable via onResult.
            }
            return;
        }
        catch (Exception exception) when (exception is HttpRequestException)
        {
            if (onResult is not null) await onResult(503);
            try
            {
                await WriteErrorAsync(
                    context, 503, "The workspace service is offline.");
            }
            catch (Exception writeFailure) when (
                writeFailure is OperationCanceledException or IOException)
            {
                // The browser is gone; the 503 was still auditable via onResult.
            }
            return;
        }

        using (response)
        {
            var status = (int)response.StatusCode;
            if (onResult is not null) await onResult(status);
            context.Response.StatusCode = status;

            var responseContentType = response.Content.Headers.ContentType?.ToString();
            var isEventStream = status == 200 &&
                (path.EndsWith("/events", StringComparison.Ordinal) ||
                 path.EndsWith("/file-events", StringComparison.Ordinal)) &&
                responseContentType?.Split(';', 2)[0] == "text/event-stream";

            if (isEventStream)
                context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

            context.Response.ContentType = isEventStream
                ? "text/event-stream"
                : responseContentType ?? "application/json";
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Headers["Content-Security-Policy"] = "sandbox";
            context.Response.Headers["X-Accel-Buffering"] = "no";
            context.Response.Headers["X-Content-Type-Options"] = "nosniff";
            if (response.Content.Headers.ContentLength is { } length)
                context.Response.ContentLength = length;
            if (response.Content.Headers.ContentDisposition is { } disposition)
                context.Response.Headers["Content-Disposition"] = disposition.ToString();

            try
            {
                await context.Response.StartAsync(cancellationToken);
                if (isEventStream)
                {
                    // Flush every chunk so snapshot/heartbeat frames are not
                    // held back by Kestrel buffering until EOF (TS piped per write).
                    var buffer = new byte[16 * 1024];
                    await using var source = await response.Content.ReadAsStreamAsync(
                        cancellationToken);
                    int read;
                    while ((read = await source.ReadAsync(
                        buffer, cancellationToken)) > 0)
                    {
                        await context.Response.Body.WriteAsync(
                            buffer.AsMemory(0, read), cancellationToken);
                        await context.Response.Body.FlushAsync(cancellationToken);
                    }
                }
                else
                {
                    await response.Content.CopyToAsync(
                        context.Response.Body, cancellationToken);
                    await context.Response.Body.FlushAsync(cancellationToken);
                }
            }
            catch (Exception exception) when (
                exception is OperationCanceledException or IOException)
            {
                // The browser or runtime closed the stream.
            }
        }
    }

    public static async Task WriteErrorAsync(
        HttpContext context,
        int status,
        string message)
    {
        if (context.Response.HasStarted) return;
        context.Response.StatusCode = status;
        context.Response.ContentType = "application/json";
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(new { error = message });
    }
}
