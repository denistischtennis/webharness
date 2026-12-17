using System.Collections.Concurrent;

namespace WebHarness.Infrastructure.Accounts;

public sealed class LoginLimiter
{
    private const int MaxFailures = 30;
    private const int MaxConcurrent = 4;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);
    private readonly ConcurrentDictionary<string, Failures> _failures = new(StringComparer.Ordinal);
    private int _inFlight;

    public bool TryBegin(string source)
    {
        var now = DateTimeOffset.UtcNow;
        var entry = _failures.GetOrAdd(source, _ => new Failures(now + Window));
        lock (entry)
        {
            if (now >= entry.ResetAt)
            {
                entry.Count = 0;
                entry.ResetAt = now + Window;
            }
            if (entry.Count >= MaxFailures) return false;
        }
        if (Interlocked.Increment(ref _inFlight) > MaxConcurrent)
        {
            Interlocked.Decrement(ref _inFlight);
            return false;
        }
        Prune(now);
        return true;
    }

    public void RecordFailure(string source)
    {
        var now = DateTimeOffset.UtcNow;
        var entry = _failures.GetOrAdd(source, _ => new Failures(now + Window));
        lock (entry)
        {
            if (now >= entry.ResetAt)
            {
                entry.Count = 0;
                entry.ResetAt = now + Window;
            }
            entry.Count++;
        }
    }

    public void RecordSuccess(string source) => _failures.TryRemove(source, out _);

    public void End() => Interlocked.Decrement(ref _inFlight);

    private void Prune(DateTimeOffset now)
    {
        if (_failures.Count <= 1024) return;
        foreach (var pair in _failures)
            if (now >= pair.Value.ResetAt) _failures.TryRemove(pair.Key, out _);
    }

    private sealed class Failures(DateTimeOffset resetAt)
    {
        public int Count;
        public DateTimeOffset ResetAt = resetAt;
    }
}
