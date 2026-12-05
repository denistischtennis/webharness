import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import {
  type HarnessId,
  harnessRegistry as sharedHarnessRegistry,
} from "../shared/harness.ts";
import type {
  HarnessSettingInput,
  HarnessSettingsResponse,
} from "../shared/settings.ts";
import { prepareClaudeEnvironment } from "./claude-config.ts";
import { ClaudeSession } from "./claude-session.ts";
import { prepareCodexHome } from "./codex-config.ts";
import { CodexSession } from "./codex-session.ts";
import { readCommandCategories } from "./command-catalog.ts";
import { gatewayModelsConfig } from "./gateway.ts";
import type { HarnessSession } from "./harness-session.ts";
import {
  readHarnessSettings,
  writeHarnessSetting,
} from "./harness-settings.ts";
import { Session } from "./session.ts";

export interface RunnerHarnessContext {
  cwd: string;
  stateDir: string;
  environment: NodeJS.ProcessEnv;
  mcpServers: McpServer[];
  gatewayUrl?: string;
  gatewayKey?: string;
}

export interface PreparedHarness {
  readonly id: HarnessId;
  readonly version: string;
  createSession(stateFile: string, cwd?: string): HarnessSession;
  readSettings(): Promise<HarnessSettingsResponse>;
  writeSetting?(input: HarnessSettingInput): Promise<boolean>;
}

type PrepareHarness = (
  context: RunnerHarnessContext,
) => Promise<PreparedHarness>;

function gateway(
  id: HarnessId,
  context: RunnerHarnessContext,
): { url: string; key: string } {
  if (!context.gatewayUrl || !context.gatewayKey)
    throw new Error(
      `${sharedHarnessRegistry[id].name} requires the model gateway.`,
    );
  return { url: context.gatewayUrl, key: context.gatewayKey };
}

const prepareOmp: PrepareHarness = async (context) => {
  let agentDir = context.environment.WH_AGENT_DIR
    ? resolve(context.environment.WH_AGENT_DIR)
    : undefined;
  if (context.gatewayUrl) {
    const gatewayAgentDir = resolve(context.stateDir, "gateway-agent");
    await mkdir(gatewayAgentDir, { recursive: true, mode: 0o700 });
    await writeFile(
      resolve(gatewayAgentDir, "models.yml"),
      gatewayModelsConfig(context.gatewayUrl),
      { mode: 0o600 },
    );
    agentDir = gatewayAgentDir;
  }
  const command = context.environment.WH_OMP_BIN || "omp";
  let categoryCache:
    | { value: ReadonlyMap<string, string>; expiresAt: number }
    | undefined;
  let categoryLoad: Promise<ReadonlyMap<string, string>> | undefined;
  const commandCategories = (
    names: readonly string[],
  ): Promise<ReadonlyMap<string, string>> => {
    if (
      categoryCache &&
      categoryCache.expiresAt > Date.now() &&
      names.every((name) => categoryCache?.value.has(name))
    )
      return Promise.resolve(categoryCache.value);
    if (categoryLoad) return categoryLoad;
    categoryLoad = readCommandCategories(
      command,
      context.cwd,
      agentDir,
      context.environment,
    )
      .catch(() => categoryCache?.value ?? new Map<string, string>())
      .then((value) => {
        categoryCache = { value, expiresAt: Date.now() + 5_000 };
        return value;
      })
      .finally(() => {
        categoryLoad = undefined;
      });
    return categoryLoad;
  };
  return {
    id: "omp",
    version: sharedHarnessRegistry.omp.version,
    createSession: (stateFile, sessionCwd) =>
      new Session({
        cwd: sessionCwd ?? context.cwd,
        command,
        stateFile,
        mcpServers: context.mcpServers,
        agentDir,
        environment: context.environment,
        turnStallMs: Number(context.environment.WH_TURN_STALL_MS) || undefined,
        commandCategories,
      }),
    readSettings: () => readHarnessSettings(command, agentDir),
    writeSetting: (input) => writeHarnessSetting(input, command, agentDir),
  };
};

const prepareCodex: PrepareHarness = async (context) => {
  const { url, key } = gateway("codex", context);
  const prepared = await prepareCodexHome(context.stateDir, url, key);
  return {
    id: "codex",
    version: sharedHarnessRegistry.codex.version,
    createSession: (stateFile, sessionCwd) =>
      new CodexSession({
        cwd: sessionCwd ?? context.cwd,
        command: context.environment.WH_CODEX_BIN || "codex",
        stateFile,
        codexHome: prepared.home,
        model: prepared.model,
        models: prepared.models,
        environment: context.environment,
      }),
    readSettings: async () => ({ groups: [] }),
  };
};

const prepareClaude: PrepareHarness = async (context) => {
  const { url, key } = gateway("claude", context);
  const prepared = await prepareClaudeEnvironment(context.stateDir, url, key);
  return {
    id: "claude",
    version: sharedHarnessRegistry.claude.version,
    createSession: (stateFile, sessionCwd) =>
      new ClaudeSession({
        cwd: sessionCwd ?? context.cwd,
        stateFile,
        configDir: prepared.configDir,
        executable: context.environment.WH_CLAUDE_BIN,
        model: prepared.model,
        models: prepared.models,
        environment: prepared.environment,
        mcpServers: context.mcpServers,
      }),
    readSettings: async () => ({ groups: [] }),
  };
};

/** Static runner registry: adding a harness requires one typed definition. */
export const runnerHarnessRegistry = {
  omp: prepareOmp,
  codex: prepareCodex,
  claude: prepareClaude,
} satisfies Record<HarnessId, PrepareHarness>;
