using WebHarness.Infrastructure.Accounts;

namespace WebHarness.Tests;

public sealed class LoginLimiterTests
{
    [Fact]
    public void PairLimitBlocksAfterThirtyFailuresButNotOtherUsernames()
    {
        var limiter = new LoginLimiter();
        for (var attempt = 0; attempt < 30; attempt++)
        {
            Assert.True(limiter.TryBegin("203.0.113.1", "victim"));
            limiter.RecordFailure("203.0.113.1", "victim");
            limiter.End("203.0.113.1");
        }

        Assert.False(limiter.TryBegin("203.0.113.1", "victim"));
        // A different username from the same source is unaffected until the
        // higher per-source ceiling.
        Assert.True(limiter.TryBegin("203.0.113.1", "someone-else"));
        limiter.End("203.0.113.1");
    }

    [Fact]
    public void SuccessClearsOnlyItsOwnPair()
    {
        var limiter = new LoginLimiter();
        for (var attempt = 0; attempt < 29; attempt++)
        {
            limiter.RecordFailure("203.0.113.2", "victim");
        }

        limiter.RecordSuccess("203.0.113.2", "attacker");
        limiter.RecordFailure("203.0.113.2", "victim");

        // The attacker's own success must not reset the victim's counter:
        // the pair is now at the limit.
        Assert.False(limiter.TryBegin("203.0.113.2", "victim"));
        // ...while the attacker's pair itself starts clean.
        Assert.True(limiter.TryBegin("203.0.113.2", "attacker"));
        limiter.End("203.0.113.2");
    }

    [Fact]
    public void SourceCeilingBoundsSprayingAcrossUsernames()
    {
        var limiter = new LoginLimiter();
        for (var user = 0; user < 10; user++)
        {
            for (var attempt = 0; attempt < 30; attempt++)
            {
                limiter.RecordFailure("203.0.113.3", $"user-{user}");
            }
        }

        Assert.False(limiter.TryBegin("203.0.113.3", "brand-new"));
        Assert.True(limiter.TryBegin("203.0.113.4", "brand-new"));
        limiter.End("203.0.113.4");
    }

    [Fact]
    public void ConcurrencyCapIsPerSource()
    {
        var limiter = new LoginLimiter();
        for (var attempt = 0; attempt < 4; attempt++)
        {
            Assert.True(limiter.TryBegin("203.0.113.5", "owner"));
        }

        Assert.False(limiter.TryBegin("203.0.113.5", "owner"));
        Assert.True(limiter.TryBegin("203.0.113.6", "owner"));

        limiter.End("203.0.113.5");
        Assert.True(limiter.TryBegin("203.0.113.5", "owner"));
    }
}
