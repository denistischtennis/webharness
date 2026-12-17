using System.Text.Json;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Assets;

public sealed record StoredMcp(McpMetadata Metadata, bool Preloaded);

public sealed record EnabledMcp(McpMetadata Metadata, string Archive);

public sealed class GlobalMcps(WebHarnessOptions options, IFileStore store) : IDisposable
{
    private readonly string _source = options.GlobalMcpsSource
        ?? Path.Combine(Environment.CurrentDirectory, "defaults", "v2", "mcps");
    private readonly Dictionary<Guid, Task> _ensures = [];
    private readonly SemaphoreSlim _gate = new(1, 1);

    private static string FilePath(string root, string name) => $"{root}/{name}";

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
        var root = $"global-mcps/{accountId:D}";
        await store.EnsureDirectoryAsync(root, cancellationToken);
        var marker = FilePath(root, ".preloaded-v1");
        if (!string.IsNullOrEmpty(await store.ReadAllTextAsync(marker, cancellationToken))) return;
        if (!Directory.Exists(_source))
            throw new AssetConflictException(
                $"Preloaded MCP source does not exist: {_source}");
        foreach (var directory in Directory.EnumerateDirectories(_source))
        {
            var archive = AssetArchives.ArchiveMcpDirectory(directory);
            await StoreAsync(accountId, archive, preloaded: true, replace: false,
                cancellationToken);
        }
        await store.WriteAllTextAsync(marker, "ok\n", cancellationToken);
    }

    public async Task<IReadOnlyList<StoredMcp>> PackagesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var root = $"global-mcps/{accountId:D}";
        var result = new List<StoredMcp>();
        foreach (var file in await store.ListFilesAsync(root, "*.json", cancellationToken))
        {
            if (file == "enabled.json") continue;
            try
            {
                var text = await store.ReadAllTextAsync(FilePath(root, file), cancellationToken);
                if (text is null) continue;
                var record = JsonSerializer.Deserialize<StoredMcp>(
                    text, AssetArchives.ManifestJson);
                if (record is not null)
                {
                    // Stored metadata may predate the omp/grok-only world; filter
                    // like the TS storedHarnesses transform on every read.
                    var harnesses = record.Metadata.Harnesses
                        .Where(id => id is "omp" or "grok")
                        .Distinct(StringComparer.Ordinal)
                        .ToList();
                    if (harnesses.Count == 0) harnesses = ["omp"];
                    result.Add(record with
                    {
                        Metadata = record.Metadata with { Harnesses = harnesses },
                    });
                }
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

    public async Task<GlobalMcpsDto> ReadAsync(
        Guid accountId,
        int workspaceCount,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var packages = await PackagesAsync(accountId, cancellationToken);
        var enabledFile = FilePath($"global-mcps/{accountId:D}", "enabled.json");
        var stored = await store.ReadAllTextAsync(enabledFile, cancellationToken);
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

        return new GlobalMcpsDto(
            packages.Select(item => new GlobalMcpDto(
                item.Metadata.Id,
                item.Metadata.Name,
                item.Metadata.Description,
                item.Metadata.Harnesses,
                item.Preloaded,
                enabled.Contains(item.Metadata.Id))).ToList(),
            workspaceCount);
    }

    public async Task InstallAsync(
        Guid accountId,
        string archive,
        CancellationToken cancellationToken)
    {
        var inspected = AssetArchives.InspectMcp(archive);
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
        var root = $"global-mcps/{accountId:D}";
        var metadataFile = FilePath(root, $"{id}.json");
        if (string.IsNullOrEmpty(await store.ReadAllTextAsync(metadataFile, cancellationToken)))
            return false;
        var current = await ReadAsync(accountId, 0, cancellationToken);
        var enabled = current.Items
            .Where(item => item.Enabled && item.Id != id)
            .Select(item => item.Id)
            .ToHashSet(StringComparer.Ordinal);
        await store.DeleteAsync(metadataFile, cancellationToken);
        await store.DeleteAsync(FilePath(root, $"{id}.zip"), cancellationToken);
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
            throw new AssetConflictException($"Unknown global MCP: {unknown}.");
        var root = $"global-mcps/{accountId:D}";
        await store.EnsureDirectoryAsync(root, cancellationToken);
        var file = FilePath(root, "enabled.json");
        await store.WriteAllTextAsync(
            file,
            $"{JsonSerializer.Serialize(enabled, AssetArchives.ManifestJson)}\n",
            cancellationToken);
    }

    public async Task<IReadOnlyList<EnabledMcp>> EnabledPackagesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var current = await ReadAsync(accountId, 0, cancellationToken);
        var enabled = current.Items
            .Where(item => item.Enabled)
            .Select(item => item.Id)
            .ToHashSet(StringComparer.Ordinal);
        var packages = await PackagesAsync(accountId, cancellationToken);
        var result = new List<EnabledMcp>();
        foreach (var package in packages.Where(
                     item => enabled.Contains(item.Metadata.Id)))
        {
            var bytes = await store.ReadAllBytesAsync(
                FilePath($"global-mcps/{accountId:D}", $"{package.Metadata.Id}.zip"),
                cancellationToken);
            if (bytes is not null)
            {
                result.Add(new EnabledMcp(
                    package.Metadata, Convert.ToBase64String(bytes)));
            }
        }
        return result;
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
            : await store.ReadAllBytesAsync(
                FilePath($"global-mcps/{accountId:D}", $"{id}.zip"), cancellationToken);
    }

    public void Dispose() => _gate.Dispose();

    private async Task StoreAsync(
        Guid accountId,
        string archive,
        bool preloaded,
        bool replace,
        CancellationToken cancellationToken)
    {
        var inspected = AssetArchives.InspectMcp(archive);
        var metadata = inspected.Metadata;
        var root = $"global-mcps/{accountId:D}";
        await store.EnsureDirectoryAsync(root, cancellationToken);
        var target = FilePath(root, $"{metadata.Id}.zip");
        var metadataFile = FilePath(root, $"{metadata.Id}.json");
        var record = JsonSerializer.Serialize(
            new StoredMcp(metadata, preloaded), AssetArchives.ManifestJson);
        if (!replace && await store.ExistsAsync(target, cancellationToken))
        {
            if (string.IsNullOrEmpty(await store.ReadAllTextAsync(metadataFile, cancellationToken)))
            {
                await store.WriteAllTextAsync(
                    metadataFile, $"{record}\n", cancellationToken);
            }
            return;
        }

        await store.WriteAllBytesAsync(
            target,
            ZipArchiveInspector.DecodeBase64Bytes(
                archive, AssetArchives.AssetMaxExpandedBytes),
            cancellationToken);
        await store.WriteAllTextAsync(
            metadataFile, $"{record}\n", cancellationToken);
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
}
