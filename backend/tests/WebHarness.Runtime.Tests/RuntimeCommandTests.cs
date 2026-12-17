namespace WebHarness.Runtime.Tests;

public sealed class RuntimeCommandTests
{
    private static readonly TimeSpan Budget = TimeSpan.FromSeconds(10);

    [Fact]
    public async Task SuccessfulCommandReturnsItsStdout()
    {
        var result = await CommandRunner.CaptureAsync(
            "/bin/echo", ["ok"], null, Budget, CommandKind.Generic);

        Assert.Equal(0, result.ExitCode);
        Assert.Equal("ok", System.Text.Encoding.UTF8.GetString(result.Stdout).Trim());
    }

    [Fact]
    public async Task CapturedFailuresKeepTheExitCode()
    {
        var result = await CommandRunner.CaptureAsync(
            "/usr/bin/env", ["false"], null, Budget, CommandKind.Generic);

        Assert.Equal(1, result.ExitCode);
    }

    [Fact]
    public async Task CheckedFailuresThrowWithTheExitCode()
    {
        var exception = await Assert.ThrowsAsync<CommandFailedException>(
            () => CommandRunner.RunAsync(
                "/usr/bin/env", ["false"], null, Budget,
                CommandKind.Generic, capture: false, checkExit: true));

        Assert.Contains("exit 1", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissingBinaryIsReportedAsUnavailable()
    {
        await Assert.ThrowsAsync<CommandUnavailableException>(() => CommandRunner.RunAsync(
            "/nonexistent/webharness-binary", [], null, Budget,
            CommandKind.Generic, capture: false, checkExit: true));
    }

    [Fact]
    public async Task TimeoutIsReportedSeparatelyFromFailure() =>
        await Assert.ThrowsAsync<CommandTimeoutException>(() => CommandRunner.RunAsync(
            "/bin/sleep", ["5"], null, TimeSpan.FromMilliseconds(150),
            CommandKind.Generic, capture: false, checkExit: true));

    [Fact]
    public async Task DockerPhrasesOnlyClassifyDockerCommands()
    {
        var command = new[]
        {
            "-c", "echo 'openvpn: No such file or directory' >&2; exit 1",
        };

        // The same stderr marks a docker invocation as unavailable…
        await Assert.ThrowsAsync<CommandUnavailableException>(() => CommandRunner.RunAsync(
            "/usr/bin/sh", command, null, Budget,
            CommandKind.Docker, capture: false, checkExit: true));

        // …while an sbx invocation only failed, matching the TS 502-vs-503 split.
        var exception = await Assert.ThrowsAsync<CommandFailedException>(
            () => CommandRunner.RunAsync(
                "/usr/bin/sh", command, null, Budget,
                CommandKind.Sbx, capture: false, checkExit: true));
        Assert.Equal(1, exception.ExitCode);
    }
}
