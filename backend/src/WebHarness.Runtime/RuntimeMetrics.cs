using WebHarness.Contracts;

namespace WebHarness.Runtime;

/// <summary>
/// Content-free lifecycle counters for the runtime controller, surfaced via
/// the private socket's /metrics endpoint into the API's Diagnostics page.
/// </summary>
internal sealed class RuntimeMetrics
{
    private long _starts;
    private long _stops;
    private long _deletes;
    private long _idleStops;
    private long _migrations;

    public void RecordStart() => Interlocked.Increment(ref _starts);

    public void RecordStop() => Interlocked.Increment(ref _stops);

    public void RecordDelete() => Interlocked.Increment(ref _deletes);

    public void RecordIdleStops(long count) => Interlocked.Add(ref _idleStops, count);

    public void RecordMigration() => Interlocked.Increment(ref _migrations);

    public RuntimeMetricsDto Snapshot() => new(
        Interlocked.Read(ref _starts),
        Interlocked.Read(ref _stops),
        Interlocked.Read(ref _deletes),
        Interlocked.Read(ref _idleStops),
        Interlocked.Read(ref _migrations));
}
