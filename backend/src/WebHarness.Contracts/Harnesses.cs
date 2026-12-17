namespace WebHarness.Contracts;

public static class Harnesses
{
    public static readonly IReadOnlyList<HarnessDto> Catalog =
    [
        new HarnessDto(
            "omp",
            "Oh My Pi",
            "omp",
            "ACP",
            [
                "attachments",
                "files",
                "harness-settings",
                "history",
                "notifications",
                "permissions",
                "session-config",
            ]),
        new HarnessDto(
            "grok",
            "Grok Build",
            "Grok",
            "ACP",
            [
                "files",
                "notifications",
                "permissions",
                "session-config",
            ]),
    ];

    public static HarnessDto? Find(string id) =>
        Catalog.FirstOrDefault(harness => harness.Id == id);

    public static bool IsKnown(string id) => Find(id) is not null;
}
