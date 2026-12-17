namespace WebHarness.Runtime;

/// <summary>Fixed paths inside the workspace image; never supplied by clients.</summary>
internal static class RuntimePaths
{
    public const string Home = "/home/node";
    public const string Workspace = "/home/node/workspace";
    public const string StateDir = "/home/node/.workspace-harness";
    public const string RunnerSocket = "/home/node/.workspace-harness/runner.sock";
    public const string AppDir = "/opt/workspace-harness";
    public const string Bridge = "/opt/workspace-harness/src/runtime/bridge.ts";
    public const string ToolArchives = "/opt/workspace-harness/tool-archives";
}
