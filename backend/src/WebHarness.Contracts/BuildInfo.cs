using System.Reflection;

namespace WebHarness.Contracts;

/// <summary>
/// Build identity shared by every host process. The authoritative value is
/// <c>WH_BUILD_VERSION</c> (set by the install/upgrade tooling to
/// <c>&lt;package-version&gt;+&lt;git-sha&gt;</c>); without it the assembly
/// informational version is used so plain `dotnet build` output still reports
/// the package version. The browser bundle carries the same identity in
/// <c>dist/version.json</c> (see <c>scripts/write-version.mjs</c>), which lets
/// the UI detect a stale shell served by a newer API (or vice versa).
/// </summary>
public static class BuildInfo
{
    public static string Version { get; } = ResolveVersion();

    /// <summary>The git revision embedded in <see cref="Version"/>, if any.</summary>
    public static string? GitSha
    {
        get
        {
            var separator = Version.IndexOf('+');
            return separator >= 0 && separator + 1 < Version.Length
                ? Version[(separator + 1)..]
                : null;
        }
    }

    private static string ResolveVersion()
    {
        var fromEnvironment = Environment.GetEnvironmentVariable("WH_BUILD_VERSION");
        if (!string.IsNullOrWhiteSpace(fromEnvironment))
        {
            return fromEnvironment.Trim();
        }

        var informational = typeof(BuildInfo).Assembly
            .GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion;
        return string.IsNullOrWhiteSpace(informational) ? "unknown" : informational;
    }
}
