using WebHarness.Contracts;
using WebHarness.Infrastructure;

namespace WebHarness.Tests;

public sealed class CorrelationAndMetricsTests
{
    [Fact]
    public void CorrelationContextPushesAndRestores()
    {
        var original = CorrelationContext.Current;
        try
        {
            using (CorrelationContext.Push("req-1"))
            {
                Assert.Equal("req-1", CorrelationContext.Current);
                using (CorrelationContext.Push("req-2"))
                {
                    Assert.Equal("req-2", CorrelationContext.Current);
                }

                Assert.Equal("req-1", CorrelationContext.Current);
            }

            Assert.Equal(original, CorrelationContext.Current);
        }
        finally
        {
            CorrelationContext.Current = original;
        }
    }

    [Theory]
    [InlineData("req-1", true)]
    [InlineData("abc.DEF-123_xyz", true)]
    [InlineData("", false)]
    [InlineData("has space", false)]
    [InlineData("slash/value", false)]
    [InlineData("new\nline", false)]
    public void CorrelationIdsAreValidated(string value, bool valid) =>
        Assert.Equal(valid, CorrelationContext.IsValid(value));

    [Fact]
    public void ApiMetricsSnapshotAggregatesCounters()
    {
        var metrics = new ApiMetrics();
        metrics.RecordHttpRequest();
        metrics.RecordHttpRequest();
        metrics.RecordProvisioning(TimeSpan.FromMilliseconds(100));
        metrics.RecordProvisioning(TimeSpan.FromMilliseconds(300));
        metrics.RecordWorkspaceCreated();
        metrics.RecordWorkspaceDeleted();
        metrics.RecordSseConnected();
        metrics.RecordSseConnected();
        metrics.RecordSseDisconnected();

        var snapshot = metrics.Snapshot();
        Assert.Equal(2, snapshot.HttpRequests);
        Assert.Equal(2, snapshot.ProvisioningCompleted);
        Assert.Equal(200, snapshot.ProvisioningAverageMs);
        Assert.Equal(1, snapshot.WorkspacesCreated);
        Assert.Equal(1, snapshot.WorkspacesDeleted);
        Assert.Equal(2, snapshot.SseConnected);
        Assert.Equal(1, snapshot.SseDisconnected);
    }
}
