using System.Collections.Concurrent;
using Microsoft.AspNetCore.Http;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Runtime;

public sealed class LiveConnections(ApiMetrics metrics)
{
    private readonly ConcurrentDictionary<long, Entry> _entries = new();
    private long _nextId;

    public CancellationToken Track(HttpContext context, Actor actor)
    {
        var cancellation = CancellationTokenSource.CreateLinkedTokenSource(
            context.RequestAborted);
        var remaining = actor.ExpiresAt - DateTimeOffset.UtcNow;
        if (remaining <= TimeSpan.Zero)
        {
            cancellation.Cancel();
        }
        else
        {
            // CancelAfter accepts at most ~24.8 days; clamp legacy far-future expiries.
            cancellation.CancelAfter(
                remaining > TimeSpan.FromDays(24) ? TimeSpan.FromDays(24) : remaining);
        }
        var id = Interlocked.Increment(ref _nextId);
        var entry = new Entry(id, actor.Id, actor.Session, cancellation);
        _entries[id] = entry;
        metrics.RecordSseConnected();

        context.Response.OnCompleted(() =>
        {
            Remove(id);
            return Task.CompletedTask;
        });
        return cancellation.Token;
    }

    public void RevokeSession(string session)
    {
        foreach (var entry in _entries.Values)
            if (entry.Session == session) entry.Cancel();
    }

    public void RevokeAccount(Guid accountId)
    {
        foreach (var entry in _entries.Values)
            if (entry.AccountId == accountId) entry.Cancel();
    }

    private void Remove(long id)
    {
        if (_entries.TryRemove(id, out var entry))
        {
            entry.Dispose();
            metrics.RecordSseDisconnected();
        }
    }

    private sealed record Entry(
        long Id,
        Guid AccountId,
        string Session,
        CancellationTokenSource Cancellation) : IDisposable
    {
        public void Cancel()
        {
            try
            {
                Cancellation.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // The response completed at the same time.
            }
        }

        public void Dispose() => Cancellation.Dispose();
    }
}
