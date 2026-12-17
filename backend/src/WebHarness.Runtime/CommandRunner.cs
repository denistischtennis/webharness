using System.Diagnostics;
using System.Text;

namespace WebHarness.Runtime;

internal sealed class CommandUnavailableException(string message) : Exception(message);

internal sealed class CommandFailedException(int? exitCode, string? detail = null)
    : Exception(
        $"The command failed{(exitCode is null ? "" : $" (exit {exitCode})")}." +
        (string.IsNullOrWhiteSpace(detail) ? "" : $" {detail.Trim()}"))
{
    public int? ExitCode { get; } = exitCode;
}

internal sealed class CommandTimeoutException() : Exception("The command timed out.");

internal sealed record CommandResult(int ExitCode, byte[] Stdout);

internal enum CommandKind
{
    Generic,
    Docker,
    Sbx,
}

internal static class CommandRunner
{
    private const int MaxOutput = 4 * 1024 * 1024;
    private const int MaxStderr = 16 * 1024;

    public static async Task<byte[]> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string? input,
        TimeSpan timeout,
        CommandKind kind,
        CancellationToken cancellationToken = default)
    {
        var result = await RunAsync(
            fileName, arguments, input, timeout, kind, capture: true,
            checkExit: true, cancellationToken);
        return result.Stdout;
    }

    public static Task<CommandResult> CaptureAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string? input,
        TimeSpan timeout,
        CommandKind kind,
        CancellationToken cancellationToken = default) =>
        RunAsync(
            fileName, arguments, input, timeout, kind, capture: true,
            checkExit: false, cancellationToken);

    public static async Task<CommandResult> RunAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        string? input,
        TimeSpan timeout,
        CommandKind kind,
        bool capture,
        bool checkExit,
        CancellationToken cancellationToken = default)
    {
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = fileName,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
        };
        foreach (var argument in arguments)
            process.StartInfo.ArgumentList.Add(argument);

        try
        {
            if (!process.Start())
                throw new CommandUnavailableException("The command could not be started.");
        }
        catch (Exception exception) when (
            exception is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            throw new CommandUnavailableException(
                "The command is not available.");
        }

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken);
        deadline.CancelAfter(timeout);

        var stderr = new StringBuilder();
        var stdout = new MemoryStream();
        var outputOverflow = false;

        var stdoutTask = Task.Run(async () =>
        {
            var buffer = new byte[16 * 1024];
            while (true)
            {
                var read = await process.StandardOutput.BaseStream.ReadAsync(
                    buffer, deadline.Token);
                if (read == 0) break;
                if (!capture) continue;
                if (stdout.Length + read > MaxOutput)
                {
                    if (!outputOverflow)
                    {
                        outputOverflow = true;
                        // Stop a spewing command now instead of at the deadline.
                        Kill(process);
                    }
                    continue;
                }
                await stdout.WriteAsync(buffer.AsMemory(0, read), deadline.Token);
            }
        }, deadline.Token);

        var stderrTask = Task.Run(async () =>
        {
            var buffer = new char[4096];
            while (true)
            {
                var read = await process.StandardError.ReadAsync(
                    buffer, deadline.Token);
                if (read == 0) break;
                lock (stderr)
                {
                    if (stderr.Length < MaxStderr)
                        stderr.Append(buffer, 0, read);
                }
            }
        }, deadline.Token);

        try
        {
            try
            {
                if (input is not null)
                    await process.StandardInput.WriteAsync(input.AsMemory(), deadline.Token);
                process.StandardInput.Close();
            }
            catch (IOException)
            {
                // Broken pipe: the process exited before reading all input.
                // Resolve with its exit code below, as the TS spawn handlers did.
            }

            await Task.WhenAll(
                stdoutTask, stderrTask, process.WaitForExitAsync(deadline.Token));
        }
        catch (OperationCanceledException)
        {
            Kill(process);
            if (cancellationToken.IsCancellationRequested)
                throw;
            throw new CommandTimeoutException();
        }
        catch (IOException)
        {
            // A drained/broken pipe mid-run: kill and resolve with the exit code
            // rather than surfacing a raw IOException as a 500.
            Kill(process);
            try
            {
                using var exitDeadline = new CancellationTokenSource(
                    TimeSpan.FromSeconds(5));
                await process.WaitForExitAsync(exitDeadline.Token);
            }
            catch (Exception)
            {
                // Fall through to the HasExited guard below.
            }
        }

        if (outputOverflow && checkExit)
            throw new CommandFailedException(
                process.HasExited ? process.ExitCode : null);
        if (!process.HasExited)
            throw new CommandFailedException(null, stderr.ToString());
        var result = new CommandResult(
            process.ExitCode, stdout.ToArray());
        if (!checkExit || result.ExitCode == 0) return result;

        if (LooksUnavailable(stderr.ToString(), kind))
            throw new CommandUnavailableException(
                "The command is not reachable.");
        throw new CommandFailedException(result.ExitCode, stderr.ToString());
    }

    public static Process StartStream(
        string fileName,
        IReadOnlyList<string> arguments)
    {
        var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = fileName,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
        };
        foreach (var argument in arguments)
            process.StartInfo.ArgumentList.Add(argument);
        try
        {
            if (!process.Start())
            {
                process.Dispose();
                throw new CommandUnavailableException("The command could not be started.");
            }
        }
        catch (Exception exception) when (
            exception is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            process.Dispose();
            throw new CommandUnavailableException(
                "The command is not available.");
        }
        return process;
    }

    public static void Kill(Process process)
    {
        try
        {
            if (!process.HasExited)
                process.Kill(entireProcessTree: true);
        }
        catch (Exception exception) when (
            exception is InvalidOperationException or
            System.ComponentModel.Win32Exception)
        {
            // Already exited (or raced with exit); callers must still dispose.
        }
    }

    // The daemon-detection phrases belong to docker alone; sbx failures are
    // only "unavailable" when the binary itself cannot be started, which the
    // process launch above already reports.
    private static bool LooksUnavailable(string stderr, CommandKind kind) =>
        kind == CommandKind.Docker &&
        (stderr.Contains("permission denied", StringComparison.OrdinalIgnoreCase) ||
         stderr.Contains("cannot connect", StringComparison.OrdinalIgnoreCase) ||
         stderr.Contains("is the docker daemon running", StringComparison.OrdinalIgnoreCase) ||
         stderr.Contains("no such file or directory", StringComparison.OrdinalIgnoreCase));
}
