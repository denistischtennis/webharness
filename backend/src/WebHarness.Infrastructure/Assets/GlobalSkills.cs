using System.Text.Json;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Assets;

public sealed record StoredSkill(string Name, string Description, bool Preloaded);

public sealed class GlobalSkills(WebHarnessOptions options, IFileStore store) : IDisposable
{
    private static readonly string[] PreloadedNames = ["docx", "pdf", "pptx", "xlsx"];
    private readonly string _source = options.GlobalSkillsSource
        ?? Path.Combine(Environment.CurrentDirectory, "defaults", "v2", "skills");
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
        var root = $"global-skills/{accountId:D}";
        await store.EnsureDirectoryAsync(root, cancellationToken);
        var marker = FilePath(root, ".preloaded-v1");
        if (!string.IsNullOrEmpty(await store.ReadAllTextAsync(marker, cancellationToken))) return;
        foreach (var name in PreloadedNames)
        {
            var archive = AssetArchives.ArchiveSkillDirectory(
                Path.Combine(_source, name));
            await StoreAsync(accountId, archive, preloaded: true, replace: false,
                cancellationToken);
        }
        await store.WriteAllTextAsync(marker, "ok\n", cancellationToken);
    }

    public async Task<IReadOnlyList<StoredSkill>> ListAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var root = $"global-skills/{accountId:D}";
        var result = new List<StoredSkill>();
        foreach (var file in await store.ListFilesAsync(root, "*.json", cancellationToken))
        {
            try
            {
                var text = await store.ReadAllTextAsync(
                    FilePath(root, file), cancellationToken);
                if (text is null) continue;
                var record = JsonSerializer.Deserialize<StoredSkill>(
                    text, AssetArchives.ManifestJson);
                if (record is not null) result.Add(record);
            }
            catch (JsonException)
            {
                // Ignore a partially written record; a later sync rewrites it.
            }
        }
        return result
            .OrderBy(item => item.Name, StringComparer.Ordinal)
            .ToList();
    }

    public async Task<IReadOnlyList<string>> CustomArchivesAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var items = (await ListAsync(accountId, cancellationToken))
            .Where(item => !item.Preloaded);
        var result = new List<string>();
        foreach (var item in items)
        {
            var bytes = await store.ReadAllBytesAsync(
                FilePath($"global-skills/{accountId:D}", $"{item.Name}.zip"), cancellationToken);
            if (bytes is not null) result.Add(Convert.ToBase64String(bytes));
        }
        return result;
    }

    public async Task<byte[]?> DownloadAsync(
        Guid accountId,
        string name,
        CancellationToken cancellationToken)
    {
        var item = (await ListAsync(accountId, cancellationToken))
            .FirstOrDefault(candidate => candidate.Name == name);
        return item is null
            ? null
            : await store.ReadAllBytesAsync(
                FilePath($"global-skills/{accountId:D}", $"{name}.zip"), cancellationToken);
    }

    public async Task<StoredSkill> InstallAsync(
        Guid accountId,
        string archive,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        return await StoreAsync(accountId, archive, preloaded: false,
            replace: true, cancellationToken);
    }

    public async Task<bool> RemoveAsync(
        Guid accountId,
        string name,
        CancellationToken cancellationToken)
    {
        var root = $"global-skills/{accountId:D}";
        var metadata = FilePath(root, $"{name}.json");
        if (string.IsNullOrEmpty(await store.ReadAllTextAsync(metadata, cancellationToken)))
            return false;
        await store.DeleteAsync(metadata, cancellationToken);
        await store.DeleteAsync(FilePath(root, $"{name}.zip"), cancellationToken);
        return true;
    }

    public async Task<GlobalSkillsDto> ResponseAsync(
        Guid accountId,
        int workspaceCount,
        CancellationToken cancellationToken)
    {
        var items = await ListAsync(accountId, cancellationToken);
        return new GlobalSkillsDto(
            items.Select(item => new GlobalSkillDto(
                item.Name, item.Description, item.Preloaded)).ToList(),
            workspaceCount);
    }

    public void Dispose() => _gate.Dispose();

    private async Task<StoredSkill> StoreAsync(
        Guid accountId,
        string archive,
        bool preloaded,
        bool replace,
        CancellationToken cancellationToken)
    {
        var inspected = AssetArchives.InspectSkill(archive);
        var metadata = inspected.Metadata;
        var root = $"global-skills/{accountId:D}";
        await store.EnsureDirectoryAsync(root, cancellationToken);
        var metadataFile = FilePath(root, $"{metadata.Name}.json");
        if (replace)
        {
            var existing = await store.ReadAllTextAsync(metadataFile, cancellationToken);
            if (!string.IsNullOrEmpty(existing))
            {
                try
                {
                    var existingRecord = JsonSerializer.Deserialize<StoredSkill>(
                        existing, AssetArchives.ManifestJson);
                    if (existingRecord?.Preloaded == true)
                        throw new AssetConflictException(
                            "Custom Skill name conflicts with a bundled Skill.");
                }
                catch (JsonException)
                {
                    // Replace a corrupt record.
                }
            }
        }

        var target = FilePath(root, $"{metadata.Name}.zip");
        var record = new StoredSkill(
            metadata.Name, metadata.Description, preloaded);
        var encoded = JsonSerializer.Serialize(record, AssetArchives.ManifestJson);
        if (!replace && await store.ExistsAsync(target, cancellationToken))
        {
            if (string.IsNullOrEmpty(await store.ReadAllTextAsync(metadataFile, cancellationToken)))
            {
                await store.WriteAllTextAsync(
                    metadataFile, $"{encoded}\n", cancellationToken);
            }
            return record;
        }

        await store.WriteAllBytesAsync(
            target,
            ZipArchiveInspector.DecodeBase64Bytes(
                archive, AssetArchives.AssetMaxExpandedBytes),
            cancellationToken);
        await store.WriteAllTextAsync(
            metadataFile, $"{encoded}\n", cancellationToken);
        return record;
    }
}

public sealed class AssetConflictException(string message) : Exception(message);
