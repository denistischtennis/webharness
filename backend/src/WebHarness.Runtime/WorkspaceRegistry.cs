using System.Collections.Concurrent;
using System.Text.Json;

namespace WebHarness.Runtime;

/// <summary>
/// Shared in-memory store of API registrations (previously duplicated as
/// separate dictionaries in each workspace driver plus the router). The API
/// re-registers on most operations, so the store is write-through: a changed
/// registration is persisted atomically to a snapshot file and reloaded at
/// runtime startup, letting a restarted runtime route workspaces before the
/// API's first re-registration pass. Unchanged re-registrations (the common
/// case) cost one record comparison and no I/O.
/// </summary>
internal sealed class WorkspaceRegistry(string? persistencePath = null)
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly ConcurrentDictionary<Guid, WorkspaceRegistration> _registrations = new();
    private readonly object _persistGate = new();

    public bool Register(WorkspaceRegistration registration)
    {
        var changed = !_registrations.TryGetValue(registration.Id, out var existing) ||
            !Same(existing, registration);
        _registrations[registration.Id] = registration;
        if (changed)
        {
            Persist();
        }

        return changed;
    }

    public bool TryGet(Guid workspaceId, out WorkspaceRegistration registration) =>
        _registrations.TryGetValue(workspaceId, out registration!);

    public bool Contains(Guid workspaceId) => _registrations.ContainsKey(workspaceId);

    public string HarnessOf(Guid workspaceId) =>
        _registrations.TryGetValue(workspaceId, out var registration)
            ? registration.Harness
            : "omp";

    public Guid? AccountOf(Guid workspaceId) =>
        _registrations.TryGetValue(workspaceId, out var registration)
            ? registration.AccountId
            : null;

    public IReadOnlyList<string> PortsOf(Guid workspaceId) =>
        _registrations.TryGetValue(workspaceId, out var registration)
            ? registration.Ports
            : [];

    public VpnRegistration? VpnOf(Guid workspaceId) =>
        _registrations.TryGetValue(workspaceId, out var registration)
            ? new VpnRegistration(
                registration.VpnEnabled, registration.VpnConfig, registration.VpnAuth)
            : null;

    public string? IsolationOf(Guid workspaceId) =>
        _registrations.TryGetValue(workspaceId, out var registration)
            ? registration.Isolation
            : null;

    public bool Remove(Guid workspaceId)
    {
        var removed = _registrations.TryRemove(workspaceId, out _);
        if (removed)
        {
            Persist();
        }

        return removed;
    }

    public IReadOnlyList<WorkspaceRegistration> Snapshot() =>
        _registrations.Values
            .OrderBy(registration => registration.Id.ToString("D"), StringComparer.Ordinal)
            .ToList();

    /// <summary>
    /// Reloads registrations persisted by a previous runtime process.
    /// Returns the number restored; throws on a corrupt snapshot so the
    /// caller can log and start empty (the API re-registers regardless).
    /// </summary>
    public int Load()
    {
        if (persistencePath is null || !File.Exists(persistencePath))
        {
            return 0;
        }

        var registrations = JsonSerializer.Deserialize<List<WorkspaceRegistration>>(
            File.ReadAllText(persistencePath), JsonOptions)
            ?? throw new InvalidOperationException("Runtime registration snapshot is empty.");
        foreach (var registration in registrations)
        {
            _registrations[registration.Id] = registration;
        }

        // Snapshots written before owner-only creation stay readable until
        // the next change persists; tighten in place on load.
        if (OperatingSystem.IsLinux())
        {
            try
            {
                File.SetUnixFileMode(
                    persistencePath,
                    UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine(
                    $"warning: could not tighten registration snapshot permissions: {exception.Message}");
            }
        }

        return registrations.Count;
    }

    private void Persist()
    {
        if (persistencePath is null)
        {
            return;
        }

        lock (_persistGate)
        {
            try
            {
                var directory = Path.GetDirectoryName(persistencePath);
                if (!string.IsNullOrEmpty(directory))
                {
                    Directory.CreateDirectory(directory);
                }

                var tempPath = persistencePath + ".tmp-" + Guid.NewGuid().ToString("N");
                // The snapshot carries decrypted VPN config/auth (registrations
                // arrive opened from the API), so create it owner-only from
                // the start — never briefly world-readable like WriteAllText.
                var options = new FileStreamOptions
                {
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    Share = FileShare.None,
                };
                if (!OperatingSystem.IsWindows())
                {
                    options.UnixCreateMode =
                        UnixFileMode.UserRead | UnixFileMode.UserWrite;
                }

                using (var stream = new FileStream(tempPath, options))
                {
                    stream.Write(JsonSerializer.SerializeToUtf8Bytes(Snapshot(), JsonOptions));
                }

                File.Move(tempPath, persistencePath, overwrite: true);
            }
            catch (Exception exception) when (
                exception is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine(
                    $"warning: could not persist runtime registrations: {exception.Message}");
            }
        }
    }

    private static bool Same(WorkspaceRegistration left, WorkspaceRegistration right) =>
        left.Id == right.Id &&
        string.Equals(left.Harness, right.Harness, StringComparison.Ordinal) &&
        string.Equals(left.Isolation, right.Isolation, StringComparison.Ordinal) &&
        left.AutoStop == right.AutoStop &&
        left.AccountId == right.AccountId &&
        left.Ports.SequenceEqual(right.Ports) &&
        left.VpnEnabled == right.VpnEnabled &&
        string.Equals(left.VpnConfig, right.VpnConfig, StringComparison.Ordinal) &&
        string.Equals(left.VpnAuth, right.VpnAuth, StringComparison.Ordinal);
}
