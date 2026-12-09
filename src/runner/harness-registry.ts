import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import {
  deleteGrokSession,
  type GrokHome,
  grokEnvironment,
  grokSettings,
  prepareGrokHome,
  writeGrokSetting,
} from "./grok-config.ts";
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

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Native `codex login` state; the CLI owns both credential and model config. */
async function nativeCodexHome(
  context: RunnerHarnessContext,
): Promise<{ home: string; model: string; models: string[] }> {
  const home = resolve(
    context.environment.WH_CODEX_HOME ??
      context.environment.CODEX_HOME ??
      join(context.environment.HOME ?? "/home/node", ".codex"),
  );
  await mkdir(home, { recursive: true, mode: 0o700 });
  let configured = context.environment.WH_CODEX_MODEL ?? "";
  if (!configured) {
    const config = await readFile(join(home, "config.toml"), "utf8").catch(
      () => "",
    );
    configured = /^\s*model\s*=\s*"([^"]+)"/m.exec(config)?.[1] ?? "";
  }
  const models = list(context.environment.WH_CODEX_MODELS);
  if (configured && !models.includes(configured)) models.unshift(configured);
  return { home, model: configured, models };
}

const prepareCodex: PrepareHarness = async (context) => {
  if (!context.gatewayUrl && !context.gatewayKey) {
    const native = await nativeCodexHome(context);
    return {
      id: "codex",
      version: sharedHarnessRegistry.codex.version,
      createSession: (stateFile, sessionCwd) =>
        new CodexSession({
          cwd: sessionCwd ?? context.cwd,
          command: context.environment.WH_CODEX_BIN || "codex",
          stateFile,
          codexHome: native.home,
          model: native.model,
          models: native.models,
          environment: context.environment,
        }),
      readSettings: async () => ({ groups: [] }),
    };
  }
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
        efforts: prepared.efforts,
        environment: context.environment,
      }),
    readSettings: async () => ({ groups: [] }),
  };
};

const prepareClaude: PrepareHarness = async (context) => {
  if (!context.gatewayUrl && !context.gatewayKey) {
    const configDir = resolve(
      context.environment.WH_CLAUDE_CONFIG_DIR ??
        context.environment.CLAUDE_CONFIG_DIR ??
        join(context.environment.HOME ?? "/home/node", ".claude"),
    );
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    // ClaudeSession.history()/deleteNative() resolve the transcript root from
    // process.env, so mirror the gateway path's global assignment here too.
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const model =
      context.environment.WH_CLAUDE_MODEL ??
      context.environment.ANTHROPIC_MODEL ??
      "";
    const models = list(context.environment.WH_CLAUDE_MODELS);
    if (model && !models.includes(model)) models.unshift(model);
    return {
      id: "claude",
      version: sharedHarnessRegistry.claude.version,
      createSession: (stateFile, sessionCwd) =>
        new ClaudeSession({
          cwd: sessionCwd ?? context.cwd,
          stateFile,
          configDir,
          executable: context.environment.WH_CLAUDE_BIN,
          model,
          models,
          environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
          mcpServers: context.mcpServers,
        }),
      readSettings: async () => ({ groups: [] }),
    };
  }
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
        efforts: prepared.efforts,
        environment: prepared.environment,
        mcpServers: context.mcpServers,
      }),
    readSettings: async () => ({ groups: [] }),
  };
};

const prepareGrok: PrepareHarness = async (context) => {
  let environment: NodeJS.ProcessEnv;
  let home: string;
  let preparedGrok: GrokHome | undefined;
  if (!context.gatewayUrl && !context.gatewayKey) {
    home = resolve(
      context.environment.WH_GROK_HOME ??
        context.environment.GROK_HOME ??
        join(context.environment.HOME ?? "/home/node", ".grok"),
    );
    await mkdir(home, { recursive: true, mode: 0o700 });
    environment = grokEnvironment(home, context.environment);
  } else {
    const { url, key } = gateway("grok", context);
    preparedGrok = await prepareGrokHome(
      context.stateDir,
      url,
      key,
      context.environment,
    );
    ({ home, environment } = preparedGrok);
  }
  const settings = preparedGrok
    ? {
        readSettings: async (): Promise<HarnessSettingsResponse> =>
          grokSettings(
            await preparedGrok.readDefaultEffort(),
            await preparedGrok.readApprovalMode(),
          ),
        writeSetting: (input: HarnessSettingInput) =>
          writeGrokSetting(preparedGrok, input),
      }
    : {
        readSettings: async (): Promise<HarnessSettingsResponse> => ({
          groups: [],
        }),
      };
  return {
    id: "grok",
    version: sharedHarnessRegistry.grok.version,
    createSession: (stateFile, sessionCwd) =>
      new Session({
        cwd: sessionCwd ?? context.cwd,
        command: context.environment.WH_GROK_BIN || "grok",
        commandArgs: ["agent", "stdio"],
        agentName: sharedHarnessRegistry.grok.agentName,
        stateFile,
        mcpServers: context.mcpServers,
        environment,
        deleteMethod: "x.ai/session/delete",
        deleteFallback: (sessionId) => deleteGrokSession(home, sessionId),
        turnStallMs: Number(context.environment.WH_TURN_STALL_MS) || undefined,
        commandCategories: async () => new Map<string, string>(),
      }),
    ...settings,
  };
};

/** Static runner registry: adding a harness requires one typed definition. */
export const runnerHarnessRegistry = {
  omp: prepareOmp,
  codex: prepareCodex,
  claude: prepareClaude,
  grok: prepareGrok,
} satisfies Record<HarnessId, PrepareHarness>;
