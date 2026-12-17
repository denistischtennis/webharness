using System.Formats.Tar;
using System.IO.Compression;

namespace WebHarness.Runtime;

/// <summary>
/// Creates the gzipped tar archive that carries a workspace home directory
/// between backends during migration/upgrade. Both drivers produce and
/// consume exactly this format (Docker via a throwaway container's tar,
/// sbx via `sbx cp` + host-side packing), so the archive is the single
/// interchange format on the host. Entries are relative to the home root.
/// Pax entries are used so deep paths (node_modules) survive intact.
/// </summary>
internal static class MigrationArchive
{
    public static void CreateTarGzip(string sourceDirectory, string archivePath)
    {
        var fullSource = Path.GetFullPath(sourceDirectory);
        using var fileStream = File.Create(archivePath);
        using var gzip = new GZipStream(fileStream, CompressionMode.Compress);
        using var writer = new TarWriter(gzip, leaveOpen: false);
        foreach (var path in Directory
            .EnumerateFileSystemEntries(fullSource, "*", SearchOption.AllDirectories)
            .OrderBy(path => path, StringComparer.Ordinal))
        {
            var relative = Path.GetRelativePath(fullSource, path)
                .Replace('\\', '/');
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0 &&
                new FileInfo(path).LinkTarget is { } linkTarget)
            {
                writer.WriteEntry(new PaxTarEntry(TarEntryType.SymbolicLink, relative)
                {
                    LinkName = linkTarget.Replace('\\', '/'),
                });
                continue;
            }

            if ((attributes & FileAttributes.Directory) != 0)
            {
                writer.WriteEntry(new PaxTarEntry(TarEntryType.Directory, relative + "/")
                {
                    Mode = ModeOf(path, isDirectory: true),
                });
                continue;
            }

            var entry = new PaxTarEntry(TarEntryType.RegularFile, relative)
            {
                Mode = ModeOf(path, isDirectory: false),
            };
            using var entryStream = File.OpenRead(path);
            entry.DataStream = entryStream;
            writer.WriteEntry(entry);
        }
    }

    private static UnixFileMode ModeOf(string path, bool isDirectory)
    {
        if (OperatingSystem.IsLinux())
        {
            try
            {
                return File.GetUnixFileMode(path);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                // Fall through to the defaults below.
            }
        }

        return isDirectory
            ? UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
                UnixFileMode.OtherRead | UnixFileMode.OtherExecute
            : UnixFileMode.UserRead | UnixFileMode.UserWrite |
                UnixFileMode.GroupRead | UnixFileMode.OtherRead;
    }
}
