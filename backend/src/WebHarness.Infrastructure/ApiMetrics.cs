using WebHarness.Contracts;

namespace WebHarness.Infrastructure;

/// <summary>
/// Content-free operational counters for the API process, surfaced on the
/// Diagnostics page. Counts only — never request/response content.
/// </summary>
public sealed class ApiMetrics
{
    private long _httpRequests;
    private long _provisioningCompleted;
    private long _provisioningDurationMs;
    private long _workspacesCreated;
    private long _workspacesDeleted;
    private long _sseConnected;
    private long _sseDisconnected;

    public void RecordHttpRequest() => Interlocked.Increment(ref _httpRequests);

    public void RecordProvisioning(TimeSpan duration)
    {
        Interlocked.Increment(ref _provisioningCompleted);
        Interlocked.Add(ref _provisioningDurationMs, (long)duration.TotalMilliseconds);
    }

    public void RecordWorkspaceCreated() => Interlocked.Increment(ref _workspacesCreated);

    public void RecordWorkspaceDeleted() => Interlocked.Increment(ref _workspacesDeleted);

    public void RecordSseConnected() => Interlocked.Increment(ref _sseConnected);

    public void RecordSseDisconnected() => Interlocked.Increment(ref _sseDisconnected);

    public ApiMetricsDto Snapshot()
    {
        var completed = Interlocked.Read(ref _provisioningCompleted);
        var durationMs = Interlocked.Read(ref _provisioningDurationMs);
        return new ApiMetricsDto(
            Interlocked.Read(ref _httpRequests),
            completed,
            completed == 0 ? 0 : (double)durationMs / completed,
            Interlocked.Read(ref _workspacesCreated),
            Interlocked.Read(ref _workspacesDeleted),
            Interlocked.Read(ref _sseConnected),
            Interlocked.Read(ref _sseDisconnected));
    }
}
