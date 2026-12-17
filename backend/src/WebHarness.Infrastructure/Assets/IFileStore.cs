namespace WebHarness.Infrastructure.Assets;

/// <summary>
/// Persistence seam for account-global asset archives (Skills, MCPs, Tools)
/// under the operator state directory. Services speak in store-relative
/// paths ("global-skills/{accountId}/{name}.zip"); the local implementation
/// maps them onto the filesystem with the same atomic-write and mode
/// discipline the services used directly (0600 files created atomically,
/// 0700 directories). Operator-provided source trees under defaults/ are
/// read directly by the services and intentionally stay outside the store.
/// A future object-storage implementation can replace the local one without
/// touching service logic (see docs/refactor-plan.md Batch 10 decision).
/// </summary>
public interface IFileStore
{
    Task<string?> ReadAllTextAsync(string relativePath, CancellationToken cancellationToken = default);

    Task<byte[]?> ReadAllBytesAsync(string relativePath, CancellationToken cancellationToken = default);

    Task WriteAllTextAsync(string relativePath, string contents, CancellationToken cancellationToken = default);

    Task WriteAllBytesAsync(string relativePath, byte[] contents, CancellationToken cancellationToken = default);

    Task<bool> ExistsAsync(string relativePath, CancellationToken cancellationToken = default);

    Task DeleteAsync(string relativePath, CancellationToken cancellationToken = default);

    /// <summary>File names (not paths) in a store directory matching the pattern.</summary>
    Task<IReadOnlyList<string>> ListFilesAsync(
        string relativeDirectory, string pattern, CancellationToken cancellationToken = default);

    Task EnsureDirectoryAsync(string relativeDirectory, CancellationToken cancellationToken = default);

    /// <summary>
    /// Absolute, traversal-guarded path for a store-relative path. For the
    /// rare callers that still need filesystem access (mode adjustments on
    /// publicly-readable tool archives).
    /// </summary>
    string ResolvePath(string relativePath);
}

public sealed class LocalFileStore(string rootPath) : IFileStore
{
    private static readonly UnixFileMode DirectoryMode =
        UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
    private static readonly UnixFileMode FileMode =
        UnixFileMode.UserRead | UnixFileMode.UserWrite;

    private readonly string _root = ResolveRoot(rootPath);

    public Task<string?> ReadAllTextAsync(
        string relativePath, CancellationToken cancellationToken = default) =>
        AssetFiles.ReadOrNullAsync(Resolve(relativePath));

    public Task<byte[]?> ReadAllBytesAsync(
        string relativePath, CancellationToken cancellationToken = default) =>
        AssetFiles.ReadBytesOrNullAsync(Resolve(relativePath));

    public async Task WriteAllTextAsync(
        string relativePath, string contents, CancellationToken cancellationToken = default)
    {
        await EnsureParentDirectoryAsync(relativePath, cancellationToken);
        await AssetFiles.WriteAtomicAsync(Resolve(relativePath), contents, FileMode);
    }

    public async Task WriteAllBytesAsync(
        string relativePath, byte[] contents, CancellationToken cancellationToken = default)
    {
        await EnsureParentDirectoryAsync(relativePath, cancellationToken);
        await AssetFiles.WriteAtomicAsync(Resolve(relativePath), contents, FileMode);
    }

    private async Task EnsureParentDirectoryAsync(
        string relativePath, CancellationToken cancellationToken)
    {
        var parent = Path.GetDirectoryName(relativePath);
        if (!string.IsNullOrEmpty(parent))
        {
            await EnsureDirectoryAsync(parent, cancellationToken);
        }
    }

    public Task<bool> ExistsAsync(
        string relativePath, CancellationToken cancellationToken = default) =>
        Task.FromResult(File.Exists(Resolve(relativePath)));

    public Task DeleteAsync(
        string relativePath, CancellationToken cancellationToken = default)
    {
        File.Delete(Resolve(relativePath));
        return Task.CompletedTask;
    }

    public Task<IReadOnlyList<string>> ListFilesAsync(
        string relativeDirectory, string pattern, CancellationToken cancellationToken = default)
    {
        var directory = Resolve(relativeDirectory);
        if (!Directory.Exists(directory))
        {
            return Task.FromResult<IReadOnlyList<string>>([]);
        }

        return Task.FromResult<IReadOnlyList<string>>(
            Directory.EnumerateFiles(directory, pattern)
                .Select(Path.GetFileName)
                .Where(name => name is not null)
                .Select(name => name!)
                .ToList());
    }

    public Task EnsureDirectoryAsync(
        string relativeDirectory, CancellationToken cancellationToken = default)
    {
        AssetFiles.EnsureDirectory(Resolve(relativeDirectory), DirectoryMode);
        return Task.CompletedTask;
    }

    public string ResolvePath(string relativePath) => Resolve(relativePath);

    private string Resolve(string relativePath)
    {
        var full = Path.GetFullPath(Path.Combine(_root, relativePath));
        var prefix = _root.EndsWith(Path.DirectorySeparatorChar)
            ? _root
            : _root + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, StringComparison.Ordinal) &&
            !string.Equals(full, _root, StringComparison.Ordinal))
        {
            throw new InvalidOperationException(
                $"Asset store path escapes its root: {relativePath}");
        }

        return full;
    }

    private static string ResolveRoot(string rootPath)
    {
        if (string.IsNullOrWhiteSpace(rootPath) || !Path.IsPathFullyQualified(rootPath))
        {
            throw new InvalidOperationException(
                "The asset file store root must be an absolute path.");
        }

        return Path.GetFullPath(rootPath);
    }
}
