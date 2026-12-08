import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const sourceCategories: Readonly<Record<string, string>> = {
  builtin: "Built-in",
  extension: "Built-in",
  custom: "Prompts",
  file: "Prompts",
  mcp_prompt: "Prompts",
  prompt: "Prompts",
  skill: "Skills",
};

type RpcCommand = { name: string; source: string };

function categoryFor(source: string): string {
  return (
    sourceCategories[source] ??
    source
      .split(/[_-]/)
      .filter(Boolean)
      .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
      .join(" ")
  );
}

/** Read OMP's source metadata without creating or mutating a durable session. */
export async function readCommandCategories(
  command: string,
  cwd: string,
  agentDir: string | undefined,
  environment: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, string>> {
  const child = spawn(command, ["--mode", "rpc", "--no-ui", "--no-session"], {
    cwd,
    env: agentDir
      ? { ...environment, PI_CODING_AGENT_DIR: agentDir }
      : environment,
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.on("error", () => undefined);
  // OMP may exit before reading the request; an unhandled stdin EPIPE would
  // otherwise terminate the whole runner process.
  child.stdin.on("error", () => undefined);
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  deadline.unref();
  const lines = createInterface({ input: child.stdout });
  const close = () => {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  child.stdin.end(
    `${JSON.stringify({ id: "workspace-harness-commands", type: "get_available_commands" })}\n`,
  );
  try {
    for await (const line of lines) {
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        !frame ||
        typeof frame !== "object" ||
        !("id" in frame) ||
        frame.id !== "workspace-harness-commands" ||
        !("success" in frame) ||
        frame.success !== true ||
        !("data" in frame) ||
        !frame.data ||
        typeof frame.data !== "object" ||
        !("commands" in frame.data) ||
        !Array.isArray(frame.data.commands)
      )
        continue;
      const categories = new Map<string, string>();
      for (const candidate of frame.data.commands) {
        if (
          candidate &&
          typeof candidate === "object" &&
          "name" in candidate &&
          typeof candidate.name === "string" &&
          "source" in candidate &&
          typeof candidate.source === "string"
        ) {
          const command = candidate as RpcCommand;
          categories.set(command.name, categoryFor(command.source));
        }
      }
      return categories;
    }
    return new Map();
  } finally {
    close();
  }
}
