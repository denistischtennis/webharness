using System.Collections.Concurrent;

namespace WebHarness.Infrastructure.Accounts;

/// <summary>
/// Online password-guessing throttle. Failures are counted per
/// (source, username) pair so one account's successful sign-in cannot reset
/// an attacker's failures against a different username from the same source
/// (shared NAT/proxy included); a separate, higher per-source ceiling still
/// bounds username spraying from one source. Concurrency is capped per
/// source (slow scrypt attempts from one tenant cannot starve everyone).
/// All state is in-memory and per-process, as before.
/// </summary>
public sealed class LoginLimiter
{
    private const int MaxPairFailures = 30;
    private const int MaxSourceFailures = 300;
    private const int MaxConcurrentPerSource = 4;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(1);
    private readonly ConcurrentDictionary<string, Failures> _pairs = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, Failures> _sources = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, int> _inFlightBySource = new(StringComparer.Ordinal);

    public bool TryBegin(string source, string username)
    {
        var now = DateTimeOffset.UtcNow;
        if (!WithinLimit(_pairs, PairKey(source, username), MaxPairFailures, now) ||
            !WithinLimit(_sources, source, MaxSourceFailures, now))
        {
            return false;
        }

        var inFlight = _inFlightBySource.AddOrUpdate(source, 1, (_, count) => count + 1);
        if (inFlight > MaxConcurrentPerSource)
        {
            End(source);
            return false;
        }

        Prune(now);
        return true;
    }

    public void RecordFailure(string source, string username)
    {
        var now = DateTimeOffset.UtcNow;
        Increment(_pairs, PairKey(source, username), now);
        Increment(_sources, source, now);
    }

    /// <summary>Clears only this (source, username) pair, never other usernames' failures from the same source.</summary>
    public void RecordSuccess(string source, string username) =>
        _pairs.TryRemove(PairKey(source, username), out _);

    public void End(string source)
    {
        var remaining = _inFlightBySource.AddOrUpdate(
            source, 0, (_, count) => Math.Max(0, count - 1));
        if (remaining == 0)
        {
            _inFlightBySource.TryRemove(source, out _);
        }
    }

    private static string PairKey(string source, string username) =>
        source + "\n" + username;

    private static bool WithinLimit(
        ConcurrentDictionary<string, Failures> failures,
        string key,
        int maxFailures,
        DateTimeOffset now)
    {
        var entry = failures.GetOrAdd(key, _ => new Failures(now + Window));
        lock (entry)
        {
            if (now >= entry.ResetAt)
            {
                entry.Count = 0;
                entry.ResetAt = now + Window;
            }
            return entry.Count < maxFailures;
        }
    }

    private static void Increment(
        ConcurrentDictionary<string, Failures> failures,
        string key,
        DateTimeOffset now)
    {
        var entry = failures.GetOrAdd(key, _ => new Failures(now + Window));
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

    private void Prune(DateTimeOffset now)
    {
        if (_pairs.Count + _sources.Count <= 1024) return;
        foreach (var pair in _pairs)
            if (now >= pair.Value.ResetAt) _pairs.TryRemove(pair.Key, out _);
        foreach (var pair in _sources)
            if (now >= pair.Value.ResetAt) _sources.TryRemove(pair.Key, out _);
    }

    private sealed class Failures(DateTimeOffset resetAt)
    {
        public int Count;
        public DateTimeOffset ResetAt = resetAt;
    }
}
