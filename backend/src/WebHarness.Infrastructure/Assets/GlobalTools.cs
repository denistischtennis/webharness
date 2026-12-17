using System.Text.Json;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Assets;

public sealed record StoredTool(ToolMetadata Metadata, bool Preloaded);

public sealed record ToolPreloadSource(
    bool Optional,
    IReadOnlyList<string> RequiredFiles);

public sealed class GlobalTools(WebHarnessOptions options) : IDisposable
{
    private readonly string _root = Path.Combine(options.StateDir, "global-tools");
    private readonly string _source = options.GlobalToolsSource
        ?? Path.Combine(Environment.CurrentDirectory, "defaults", "v2", "tools");
    private readonly long _maxBytes = options.ToolMaxBytes;
    private readonly Dictionary<Guid, Task> _ensures = [];
    private readonly SemaphoreSlim _gate = new(1, 1);

    public async Task EnsureAsync(Guid accountId, CancellationToken cancellationToken)
    {
        Task running;
        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (_ensures.TryGetValue(accountId, out var existing))
            {
                running = existing;
            }
            else
            {
                running = EnsureCoreAsync(accountId, cancellationToken);
                _ensures[accountId] = running;
            }
        }
        finally
        {
            _gate.Release();
        }

        try
        {
            await running;
        }
        finally
        {
            await _gate.WaitAsync(CancellationToken.None);
            try
            {
                if (_ensures.TryGetValue(accountId, out var current) &&
                    ReferenceEquals(current, running))
                {
                    _ensures.Remove(accountId);
                }
            }
            finally
            {
                _gate.Release();
            }
        }
    }

    private async Task EnsureCoreAsync(Guid accountId, CancellationToken cancellationToken)
    {
        var root = Path.Combine(_root, accountId.ToString("D"));
        AssetFiles.EnsureDirectory(root, ToolDirectoryMode);
        var marker = Path.Combine(root, ".preloaded-v4");
        if (!string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(marker)))
        {
            MakePublic(root);
            return;
        }
        if (!Directory.Exists(_source))
            throw new AssetConflictException(
                $"Preloaded Tool source does not exist: {_source}");
        foreach (var directory in Directory.EnumerateDirectories(_source))
        {
            if (!await SourceAvailableAsync(directory, cancellationToken)) continue;
            var archive = AssetArchives.ArchiveToolDirectory(directory);
            await StoreAsync(accountId, archive, preloaded: true, replace: true,
                cancellationToken);
        }
        await AssetFiles.WriteAtomicAsync(
            marker, "ok\n", UnixFileMode.UserRead | UnixFileMode.UserWrite);
        MakePublic(root);
    }

    private static async Task<bool> SourceAvailableAsync(
        string root,
        CancellationToken cancellationToken)
    {
        var file = Path.Combine(root, "preload.json");
        var raw = await AssetFiles.ReadOrNullAsync(file);
        if (string.IsNullOrEmpty(raw)) return true;
        ToolPreloadSource source;
        try
        {
            source = JsonSerializer.Deserialize<ToolPreloadSource>(
                raw, AssetArchives.ManifestJson)
                ?? throw new AssetConflictException("Preloaded Tool manifest is invalid.");
        }
        catch (JsonException)
        {
            throw new AssetConflictException("Preloaded Tool manifest is invalid.");
        }
        if (source.RequiredFiles.Count > 100)
            throw new AssetConflictException(
                "Preloaded Tool requirement list is too large.");
        var missing = new List<string>();
        foreach (var relative in source.RequiredFiles)
        {
            if (relative.Length == 0 ||
                relative.StartsWith('/') ||
                relative.Contains('\\', StringComparison.Ordinal) ||
                relative.Split('/').Any(part =>
                    part.Length == 0 || part is "." or ".."))
            {
                throw new AssetConflictException(
                    "Preloaded Tool requirement must be a safe relative path.");
            }
            var path = Path.Combine(
                root, relative.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(path)) missing.Add(relative);
        }
        if (missing.Count == 0) return true;
        if (source.Optional) return false;
        throw new AssetConflictException(
            $"Preloaded Tool is missing required files: {string.Join(", ", missing)}");
    }

    public async Task<IReadOnlyList<StoredTool>> PackagesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var root = Path.Combine(_root, accountId.ToString("D"));
        var result = new List<StoredTool>();
        foreach (var file in Directory.EnumerateFiles(root, "*.json"))
        {
            if (Path.GetFileName(file) == "enabled.json") continue;
            try
            {
                var record = JsonSerializer.Deserialize<StoredTool>(
                    await File.ReadAllTextAsync(file, cancellationToken),
                    AssetArchives.ManifestJson);
                if (record is not null) result.Add(record);
            }
            catch (JsonException)
            {
                // Ignore a partially written record; a later sync rewrites it.
            }
        }
        return result
            .OrderBy(item => item.Metadata.Name, StringComparer.Ordinal)
            .ToList();
    }

    public async Task<GlobalToolsDto> ReadAsync(
        Guid accountId,
        int workspaceCount,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var packages = await PackagesAsync(accountId, cancellationToken);
        var enabledFile = Path.Combine(
            _root, accountId.ToString("D"), "enabled.json");
        var stored = await AssetFiles.ReadOrNullAsync(enabledFile);
        HashSet<string> enabled;
        if (string.IsNullOrEmpty(stored))
        {
            enabled = packages
                .Select(item => item.Metadata.Id)
                .ToHashSet(StringComparer.Ordinal);
            await WriteAsync(accountId, enabled.ToList(), cancellationToken);
        }
        else
        {
            enabled = ParseEnabled(stored);
        }

        return new GlobalToolsDto(
            packages.Select(item => new GlobalToolDto(
                item.Metadata.Id,
                item.Metadata.Name,
                item.Metadata.Description,
                item.Metadata.Version,
                item.Metadata.Commands.Select(command => command.Name).ToList(),
                item.Preloaded,
                enabled.Contains(item.Metadata.Id))).ToList(),
            workspaceCount);
    }

    public async Task InstallAsync(
        Guid accountId,
        byte[] archive,
        CancellationToken cancellationToken)
    {
        var inspected = AssetArchives.InspectTool(archive, _maxBytes);
        var current = await ReadAsync(accountId, 0, cancellationToken);
        var enabled = current.Items
            .Where(item => item.Enabled)
            .Select(item => item.Id)
            .ToHashSet(StringComparer.Ordinal);
        await StoreAsync(accountId, archive, preloaded: false, replace: true,
            cancellationToken);
        enabled.Add(inspected.Metadata.Id);
        await WriteAsync(accountId, enabled.ToList(), cancellationToken);
    }

    public async Task<bool> RemoveAsync(
        Guid accountId,
        string id,
        CancellationToken cancellationToken)
    {
        var root = Path.Combine(_root, accountId.ToString("D"));
        var metadataFile = Path.Combine(root, $"{id}.json");
        if (string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(metadataFile)))
            return false;
        var current = await ReadAsync(accountId, 0, cancellationToken);
        var enabled = current.Items
            .Where(item => item.Enabled && item.Id != id)
            .Select(item => item.Id)
            .ToHashSet(StringComparer.Ordinal);
        File.Delete(metadataFile);
        File.Delete(Path.Combine(root, $"{id}.zip"));
        await WriteAsync(accountId, enabled.ToList(), cancellationToken);
        return true;
    }

    public async Task WriteAsync(
        Guid accountId,
        IReadOnlyList<string> enabled,
        CancellationToken cancellationToken)
    {
        var packages = await PackagesAsync(accountId, cancellationToken);
        var known = packages
            .Select(item => item.Metadata.Id)
            .ToHashSet(StringComparer.Ordinal);
        if (enabled.FirstOrDefault(id => !known.Contains(id)) is { } unknown)
            throw new AssetConflictException($"Unknown global Tool: {unknown}.");
        var root = Path.Combine(_root, accountId.ToString("D"));
        AssetFiles.EnsureDirectory(root, ToolDirectoryMode);
        var file = Path.Combine(root, "enabled.json");
        await AssetFiles.WriteAtomicAsync(
            file,
            $"{JsonSerializer.Serialize(enabled, AssetArchives.ManifestJson)}\n",
            UnixFileMode.UserRead | UnixFileMode.UserWrite);
        AssetFiles.SetMode(file, ToolFileMode);
    }

    public async Task<IReadOnlyList<ToolMetadata>> EnabledPackagesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var current = await ReadAsync(accountId, 0, cancellationToken);
        var enabled = current.Items
            .Where(item => item.Enabled)
            .Select(item => item.Id)
            .ToHashSet(StringComparer.Ordinal);
        return (await PackagesAsync(accountId, cancellationToken))
            .Where(item => enabled.Contains(item.Metadata.Id))
            .Select(item => item.Metadata)
            .ToList();
    }

    public async Task<byte[]?> DownloadAsync(
        Guid accountId,
        string id,
        CancellationToken cancellationToken)
    {
        var package = (await PackagesAsync(accountId, cancellationToken))
            .FirstOrDefault(item => item.Metadata.Id == id);
        return package is null
            ? null
            : await AssetFiles.ReadBytesOrNullAsync(
                Path.Combine(_root, accountId.ToString("D"), $"{id}.zip"));
    }

    public void Dispose() => _gate.Dispose();

    private async Task StoreAsync(
        Guid accountId,
        byte[] archive,
        bool preloaded,
        bool replace,
        CancellationToken cancellationToken)
    {
        // Preloaded archives ship with the image; only operator uploads honour
        // WH_TOOL_MAX_BYTES, matching the pre-port behaviour.
        var inspected = AssetArchives.InspectTool(
            archive, preloaded ? long.MaxValue : _maxBytes);
        var metadata = inspected.Metadata;
        var root = Path.Combine(_root, accountId.ToString("D"));
        AssetFiles.EnsureDirectory(root, ToolDirectoryMode);
        var target = Path.Combine(root, $"{metadata.Id}.zip");
        var metadataFile = Path.Combine(root, $"{metadata.Id}.json");
        var record = JsonSerializer.Serialize(
            new StoredTool(metadata, preloaded), AssetArchives.ManifestJson);
        if (!replace && File.Exists(target))
        {
            if (string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(metadataFile)))
            {
                await AssetFiles.WriteAtomicAsync(
                    metadataFile,
                    $"{record}\n",
                    UnixFileMode.UserRead | UnixFileMode.UserWrite);
                AssetFiles.SetMode(metadataFile, ToolFileMode);
            }
            return;
        }

        await AssetFiles.WriteAtomicAsync(target, archive, ToolFileMode);
        await AssetFiles.WriteAtomicAsync(
            metadataFile, $"{record}\n", ToolFileMode);
    }

    private static HashSet<string> ParseEnabled(string value)
    {
        try
        {
            var ids = JsonSerializer.Deserialize<List<string>>(
                value, AssetArchives.ManifestJson);
            if (ids is not null) return ids.ToHashSet(StringComparer.Ordinal);
        }
        catch (JsonException)
        {
            // Treat a corrupt selection as the default set.
        }
        return [];
    }

    private static void MakePublic(string directory)
    {
        AssetFiles.SetMode(directory, ToolDirectoryMode);
        foreach (var file in Directory.EnumerateFiles(directory))
            AssetFiles.SetMode(file, ToolFileMode);
    }

    private const UnixFileMode ToolDirectoryMode =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
        UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
        UnixFileMode.OtherRead | UnixFileMode.OtherExecute;

    private const UnixFileMode ToolFileMode =
        UnixFileMode.UserRead | UnixFileMode.UserWrite |
        UnixFileMode.GroupRead | UnixFileMode.OtherRead;
}
