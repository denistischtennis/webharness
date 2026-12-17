using System.Text.Json;
using WebHarness.Contracts;

namespace WebHarness.Infrastructure.Assets;

public sealed record StoredSkill(string Name, string Description, bool Preloaded);

public sealed class GlobalSkills(WebHarnessOptions options) : IDisposable
{
    private static readonly string[] PreloadedNames = ["docx", "pdf", "pptx", "xlsx"];
    private readonly string _root = Path.Combine(options.StateDir, "global-skills");
    private readonly string _source = options.GlobalSkillsSource
        ?? Path.Combine(Environment.CurrentDirectory, "defaults", "v2", "skills");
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
        AssetFiles.EnsureDirectory(root,
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var marker = Path.Combine(root, ".preloaded-v1");
        if (!string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(marker))) return;
        foreach (var name in PreloadedNames)
        {
            var archive = AssetArchives.ArchiveSkillDirectory(
                Path.Combine(_source, name));
            await StoreAsync(accountId, archive, preloaded: true, replace: false,
                cancellationToken);
        }
        await AssetFiles.WriteAtomicAsync(marker, "ok\n",
            UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }

    public async Task<IReadOnlyList<StoredSkill>> ListAsync(
        Guid accountId,
        CancellationToken cancellationToken)
    {
        await EnsureAsync(accountId, cancellationToken);
        var root = Path.Combine(_root, accountId.ToString("D"));
        var result = new List<StoredSkill>();
        foreach (var file in Directory.EnumerateFiles(root, "*.json"))
        {
            try
            {
                var record = JsonSerializer.Deserialize<StoredSkill>(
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
            var bytes = await AssetFiles.ReadBytesOrNullAsync(
                Path.Combine(_root, accountId.ToString("D"), $"{item.Name}.zip"));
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
            : await AssetFiles.ReadBytesOrNullAsync(
                Path.Combine(_root, accountId.ToString("D"), $"{name}.zip"));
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
        var root = Path.Combine(_root, accountId.ToString("D"));
        var metadata = Path.Combine(root, $"{name}.json");
        if (string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(metadata)))
            return false;
        File.Delete(metadata);
        File.Delete(Path.Combine(root, $"{name}.zip"));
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
        var root = Path.Combine(_root, accountId.ToString("D"));
        AssetFiles.EnsureDirectory(root,
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var metadataFile = Path.Combine(root, $"{metadata.Name}.json");
        if (replace)
        {
            var existing = await AssetFiles.ReadOrNullAsync(metadataFile);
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

        var target = Path.Combine(root, $"{metadata.Name}.zip");
        var record = new StoredSkill(
            metadata.Name, metadata.Description, preloaded);
        var encoded = JsonSerializer.Serialize(record, AssetArchives.ManifestJson);
        if (!replace && File.Exists(target))
        {
            if (string.IsNullOrEmpty(await AssetFiles.ReadOrNullAsync(metadataFile)))
            {
                await AssetFiles.WriteAtomicAsync(metadataFile,
                    $"{encoded}\n",
                    UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            return record;
        }

        await AssetFiles.WriteAtomicAsync(
            target,
            ZipArchiveInspector.DecodeBase64Bytes(
                archive, AssetArchives.AssetMaxExpandedBytes),
            UnixFileMode.UserRead | UnixFileMode.UserWrite);
        await AssetFiles.WriteAtomicAsync(
            metadataFile,
            $"{encoded}\n",
            UnixFileMode.UserRead | UnixFileMode.UserWrite);
        return record;
    }
}

public sealed class AssetConflictException(string message) : Exception(message);
