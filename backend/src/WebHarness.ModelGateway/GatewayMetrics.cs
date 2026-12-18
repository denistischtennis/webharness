using System.Diagnostics;
using WebHarness.Contracts;

namespace WebHarness.ModelGateway;

/// <summary>
/// Content-free counters for the model gateway: request volume, upstream
/// failures, settlements, stranded reservations reset at startup, and mean
/// proxy latency. Surfaced to the API Diagnostics page over loopback only.
/// </summary>
public sealed class GatewayMetrics
{
    private long _requests;
    private long _upstreamErrors;
    private long _settlements;
    private long _settlementFailures;
    private long _reservationsReset;
    private long _latencyMs;

    public IDisposable BeginRequest()
    {
        Interlocked.Increment(ref _requests);
        return new LatencyScope(this);
    }

    public void RecordUpstreamError() => Interlocked.Increment(ref _upstreamErrors);

    public void RecordSettlement() => Interlocked.Increment(ref _settlements);

    public void RecordSettlementFailure() =>
        Interlocked.Increment(ref _settlementFailures);

    public void RecordReservationsReset(long count) =>
        Interlocked.Add(ref _reservationsReset, count);

    public GatewayMetricsDto Snapshot()
    {
        var requests = Interlocked.Read(ref _requests);
        var latencyMs = Interlocked.Read(ref _latencyMs);
        return new GatewayMetricsDto(
            requests,
            Interlocked.Read(ref _upstreamErrors),
            Interlocked.Read(ref _settlements),
            Interlocked.Read(ref _reservationsReset),
            requests == 0 ? 0 : (double)latencyMs / requests,
            Interlocked.Read(ref _settlementFailures));
    }

    private sealed class LatencyScope(GatewayMetrics metrics) : IDisposable
    {
        private readonly Stopwatch _stopwatch = Stopwatch.StartNew();

        public void Dispose() =>
            Interlocked.Add(
                ref metrics._latencyMs,
                (long)_stopwatch.Elapsed.TotalMilliseconds);
    }
}
