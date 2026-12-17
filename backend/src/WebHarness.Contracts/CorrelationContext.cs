namespace WebHarness.Contracts;

/// <summary>
/// Ambient request-correlation id shared by the API, runtime, and gateway
/// processes. The API middleware assigns (or adopts a valid incoming
/// <c>X-Request-Id</c>) and pushes it for the request scope; RuntimeClient
/// forwards it to the runtime over the private socket, whose middleware
/// pushes it again — so one browser action is traceable across process logs
/// by the same id. The id is an opaque correlation token only; it never
/// carries user input beyond the restricted charset validated at ingress.
/// </summary>
public static class CorrelationContext
{
    private static readonly AsyncLocal<string?> CurrentValue = new();

    public static string? Current
    {
        get => CurrentValue.Value;
        set => CurrentValue.Value = value;
    }

    public static IDisposable Push(string requestId)
    {
        var previous = CurrentValue.Value;
        CurrentValue.Value = requestId;
        return new PopOnDispose(previous);
    }

    /// <summary>
    /// Accepts an incoming header value only when it is safe to echo into
    /// logs and response headers verbatim (bounded length, token charset).
    /// </summary>
    public static bool IsValid(string? value) =>
        value is { Length: >= 1 and <= 64 } &&
        value.All(character =>
            char.IsAsciiLetterOrDigit(character) ||
            character is '-' or '_' or '.');

    private sealed class PopOnDispose(string? previous) : IDisposable
    {
        public void Dispose() => CurrentValue.Value = previous;
    }
}

/// <summary>
/// Log scope carrying the correlation id. A dedicated record (rather than a
/// dictionary) so both the simple console formatter (via ToString) and the
/// JSON formatter (via properties) render the RequestId usefully.
/// </summary>
public sealed record RequestLogScope(string RequestId)
{
    public override string ToString() => $"RequestId={RequestId}";
}
