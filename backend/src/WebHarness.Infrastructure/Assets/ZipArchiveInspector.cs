using System.IO.Compression;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Assets;

public sealed class ArchiveException(string message) : Exception(message);

public sealed record ArchiveFile(string Path, byte[] Data);

public static class ZipArchiveInspector
{
    public static List<ArchiveFile> Read(
        Stream stream,
        int maxFiles,
        long maxFileBytes,
        long maxExpandedBytes)
    {
        using var archive = Open(stream);
        var entries = archive.Entries.Where(entry => entry.Name.Length > 0).ToList();
        if (entries.Count == 0)
            throw new ArchiveException(
                $"Archive must contain between 1 and {maxFiles} files.");
        if (entries.Count > maxFiles)
            throw new ArchiveException(
                $"Archive must contain between 1 and {maxFiles} files.");

        var paths = entries.Select(entry => SafePath(entry.FullName)).ToList();
        var roots = paths.Select(path => path.Split('/')[0]).ToHashSet(StringComparer.Ordinal);
        var prefix = roots.Count == 1 && paths.All(path => path.Contains('/'))
            ? $"{roots.First()}/"
            : "";
        var relative = paths
            .Select(path => path.StartsWith(prefix, StringComparison.Ordinal)
                ? path[prefix.Length..]
                : path)
            .ToList();
        if (relative.ToHashSet(StringComparer.Ordinal).Count != relative.Count)
            throw new ArchiveException("Archive contains duplicate paths.");

        var result = new List<ArchiveFile>(entries.Count);
        long total = 0;
        for (var index = 0; index < entries.Count; index++)
        {
            var path = relative[index];
            if (path.Length == 0) throw new ArchiveException("Archive is invalid.");
            var remaining = maxExpandedBytes - total;
            var limit = Math.Min(maxFileBytes, remaining);
            using var buffer = new MemoryStream();
            var chunk = new byte[81920];
            long fileBytes = 0;
            try
            {
                using var entryStream = entries[index].Open();
                while (true)
                {
                    var read = entryStream.Read(chunk, 0, chunk.Length);
                    if (read == 0) break;
                    fileBytes += read;
                    if (fileBytes > maxFileBytes || fileBytes > limit)
                        throw new ArchiveException(
                            maxFileBytes <= remaining
                                ? "Archive file exceeds its size limit."
                                : "Archive expands beyond its size limit.");
                    buffer.Write(chunk, 0, read);
                }
            }
            catch (InvalidDataException)
            {
                // Draining an entry verifies its CRC; a mismatch must not escape as a 500.
                throw new ArchiveException($"Archive entry \"{path}\" is corrupt.");
            }
            total += fileBytes;
            result.Add(new ArchiveFile(path, buffer.ToArray()));
        }

        return result;
    }

    private static ZipArchive Open(Stream stream)
    {
        try
        {
            return new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
        }
        catch (InvalidDataException)
        {
            throw new ArchiveException("Archive is not a valid ZIP file.");
        }
    }

    public static string SafePath(string value)
    {
        var path = value.Replace('\\', '/');
        if (path.StartsWith('/') ||
            path.Contains('\0', StringComparison.Ordinal) ||
            path.Split('/').Any(part => part.Length == 0 || part is "." or ".."))
        {
            throw new ArchiveException("Archive contains an unsafe path.");
        }
        return path;
    }

    public static byte[] DecodeBase64Bytes(string encoded, long maxBytes)
    {
        if (!Base64Archive.TryDecode(encoded, maxBytes, out var bytes) ||
            bytes.Length == 0)
        {
            throw new ArchiveException("Archive size is invalid.");
        }

        return bytes;
    }
}
