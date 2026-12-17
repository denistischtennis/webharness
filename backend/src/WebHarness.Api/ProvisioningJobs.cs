using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WebHarness.Domain;
using WebHarness.Infrastructure;
using WebHarness.Infrastructure.Accounts;
using WebHarness.Infrastructure.Runtime;

namespace WebHarness.Api;

public sealed record ProvisioningJob(Guid WorkspaceId, Guid AccountId, string Harness);

public sealed class ProvisioningJobs
{
    private readonly Channel<ProvisioningJob> _channel =
        Channel.CreateUnbounded<ProvisioningJob>(
            new UnboundedChannelOptions { SingleReader = false });

    public ValueTask EnqueueAsync(ProvisioningJob job, CancellationToken cancellationToken) =>
        _channel.Writer.WriteAsync(job, cancellationToken);

    public IAsyncEnumerable<ProvisioningJob> ReadAllAsync(
        CancellationToken cancellationToken) =>
        _channel.Reader.ReadAllAsync(cancellationToken);
}

public sealed partial class ProvisioningWorker(
    ProvisioningJobs queue,
    IServiceScopeFactory scopeFactory,
    ILogger<ProvisioningWorker> logger,
    ApiMetrics metrics) : BackgroundService
{
    private const int MaxConcurrentProvisioning = 4;
    private readonly SemaphoreSlim _slots = new(MaxConcurrentProvisioning);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var running = new HashSet<Task>();
        try
        {
            await foreach (var job in queue.ReadAllAsync(stoppingToken))
            {
                await _slots.WaitAsync(stoppingToken);
                var task = ProcessAsync(job, stoppingToken);
                lock (running) running.Add(task);
                _ = task.ContinueWith(
                    completed =>
                    {
                        _slots.Release();
                        lock (running) running.Remove(completed);
                    },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Shutdown: fall through and drain in-flight provisioning below.
        }
        Task[] pending;
        lock (running) pending = [.. running];
        await Task.WhenAll(pending).ConfigureAwait(false);
    }

    private async Task ProcessAsync(ProvisioningJob job, CancellationToken stoppingToken)
    {
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        await using var scope = scopeFactory.CreateAsyncScope();
        var accounts = scope.ServiceProvider.GetRequiredService<WorkspaceService>();
        var operations = scope.ServiceProvider.GetRequiredService<WorkspaceOperations>();
        var phase = ProvisioningPhases.Database;
        var completed = false;
        try
        {
            await operations.ProvisionAsync(
                job.AccountId,
                job.WorkspaceId,
                job.Harness,
                async next =>
                {
                    phase = next;
                    await accounts.SetProvisioningAsync(
                        job.WorkspaceId,
                        next == ProvisioningPhases.Ready
                            ? ProvisioningStates.Ready
                            : ProvisioningStates.Provisioning,
                        next,
                        null,
                        stoppingToken);
                },
                stoppingToken);
            completed = true;
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            LogProvisioningFailed(exception, job.WorkspaceId);
            try
            {
                await accounts.SetProvisioningAsync(
                    job.WorkspaceId,
                    ProvisioningStates.Failed,
                    phase,
                    exception.Message,
                    CancellationToken.None);
            }
            catch (Exception updateFailure)
            {
                LogFailureStateStoredFailed(updateFailure, job.WorkspaceId);
            }
        }

        if (completed)
        {
            metrics.RecordProvisioning(stopwatch.Elapsed);
        }
    }

    [LoggerMessage(
        EventId = 1,
        Level = LogLevel.Error,
        Message = "Workspace {WorkspaceId} provisioning failed.")]
    private partial void LogProvisioningFailed(Exception exception, Guid workspaceId);

    [LoggerMessage(
        EventId = 2,
        Level = LogLevel.Error,
        Message = "Workspace {WorkspaceId} failure state could not be stored.")]
    private partial void LogFailureStateStoredFailed(Exception exception, Guid workspaceId);
}
