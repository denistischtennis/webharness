using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Models;

namespace WebHarness.ModelGateway;

internal static class GatewayEndpoints
{
    public const long BodyLimit = 12L * 1024 * 1024;
    // Non-streaming provider bodies are buffered for usage parsing; cap them so one
    // misbehaving custom provider cannot OOM the shared gateway process.
    private const int MaxResponseBytes = 32 * 1024 * 1024;
    // No-bytes idle bounds (reset per chunk/read), so a provider that stalls
    // mid-body cannot hold the connection and reservation indefinitely.
    private static readonly TimeSpan BodyIdleTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan StreamIdleTimeout = TimeSpan.FromMinutes(10);
    public const string ClientName = "provider";

    private const string ErrorType = "workspace_harness";
    private static readonly string[] TextOnlyModalities = ["text"];
    private static readonly string[] TextAndImageModalities = ["text", "image"];
    private static readonly string[] ForwardedHeaders =
    [
        "retry-after",
        "x-should-retry",
        "anthropic-ratelimit-unified-status",
        "anthropic-ratelimit-unified-reset",
        "anthropic-ratelimit-unified-percentage",
    ];

    public static void MapGatewayEndpoints(this WebApplication app)
    {
        app.MapGet("/model-gateway/v1/models", ListModelsAsync);
        app.MapPost(
            "/model-gateway/v1/chat/completions",
            context => ProxyAsync(context, "chat/completions"));
        app.MapPost(
            "/model-gateway/v1/responses",
            context => ProxyAsync(context, "responses"));
        app.MapPost(
            "/model-gateway/v1/messages",
            context => ProxyAsync(context, "messages"));
        app.MapPost(
            "/model-gateway/v1/messages/count_tokens",
            context => ProxyAsync(context, "messages/count_tokens"));
    }

    private static async Task ListModelsAsync(
        HttpContext context,
        ModelAccountsService models)
    {
        WorkspaceModelAccess access;
        try
        {
            access = await models.AuthenticateAsync(
                WorkspaceCredential(context) ?? "",
                context.RequestAborted);
        }
        catch (OperationCanceledException)
        {
            if (context.RequestAborted.IsCancellationRequested) return;
            await DenyAsync(
                context,
                StatusCodes.Status401Unauthorized,
                "Workspace model credential is invalid or revoked.");
            return;
        }
        catch (Exception)
        {
            // Unknown credential, corrupt catalog rows, and DB failures all deny;
            // only the status differs from TS (which also returned 401 here).
            await DenyAsync(
                context,
                StatusCodes.Status401Unauthorized,
                "Workspace model credential is invalid or revoked.");
            return;
        }

        var data = new JsonArray();
        foreach (var id in access.Models)
        {
            var configured = await models.ResolveAccountModelAsync(
                access.AccountId, id, context.RequestAborted);
            var model = configured?.Model;
            var entry = new JsonObject
            {
                ["id"] = id,
                ["object"] = "model",
                ["owned_by"] = "workspace-harness",
                ["reasoning"] = model?.Reasoning ?? false,
                ["efforts"] = new JsonArray(
                    (model?.Efforts ?? [])
                        .Select(effort => (JsonNode?)JsonValue.Create(effort))
                        .ToArray()),
                ["architecture"] = new JsonObject
                {
                    ["input_modalities"] = new JsonArray(
                        (model?.ImageInput == true
                                ? TextAndImageModalities
                                : TextOnlyModalities)
                            .Select(modality => (JsonNode?)JsonValue.Create(modality))
                            .ToArray()),
                },
            };
            if (model?.ContextWindow is { } contextWindow)
                entry["context_length"] = contextWindow;
            if (model?.MaxOutputTokens is { } maxOutputTokens)
                entry["max_output_tokens"] = maxOutputTokens;
            data.Add(entry);
        }

        await WriteJsonAsync(
            context,
            new JsonObject
            {
                ["object"] = "list",
                ["data"] = data,
            });
    }

    private static async Task ProxyAsync(HttpContext context, string route)
    {
        var metrics = context.RequestServices.GetRequiredService<GatewayMetrics>();
        using var _requestScope = metrics.BeginRequest();
        // Fastify rejected unregistered media types before any handler ran.
        var requestContentType = context.Request.ContentType?.Split(';')[0].Trim();
        if (!string.Equals(requestContentType, "application/json", StringComparison.OrdinalIgnoreCase))
        {
            await DenyAsync(
                context,
                StatusCodes.Status415UnsupportedMediaType,
                "Content-Type must be application/json.");
            return;
        }

        var models = context.RequestServices.GetRequiredService<ModelAccountsService>();
        WorkspaceModelAccess access;
        try
        {
            access = await models.AuthenticateAsync(
                WorkspaceCredential(context) ?? "",
                context.RequestAborted);
        }
        catch (OperationCanceledException)
        {
            if (context.RequestAborted.IsCancellationRequested) return;
            await DenyAsync(
                context,
                StatusCodes.Status401Unauthorized,
                "Workspace model credential is invalid or revoked.");
            return;
        }
        catch (Exception)
        {
            // Unknown credential, corrupt catalog rows, and DB failures all deny;
            // only the status differs from TS (which also returned 401 here).
            await DenyAsync(
                context,
                StatusCodes.Status401Unauthorized,
                "Workspace model credential is invalid or revoked.");
            return;
        }

        JsonObject? body;
        try
        {
            body = await JsonNode.ParseAsync(
                context.Request.Body,
                cancellationToken: context.RequestAborted) as JsonObject;
        }
        catch (JsonException)
        {
            body = null;
        }
        if (body is null)
        {
            await DenyAsync(
                context,
                StatusCodes.Status400BadRequest,
                "A JSON request body is required.");
            return;
        }

        var requested = body["model"] is JsonValue modelValue &&
            modelValue.TryGetValue<string>(out var modelName)
                ? modelName
                : null;
        if (requested is null ||
            !access.Models.Contains(requested, StringComparer.Ordinal))
        {
            await DenyAsync(
                context,
                StatusCodes.Status403Forbidden,
                "This account cannot use the requested model.");
            return;
        }

        var configured = await models.ResolveAccountModelAsync(
            access.AccountId, requested, context.RequestAborted);
        if (configured is null)
        {
            await DenyAsync(
                context,
                StatusCodes.Status503ServiceUnavailable,
                "The requested model is unavailable.");
            return;
        }

        var anthropic = route.StartsWith("messages", StringComparison.Ordinal);
        var provider = configured.Provider;
        var model = configured.Model;
        if (provider.ApiFormat != (anthropic ? "anthropic" : "openai"))
        {
            await DenyAsync(
                context,
                StatusCodes.Status403Forbidden,
                "This provider does not support the requested API format.");
            return;
        }

        var allowPrivateProviders = context.RequestServices
            .GetRequiredService<WebHarnessOptions>().AllowPrivateProviderUrls;
        if (configured.Custom &&
            !await ProviderUrlPolicy.IsSafeBaseUrlAsync(
                provider.BaseUrl, allowPrivateProviders, context.RequestAborted))
        {
            // Account-owned base URLs must not point at loopback/private/
            // link-local space; operator catalog providers are trusted config.
            metrics.RecordUpstreamError();
            await DenyAsync(
                context,
                StatusCodes.Status502BadGateway,
                "The configured model provider is unavailable.");
            return;
        }

        ProviderCredential? credential = null;
        if (provider.Auth != "none")
        {
            credential = await models.ProviderCredentialAsync(
                access.AccountId, provider.Id, context.RequestAborted);
            if (credential is null)
            {
                await DenyAsync(
                    context,
                    StatusCodes.Status401Unauthorized,
                    "The account provider connection was revoked.");
                return;
            }
            if (credential.Secret.Any(char.IsControl))
            {
                // A stored secret with CR/LF would be header-injected upstream via
                // TryAddWithoutValidation; reject before reserving any budget.
                await DenyAsync(
                    context,
                    StatusCodes.Status502BadGateway,
                    "The configured model provider is unavailable.");
                return;
            }
        }

        var metered = route != "messages/count_tokens";
        var reservation = metered
            ? ModelAccountsService.ReservationFor(
                model, RequestedMaxOutputTokens(body))
            : 0m;
        if (metered &&
            !await models.ReserveAsync(
                access.AccountId, reservation, context.RequestAborted))
        {
            await DenyAsync(
                context,
                StatusCodes.Status402PaymentRequired,
                "The account model budget is exhausted or revoked.");
            return;
        }

        var settled = 0;
        async Task SettleAsync(
            decimal actual,
            int? inputTokens,
            int? outputTokens)
        {
            if (!metered || Interlocked.Exchange(ref settled, 1) == 1) return;
            // Never pass a short timeout into the settlement transaction: cancelling
            // it rolls back the whole billing write (free usage + stranded reservation).
            // The DB command timeout bounds a genuinely wedged database instead.
            for (var attempt = 0; attempt < 2; attempt++)
            {
                try
                {
                    await models.SettleAsync(
                        access.AccountId,
                        access.WorkspaceId,
                        requested,
                        reservation,
                        actual,
                        inputTokens,
                        outputTokens,
                        CancellationToken.None);
                    metrics.RecordSettlement();
                    return;
                }
                catch (Exception exception) when (
                    exception is not OutOfMemoryException)
                {
                    // A settlement failure must not keep the provider response open;
                    // one retry covers a transient DB error before giving up.
                    // After that the reservation stays charged until the next
                    // gateway restart resets it — make that visible, not silent.
                    if (attempt == 1)
                    {
                        metrics.RecordSettlementFailure();
                        Console.Error.WriteLine(
                            "gateway settlement failed after retry: " +
                            $"account={access.AccountId:D} model={requested} " +
                            $"error={exception.GetType().Name}");
                        return;
                    }
                }
            }
        }

        var upstreamBody = (JsonObject)body.DeepClone();
        upstreamBody["model"] = model.Upstream;
        if (body["stream"] is JsonValue streamValue &&
            streamValue.TryGetValue<bool>(out var stream) && stream &&
            route == "chat/completions")
        {
            var options = upstreamBody["stream_options"] as JsonObject
                ?? new JsonObject();
            options["include_usage"] = true;
            upstreamBody["stream_options"] = options;
        }

        var client = context.RequestServices
            .GetRequiredService<IHttpClientFactory>()
            .CreateClient(ClientName);
        // Reasoning models can take well over 30s to first byte; the deadline
        // exists to bound a wedged provider, not to cancel slow generations.
        using var headerDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(120));
        using var sendToken = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted, headerDeadline.Token);
        HttpResponseMessage response;
        try
        {
            // URL/header construction lives inside the try: a FormatException from a
            // malformed stored secret or an unsupported provider scheme must settle
            // the reservation (0) instead of escaping with it stranded, as TS did.
            using var upstreamRequest = new HttpRequestMessage(
                HttpMethod.Post,
                GatewayConfigLoader.ProviderUrl(provider.BaseUrl, route))
            {
                Content = new StringContent(
                    upstreamBody.ToJsonString(), Encoding.UTF8, "application/json"),
            };
            if (anthropic)
            {
                // Forward anthropic-* headers even without a credential (auth="none"
                // local providers still need anthropic-version/-beta), as TS did.
                foreach (var header in context.Request.Headers)
                {
                    if (!header.Key.StartsWith("anthropic-", StringComparison.OrdinalIgnoreCase))
                        continue;
                    upstreamRequest.Headers.TryAddWithoutValidation(
                        header.Key, header.Value.ToArray());
                }
            }
            if (credential is not null)
            {
                if (anthropic)
                {
                    upstreamRequest.Headers.TryAddWithoutValidation(
                        "x-api-key", credential.Secret);
                }
                else
                {
                    upstreamRequest.Headers.Authorization =
                        new AuthenticationHeaderValue("Bearer", credential.Secret);
                }
            }
            response = await client.SendAsync(
                upstreamRequest,
                HttpCompletionOption.ResponseHeadersRead,
                sendToken.Token);
        }
        catch (OperationCanceledException)
        {
            // The request was sent: the provider may be generating (and
            // billing) even though we stopped waiting — settle at the
            // reservation, exactly like an aborted stream, never at zero.
            await SettleAsync(reservation, null, null);
            if (!context.RequestAborted.IsCancellationRequested)
            {
                metrics.RecordUpstreamError();
                await DenyAsync(
                    context,
                    StatusCodes.Status502BadGateway,
                    "The configured model provider is unavailable.");
            }
            return;
        }
        catch (HttpRequestException)
        {
            await SettleAsync(0, null, null);
            metrics.RecordUpstreamError();
            await DenyAsync(
                context,
                StatusCodes.Status502BadGateway,
                "The configured model provider is unavailable.");
            return;
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            await SettleAsync(0, null, null);
            metrics.RecordUpstreamError();
            await DenyAsync(
                context,
                StatusCodes.Status502BadGateway,
                "The configured model provider is unavailable.");
            return;
        }

        using var upstreamResponse = response;
        if ((int)response.StatusCode >= 400)
        {
            metrics.RecordUpstreamError();
        }

        var contentType = response.Content.Headers.ContentType?.ToString()
            ?? "application/json";
        context.Response.StatusCode = (int)response.StatusCode;
        context.Response.ContentType = contentType;
        foreach (var name in ForwardedHeaders)
        {
            if (response.Headers.TryGetValues(name, out var values))
                context.Response.Headers[name] = values.ToArray();
        }

        if (contentType.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase) &&
            response.IsSuccessStatusCode)
        {
            await StreamEventsAsync(
                context,
                response,
                model,
                reservation,
                SettleAsync);
            return;
        }

        byte[] bytes;
        if (context.RequestAborted.IsCancellationRequested)
        {
            await SettleAsync(0, null, null);
            return;
        }
        // Idle deadline (reset on every chunk), not a total deadline: a slow
        // but steady provider body must not be cut off mid-generation.
        using var bodyDeadline = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted);
        bodyDeadline.CancelAfter(BodyIdleTimeout);
        try
        {
            await using var responseStream =
                await response.Content.ReadAsStreamAsync(bodyDeadline.Token);
            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            while (true)
            {
                var read = await responseStream.ReadAsync(chunk, bodyDeadline.Token);
                if (read == 0) break;
                bodyDeadline.CancelAfter(BodyIdleTimeout);
                if (buffer.Length + read > MaxResponseBytes)
                {
                    // The provider generated a full (oversized) response:
                    // settle at the reservation, as streaming failures do.
                    await SettleAsync(reservation, null, null);
                    await DenyAsync(
                        context,
                        StatusCodes.Status502BadGateway,
                        "The configured model provider is unavailable.");
                    return;
                }
                buffer.Write(chunk, 0, read);
            }
            bytes = buffer.ToArray();
        }
        catch (Exception)
        {
            // Timeout, IOException, HTTP transport failure: the provider has
            // the request and may have generated — settle at the reservation.
            await SettleAsync(reservation, null, null);
            if (!context.RequestAborted.IsCancellationRequested)
            {
                await DenyAsync(
                    context,
                    StatusCodes.Status502BadGateway,
                    "The configured model provider is unavailable.");
            }
            return;
        }

        // Null-body successes (204/205/304) carry no usage and settle at zero, as TS did.
        var nullBodySuccess = response.StatusCode is
            System.Net.HttpStatusCode.NoContent or
            System.Net.HttpStatusCode.ResetContent or
            System.Net.HttpStatusCode.NotModified;
        var actual = response.IsSuccessStatusCode && !nullBodySuccess ? reservation : 0m;
        var usage = response.IsSuccessStatusCode
            ? ParseUsage(ParseJson(bytes))
            : null;
        if (usage is not null)
        {
            actual = Cost(model, usage.Value.Input, usage.Value.Output);
        }
        await SettleAsync(actual, usage?.Input, usage?.Output);

        context.Response.ContentLength = bytes.Length;
        await context.Response.Body.WriteAsync(bytes, context.RequestAborted);
    }

    private static async Task StreamEventsAsync(
        HttpContext context,
        HttpResponseMessage response,
        ModelDefinition model,
        decimal reservation,
        Func<decimal, int?, int?, Task> settle)
    {
        using var meter = new UsageMeter();
        Stream opened;
        try
        {
            opened = await response.Content.ReadAsStreamAsync(context.RequestAborted);
        }
        catch (Exception)
        {
            // Including client abort while opening: headers already arrived,
            // so the provider is generating — settle at the reservation.
            await settle(reservation, null, null);
            return;
        }
        await using var stream = opened;
        var buffer = new byte[16 * 1024];
        // Idle deadline per read (reset below): a provider that stops sending
        // bytes must not hold the connection and reservation forever.
        using var idleDeadline = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted);
        idleDeadline.CancelAfter(StreamIdleTimeout);
        try
        {
            while (true)
            {
                var read = await stream.ReadAsync(buffer, idleDeadline.Token);
                if (read == 0) break;
                idleDeadline.CancelAfter(StreamIdleTimeout);
                meter.Feed(buffer.AsSpan(0, read));
                await context.Response.Body.WriteAsync(
                    buffer.AsMemory(0, read), context.RequestAborted);
                await context.Response.Body.FlushAsync(context.RequestAborted);
            }
            meter.Finish();
            var usage = meter.Usage;
            await settle(
                usage is null ? reservation : Cost(model, usage.Value.Input, usage.Value.Output),
                usage?.Input,
                usage?.Output);
        }
        catch (Exception)
        {
            // Client abort, idle timeout, transport failure: settle whatever
            // usage was metered, else the reservation — never strand it.
            var usage = meter.Usage;
            await settle(
                usage is null ? reservation : Cost(model, usage.Value.Input, usage.Value.Output),
                usage?.Input,
                usage?.Output);
        }
    }

    private static int? RequestedMaxOutputTokens(JsonObject body)
    {
        foreach (var name in new[]
        {
            "max_tokens", "max_completion_tokens", "max_output_tokens",
        })
        {
            if (body[name] is JsonValue value &&
                value.TryGetValue<int>(out var tokens) && tokens > 0)
            {
                return tokens;
            }
        }
        return null;
    }

    private static decimal Cost(ModelDefinition model, int input, int output) =>
        (input * model.InputUsdPerMillion + output * model.OutputUsdPerMillion)
        / 1_000_000m;

    private static string? WorkspaceCredential(HttpContext context)
    {
        var authorization = context.Request.Headers.Authorization.ToString();
        if (authorization.StartsWith("Bearer ", StringComparison.Ordinal))
            return authorization["Bearer ".Length..];
        var key = context.Request.Headers["x-api-key"].ToString();
        return key.Length > 0 ? key : null;
    }

    private static async Task DenyAsync(
        HttpContext context,
        int status,
        string message)
    {
        if (context.Response.HasStarted) return;
        context.Response.StatusCode = status;
        await WriteJsonAsync(
            context,
            new JsonObject
            {
                ["error"] = new JsonObject
                {
                    ["message"] = message,
                    ["type"] = ErrorType,
                },
            });
    }

    private static async Task WriteJsonAsync(HttpContext context, JsonNode payload)
    {
        context.Response.ContentType = "application/json";
        await context.Response.WriteAsync(
            payload.ToJsonString(), context.RequestAborted);
    }

    private static JsonNode? ParseJson(byte[] bytes)
    {
        try
        {
            return JsonNode.Parse(bytes);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static (int Input, int Output)? ParseUsage(JsonNode? payload)
    {
        if (payload is not JsonObject record) return null;
        return AsUsage(record["usage"])
            ?? (record["response"] is JsonObject response
                ? AsUsage(response["usage"])
                : null)
            ?? (record["message"] is JsonObject message
                ? AsUsage(message["usage"])
                : null);
    }

    private static (int Input, int Output)? AsUsage(JsonNode? node)
    {
        if (node is not JsonObject usage) return null;
        var input = Token(usage, "input_tokens") ?? Token(usage, "prompt_tokens");
        var output = Token(usage, "output_tokens") ?? Token(usage, "completion_tokens");
        if (input is null && output is null) return null;
        return (input ?? 0, output ?? 0);
    }

    private static int? Token(JsonObject usage, string name)
    {
        if (usage[name] is not JsonValue value ||
            !value.TryGetValue<double>(out var tokens) ||
            !double.IsFinite(tokens))
        {
            return null;
        }
        return (int)Math.Min(int.MaxValue, Math.Max(0, tokens));
    }

    private sealed class UsageMeter : IDisposable
    {
        private readonly MemoryStream _line = new();
        private int _inputTokens;
        private int _outputTokens;
        private bool _seen;

        public (int Input, int Output)? Usage =>
            _seen ? (_inputTokens, _outputTokens) : null;

        public void Dispose() => _line.Dispose();

        private bool _discarding;

        public void Feed(ReadOnlySpan<byte> chunk)
        {
            foreach (var value in chunk)
            {
                if (value == (byte)'\n')
                {
                    if (!_discarding) ParseLine();
                    _discarding = false;
                    _line.SetLength(0);
                }
                else if (!_discarding)
                {
                    // A single never-terminated line must not grow without bound.
                    if (_line.Length >= 1024 * 1024)
                    {
                        _discarding = true;
                        _line.SetLength(0);
                    }
                    else
                    {
                        _line.WriteByte(value);
                    }
                }
            }
        }

        public void Finish()
        {
            if (_line.Length > 0) ParseLine();
            _line.SetLength(0);
        }

        private void ParseLine()
        {
            var line = Encoding.UTF8.GetString(_line.GetBuffer(), 0, (int)_line.Length)
                .TrimEnd('\r');
            if (!line.StartsWith("data:", StringComparison.Ordinal)) return;
            var body = line["data:".Length..].Trim();
            if (body.Length == 0 || body == "[DONE]") return;
            var payload = ParseJson(Encoding.UTF8.GetBytes(body));
            var usage = ParseUsage(payload);
            if (usage is null) return;
            _seen = true;
            _inputTokens = Math.Max(_inputTokens, usage.Value.Input);
            _outputTokens = Math.Max(_outputTokens, usage.Value.Output);
        }
    }
}
