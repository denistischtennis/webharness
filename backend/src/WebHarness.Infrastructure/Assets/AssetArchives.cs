using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace WebHarness.Infrastructure.Assets;

public sealed record SkillMetadata(string Name, string Description);

public sealed record McpMetadata(
    string Id,
    string Name,
    string Description,
    IReadOnlyList<string> Harnesses,
    string Entry);

public sealed record ToolCommandMetadata(string Name, string Path);

public sealed record ToolMetadata(
    string Id,
    string Name,
    string Description,
    string Version,
    IReadOnlyList<ToolCommandMetadata> Commands,
    string? Setup);

public sealed record InspectedSkill(SkillMetadata Metadata, IReadOnlyList<ArchiveFile> Files);

public sealed record InspectedMcp(McpMetadata Metadata, IReadOnlyList<ArchiveFile> Files);

public sealed record InspectedTool(ToolMetadata Metadata, IReadOnlyList<ArchiveFile> Files);

internal sealed record McpManifest(
    string? Id,
    string? Name,
    string? Description,
    IReadOnlyList<string?>? Harnesses,
    string? Entry);

internal sealed record ToolManifest(
    string? Id,
    string? Name,
    string? Description,
    string? Version,
    IReadOnlyList<ToolCommandManifest?>? Commands,
    string? Setup);

internal sealed record ToolCommandManifest(string? Name, string? Path);

public static partial class AssetArchives
{
    private const int SkillMaxFiles = 200;
    private const long AssetMaxFileBytes = 4 * 1024 * 1024;
    public const long AssetMaxExpandedBytes = 16 * 1024 * 1024;
    private const int ToolMaxFiles = 2_000;
    private const long ToolMaxFileBytes = 1024 * 1024;
    private const long ToolMaxExpandedBytes = 2L * 1024 * 1024 * 1024;

    public static readonly JsonSerializerOptions ManifestJson =
        new(JsonSerializerDefaults.Web)
        {
            UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        };

    [GeneratedRegex("^[a-z0-9][a-z0-9-]{0,63}$")]
    public static partial Regex PackageId();

    [GeneratedRegex("^[a-z0-9][a-z0-9._-]{0,63}$")]
    private static partial Regex ToolCommandName();

    [GeneratedRegex("^([a-z]+):\\s*[\"']?(.*?)[\"']?\\s*$")]
    private static partial Regex FrontmatterLine();

    public static InspectedSkill InspectSkill(string encodedArchive)
    {
        var bytes = ZipArchiveInspector.DecodeBase64Bytes(
            encodedArchive, AssetMaxExpandedBytes);
        using var stream = new MemoryStream(bytes, writable: false);
        var files = ZipArchiveInspector.Read(
            stream, SkillMaxFiles, AssetMaxFileBytes, AssetMaxExpandedBytes);
        var manifest = files.FirstOrDefault(file => file.Path == "SKILL.md")
            ?? throw new ArchiveException(
                "Skill ZIP must contain one root SKILL.md.");
        return new InspectedSkill(ParseSkillFrontmatter(manifest.Data), files);
    }

    public static InspectedMcp InspectMcp(string encodedArchive)
    {
        var bytes = ZipArchiveInspector.DecodeBase64Bytes(
            encodedArchive, AssetMaxExpandedBytes);
        using var stream = new MemoryStream(bytes, writable: false);
        var files = ZipArchiveInspector.Read(
            stream, SkillMaxFiles, AssetMaxFileBytes, AssetMaxExpandedBytes);
        var manifestFile = files.FirstOrDefault(file => file.Path == "mcp.json")
            ?? throw new ArchiveException(
                "MCP ZIP must contain one root mcp.json.");
        McpManifest manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<McpManifest>(
                manifestFile.Data, ManifestJson)
                ?? throw new ArchiveException("MCP ZIP manifest is invalid.");
        }
        catch (JsonException)
        {
            throw new ArchiveException("MCP ZIP manifest is invalid.");
        }

        ValidateId(manifest.Id, "MCP package ID");
        ValidateText(manifest.Name, 1, 200, "MCP package name");
        ValidateText(manifest.Description, 1, 2_000, "MCP package description");
        if (manifest.Harnesses is null)
            throw new ArchiveException("MCP ZIP manifest is invalid.");
        var harnesses = manifest.Harnesses
            .Where(id => id is "omp" or "grok")
            .Select(id => id!)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (harnesses.Count == 0) harnesses = ["omp"];
        var entry = SafeRelativePath(manifest.Entry, "MCP entry");
        if (!files.Any(file => file.Path == entry))
            throw new ArchiveException("MCP ZIP entry file does not exist.");

        return new InspectedMcp(
            new McpMetadata(
                manifest.Id!,
                manifest.Name!,
                manifest.Description!,
                harnesses,
                entry),
            files);
    }

    public static InspectedTool InspectTool(byte[] bytes, long maxBytes)
    {
        if (bytes.Length == 0 || bytes.Length > maxBytes)
            throw new ArchiveException(
                $"Tool ZIP must be between 1 byte and {Math.Max(1, maxBytes / (1024 * 1024))} MiB.");
        using var stream = new MemoryStream(bytes, writable: false);
        var files = ZipArchiveInspector.Read(
            stream, ToolMaxFiles, ToolMaxFileBytes, ToolMaxExpandedBytes);
        var manifestFile = files.FirstOrDefault(file => file.Path == "tool.json")
            ?? throw new ArchiveException(
                "Tool ZIP must contain one root tool.json.");
        ToolManifest manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<ToolManifest>(
                manifestFile.Data, ManifestJson)
                ?? throw new ArchiveException("Tool ZIP manifest is invalid.");
        }
        catch (JsonException)
        {
            throw new ArchiveException("Tool ZIP manifest is invalid.");
        }

        ValidateId(manifest.Id, "Tool package ID");
        ValidateText(manifest.Name, 1, 200, "Tool package name");
        ValidateText(manifest.Description, 1, 2_000, "Tool package description");
        ValidateText(manifest.Version, 1, 64, "Tool package version");
        if (manifest.Commands is null ||
            manifest.Commands.Count is < 1 or > 50)
        {
            throw new ArchiveException(
                "Tool ZIP must declare between 1 and 50 commands.");
        }
        var commands = new List<ToolCommandMetadata>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var command in manifest.Commands)
        {
            if (command?.Name is null ||
                !ToolCommandName().IsMatch(command.Name))
            {
                throw new ArchiveException("Tool command name is invalid.");
            }
            if (!names.Add(command.Name))
                throw new ArchiveException(
                    $"Duplicate tool command: {command.Name}");
            commands.Add(new ToolCommandMetadata(
                command.Name, SafeRelativePath(command.Path, "Tool command path")));
        }

        var setup = manifest.Setup is null
            ? null
            : SafeRelativePath(manifest.Setup, "Tool setup path");

        var paths = files.Select(file => file.Path).ToHashSet(StringComparer.Ordinal);
        if (setup is not null)
        {
            if (!paths.Contains(setup))
                throw new ArchiveException("Tool ZIP setup file does not exist.");
        }
        else
        {
            foreach (var command in commands)
                if (!paths.Contains(command.Path))
                    throw new ArchiveException(
                        $"Tool command file does not exist: {command.Path}");
        }

        return new InspectedTool(
            new ToolMetadata(
                manifest.Id!,
                manifest.Name!,
                manifest.Description!,
                manifest.Version!,
                commands,
                setup),
            files);
    }

    public static string ArchiveSkillDirectory(string root)
    {
        var encoded = Convert.ToBase64String(ArchiveDirectoryBytes(
            root, SkillMaxFiles, AssetMaxFileBytes,
            AssetMaxExpandedBytes, CompressionLevel.SmallestSize));
        InspectSkill(encoded);
        return encoded;
    }

    public static string ArchiveMcpDirectory(string root)
    {
        var encoded = Convert.ToBase64String(ArchiveDirectoryBytes(
            root, SkillMaxFiles, AssetMaxFileBytes,
            AssetMaxExpandedBytes, CompressionLevel.SmallestSize));
        InspectMcp(encoded);
        return encoded;
    }

    public static byte[] ArchiveToolDirectory(string root)
    {
        var bytes = ArchiveDirectoryBytes(
            root, ToolMaxFiles, ToolMaxFileBytes,
            ToolMaxExpandedBytes, CompressionLevel.NoCompression);
        InspectTool(bytes, ToolMaxExpandedBytes);
        return bytes;
    }

    private static byte[] ArchiveDirectoryBytes(
        string root,
        int maxFiles,
        long maxFileBytes,
        long maxExpandedBytes,
        CompressionLevel compression)
    {
        if (!Directory.Exists(root))
            throw new ArchiveException($"Asset directory does not exist: {root}");
        var paths = SourceFiles(root, root);
        if (paths.Count == 0 || paths.Count > maxFiles)
            throw new ArchiveException("Asset has an invalid file count.");
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        {
            long total = 0;
            foreach (var path in paths)
            {
                var file = Path.Combine(root, path.Replace('/', Path.DirectorySeparatorChar));
                var length = new FileInfo(file).Length;
                total += length;
                if (length > maxFileBytes || total > maxExpandedBytes)
                    throw new ArchiveException("Asset exceeds archive limits.");
                var entry = archive.CreateEntry(path, compression);
                using var target = entry.Open();
                using var source = File.OpenRead(file);
                source.CopyTo(target);
            }
        }
        var bytes = buffer.ToArray();
        if (bytes.Length == 0)
            throw new ArchiveException("Asset archive is empty.");
        return bytes;
    }

    private static List<string> SourceFiles(string root, string current)
    {
        var result = new List<string>();
        foreach (var entry in new DirectoryInfo(current).EnumerateFileSystemInfos())
        {
            if (entry.LinkTarget is not null ||
                entry.Attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new ArchiveException("Preloaded assets cannot contain symlinks.");
            }
            if (entry is DirectoryInfo directory)
                result.AddRange(SourceFiles(root, directory.FullName));
            else if (entry is FileInfo)
                result.Add(Path.GetRelativePath(root, entry.FullName)
                    .Replace(Path.DirectorySeparatorChar, '/'));
        }
        return result;
    }

    private static SkillMetadata ParseSkillFrontmatter(byte[] bytes)
    {
        var content = Encoding.UTF8.GetString(bytes);
        if (!content.StartsWith("---\n", StringComparison.Ordinal))
            throw new ArchiveException("SKILL.md needs YAML frontmatter.");
        var end = content.IndexOf("\n---\n", 4, StringComparison.Ordinal);
        if (end < 0)
            throw new ArchiveException("SKILL.md frontmatter is incomplete.");
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in content[4..end].Split('\n'))
        {
            var match = FrontmatterLine().Match(line);
            if (!match.Success) continue;
            values[match.Groups[1].Value] = match.Groups[2].Value;
        }
        var name = values.GetValueOrDefault("name") ?? "";
        var description = values.GetValueOrDefault("description") ?? "";
        if (!PackageId().IsMatch(name))
            throw new ArchiveException("SKILL.md name must match [a-z0-9][a-z0-9-]{0,63}.");
        ValidateText(description, 1, 2_000, "SKILL.md description");
        return new SkillMetadata(name, description);
    }

    private static void ValidateId(string? value, string label)
    {
        if (value is null || !PackageId().IsMatch(value))
            throw new ArchiveException($"{label} is invalid.");
    }

    private static void ValidateText(
        string? value, int minimum, int maximum, string label)
    {
        if (value is null || value.Length < minimum || value.Length > maximum)
            throw new ArchiveException($"{label} is invalid.");
    }

    private static string SafeRelativePath(string? value, string label)
    {
        if (value is null ||
            value.Length is < 1 or > 300 ||
            value.StartsWith('/') ||
            value.Contains('\\', StringComparison.Ordinal) ||
            value.Split('/').Any(part => part.Length == 0 || part is "." or ".."))
        {
            throw new ArchiveException($"{label} must be a safe relative path.");
        }
        return value;
    }
}
