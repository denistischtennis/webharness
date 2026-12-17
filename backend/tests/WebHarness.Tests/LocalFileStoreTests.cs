using WebHarness.Infrastructure.Assets;

namespace WebHarness.Tests;

public sealed class LocalFileStoreTests : IDisposable
{
    private readonly string _root =
        Path.Combine(Path.GetTempPath(), $"wh-store-{Guid.NewGuid():N}");
    private readonly LocalFileStore _store;

    public LocalFileStoreTests() => _store = new LocalFileStore(_root);

    public void Dispose()
    {
        if (Directory.Exists(_root))
        {
            Directory.Delete(_root, recursive: true);
        }
    }

    [Fact]
    public async Task WritesReadsListsAndDeletesWithinTheRoot()
    {
        await _store.WriteAllTextAsync("global-skills/acct/a.json", "{\"Name\":\"a\"}");
        await _store.WriteAllBytesAsync("global-skills/acct/a.zip", [1, 2, 3]);

        Assert.Equal("{\"Name\":\"a\"}", await _store.ReadAllTextAsync("global-skills/acct/a.json"));
        Assert.Equal([1, 2, 3], await _store.ReadAllBytesAsync("global-skills/acct/a.zip"));
        Assert.True(await _store.ExistsAsync("global-skills/acct/a.zip"));
        Assert.False(await _store.ExistsAsync("global-skills/acct/missing.zip"));
        Assert.Equal(["a.json"], await _store.ListFilesAsync("global-skills/acct", "*.json"));
        Assert.Empty(await _store.ListFilesAsync("global-skills/absent", "*.json"));
        Assert.Null(await _store.ReadAllTextAsync("global-skills/acct/missing.json"));

        await _store.DeleteAsync("global-skills/acct/a.zip");
        Assert.False(await _store.ExistsAsync("global-skills/acct/a.zip"));
    }

    [Fact]
    public async Task TraversalOutsideTheRootIsRejected()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _store.WriteAllTextAsync("../escape.txt", "x"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            _store.ReadAllTextAsync("../escape.txt"));
        Assert.Throws<InvalidOperationException>(() => _store.ResolvePath("../../etc/passwd"));
    }

    [Fact]
    public async Task WritesArePrivateByDefault()
    {
        if (!OperatingSystem.IsLinux())
        {
            return;
        }

        await _store.WriteAllTextAsync("secrets/key.json", "{}");
        var mode = File.GetUnixFileMode(_store.ResolvePath("secrets/key.json"));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, mode);
        var directoryMode = File.GetUnixFileMode(_store.ResolvePath("secrets"));
        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
            directoryMode);
    }

    [Fact]
    public void RelativeRootIsRejected() =>
        Assert.Throws<InvalidOperationException>(() => new LocalFileStore("relative/path"));
}
