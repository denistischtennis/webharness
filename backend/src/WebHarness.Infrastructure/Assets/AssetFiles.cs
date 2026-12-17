using System.Text;

namespace WebHarness.Infrastructure.Assets;

internal static class AssetFiles
{
    public static void EnsureDirectory(string path, UnixFileMode mode)
    {
        Directory.CreateDirectory(path);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, mode);
    }

    public static async Task<string?> ReadOrNullAsync(string path)
    {
        try
        {
            return await File.ReadAllTextAsync(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
    }

    public static async Task<byte[]?> ReadBytesOrNullAsync(string path)
    {
        try
        {
            return await File.ReadAllBytesAsync(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
    }

    public static Task WriteAtomicAsync(
        string path,
        string content,
        UnixFileMode mode) =>
        WriteAtomicAsync(path, Encoding.UTF8.GetBytes(content), mode);

    public static async Task WriteAtomicAsync(
        string path,
        byte[] content,
        UnixFileMode mode)
    {
        var directory = Path.GetDirectoryName(path)
            ?? throw new InvalidOperationException("Asset path has no directory.");
        Directory.CreateDirectory(directory);
        var pending = $"{path}.{Guid.NewGuid():N}.pending";
        try
        {
            // Create with the final mode (TS writeFile {mode}) rather than
            // chmod-after-write, so contents are never briefly world-readable.
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
            };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = mode;
            await using (var stream = new FileStream(pending, options))
            {
                await stream.WriteAsync(content);
            }
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(pending, mode);
            File.Move(pending, path, overwrite: true);
        }
        finally
        {
            try
            {
                File.Delete(pending);
            }
            catch (IOException)
            {
                // The rename already removed the pending file.
            }
        }
    }

    public static void SetMode(string path, UnixFileMode mode)
    {
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, mode);
    }
}
