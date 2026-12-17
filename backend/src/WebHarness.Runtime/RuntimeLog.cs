using Microsoft.Extensions.Logging;

namespace WebHarness.Runtime;

internal static partial class RuntimeLog
{
    [LoggerMessage(
        EventId = 1,
        Level = LogLevel.Error,
        Message = "Unhandled runtime error.")]
    public static partial void Unhandled(ILogger logger, Exception exception);
}
