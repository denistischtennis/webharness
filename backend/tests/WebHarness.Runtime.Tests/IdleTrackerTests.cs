namespace WebHarness.Runtime.Tests;

public sealed class IdleTrackerTests
{
    [Fact]
    public void ConcurrentConnectDisconnectLeavesNoLeakedConnections()
    {
        var tracker = new IdleTracker(TimeSpan.FromMinutes(30));
        var id = Guid.NewGuid();

        Parallel.For(0, 2_000, _ =>
        {
            using var connection = tracker.Connect(id, passive: false);
            tracker.Touch(id);
        });

        Assert.Equal(0, tracker.State(id).Connections);
        Assert.True(tracker.State(id).LastActivity > DateTimeOffset.MinValue);
    }

    [Fact]
    public void ConcurrentTouchesKeepLastActivityMonotonicEnoughToRead()
    {
        var tracker = new IdleTracker(TimeSpan.FromMinutes(30));
        var id = Guid.NewGuid();
        var before = DateTimeOffset.UtcNow;

        Parallel.For(0, 2_000, _ => tracker.Touch(id));

        Assert.True(tracker.State(id).LastActivity >= before);
    }
}
