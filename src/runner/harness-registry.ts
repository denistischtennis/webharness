import { mkdir, writeFile } from "node:fs/promises";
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
  grok: prepareGrok,
} satisfies Record<HarnessId, PrepareHarness>;
