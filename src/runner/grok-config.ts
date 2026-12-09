import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  type HarnessSettingInput,
  type HarnessSettingsResponse,
  reasoningEffortValues,
} from "../shared/settings.ts";

function toml(value: string): string {
  return JSON.stringify(value);
}

const PROXY_VARIABLES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "FTP_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "ftp_proxy",
] as const;

/**
 * sbx routes workspace traffic through a transparent policy proxy. Grok's
 * reqwest client rejects `NO_PROXY=*` and would otherwise send model-gateway
 * requests to the HTTP CONNECT listener, so the child gets a direct route.
 */
export function grokEnvironment(
  home: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sanitized = { ...environment };
  for (const name of PROXY_VARIABLES) delete sanitized[name];
  return {
    ...sanitized,
    GROK_HOME: home,
    GROK_TITLE_REFRESH: "false",
    GROK_TURN_SUMMARY: "false",
    GROK_TELEMETRY_ENABLED: "0",
  };
}

function contextWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function efforts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.flatMap((entry) =>
        typeof entry === "string" && entry.trim() ? [entry.trim()] : [],
      ),
    ),
  ];
}

function effortLabel(value: string): string {
  const label =
    value === "xhigh"
      ? "Extra High"
      : value
          .replace(/[-_]/g, " ")
          .replace(/\b\w/g, (letter) => letter.toUpperCase());
  return `${label} Effort`;
}

const defaultEffortFile = "default-effort";

const effortRank = new Map(
  reasoningEffortValues.map((value, index) => [value, index]),
);

/**
 * Grok rejects reasoning efforts its model does not declare, so an account
 * default outside the model's range is clamped to the closest declared level:
 * levels above the range fall to its highest effort (`max` -> `xhigh` on a
 * model that tops out at `xhigh`), levels below rise to its lowest. Unknown
 * free-form efforts keep the `medium`/first fallback.
 */
function preferredEffort(
  values: string[],
  preferred: string | null,
): string | undefined {
  if (!values.length) return undefined;
  if (preferred && values.includes(preferred)) return preferred;
  const target =
    preferred === null || preferred === "auto"
      ? undefined
      : effortRank.get(preferred);
  if (target !== undefined) {
    let below: string | undefined;
    let belowRank = -1;
    let above: string | undefined;
    let aboveRank = Number.POSITIVE_INFINITY;
    for (const value of values) {
      const rank = effortRank.get(value);
      if (rank === undefined) continue;
      if (rank <= target && rank > belowRank) {
        below = value;
        belowRank = rank;
      }
      if (rank >= target && rank < aboveRank) {
        above = value;
        aboveRank = rank;
      }
    }
    if (below !== undefined) return below;
    if (above !== undefined) return above;
  }
  return values.includes("medium") ? "medium" : values[0];
}

function configText(
  catalog: { id: string; contextWindow?: number; efforts: string[] }[],
  baseUrl: string,
  model: string,
  preferred: string | null,
): string {
  return [
    "[models]",
    `default = ${toml(model)}`,
    `allowed_models = [${catalog.map(({ id }) => toml(id)).join(", ")}]`,
    "",
    ...catalog.flatMap((entry) => [
      `[model.${toml(entry.id)}]`,
      `model = ${toml(entry.id)}`,
      `name = ${toml(entry.id)}`,
      `base_url = ${toml(baseUrl)}`,
      'env_key = "WH_MODEL_GATEWAY_KEY"',
      'api_backend = "chat_completions"',
      ...(entry.contextWindow
        ? [`context_window = ${entry.contextWindow}`]
        : []),
      ...(entry.efforts.length
        ? [
            "reasoning_efforts = [",
            ...entry.efforts.map((effort, index) => {
              const chosen = preferredEffort(entry.efforts, preferred);
              return `  { value = ${toml(effort)}, label = ${toml(effortLabel(effort))}${effort === chosen ? ", default = true" : ""} }${index === entry.efforts.length - 1 ? "" : ","}`;
            }),
            "]",
          ]
        : []),
      "",
    ]),
  ].join("\n");
}

export interface GrokHome {
  home: string;
  environment: NodeJS.ProcessEnv;
  model: string;
  models: string[];
  readDefaultEffort(): Promise<string>;
  setDefaultEffort(value: string): Promise<void>;
}

/** The account-global default effort, persisted next to the Grok home. */
export function grokSettings(defaultEffort: string): HarnessSettingsResponse {
  return {
    groups: [
      {
        id: "AI Model Defaults",
        label: "AI Model Defaults",
        settings: [
          {
            id: "reasoning",
            label: "Reasoning",
            description:
              "Default effort level for thinking-capable models. A model without it uses the closest supported level.",
            scope: "global",
            type: "select",
            value: defaultEffort,
            options: reasoningEffortValues.map((value) => ({
              value,
              label: value === "off" ? "Off" : value,
            })),
          },
        ],
      },
    ],
  };
}

export async function writeGrokSetting(
  home: GrokHome,
  input: HarnessSettingInput,
): Promise<boolean> {
  if (input.id !== "reasoning" || typeof input.value !== "string") return false;
  if (!reasoningEffortValues.includes(input.value)) return false;
  await home.setDefaultEffort(input.value);
  return true;
}

/** Build the private Grok home for the workspace model gateway. */
export async function prepareGrokHome(
  stateDir: string,
  gatewayUrl: string,
  gatewayKey: string,
  environment: NodeJS.ProcessEnv,
): Promise<GrokHome> {
  const home = join(stateDir, "grok-home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const baseUrl = new URL("/model-gateway/v1", gatewayUrl).href.replace(
    /\/$/,
    "",
  );
  const response = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${gatewayKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Grok model catalog is unavailable.");
  const payload = (await response.json()) as {
    data?: { id?: unknown; context_length?: unknown; efforts?: unknown }[];
  };
  const catalog: {
    id: string;
    contextWindow?: number;
    efforts: string[];
  }[] = [];
  const seen = new Set<string>();
  for (const entry of payload.data ?? []) {
    if (typeof entry.id !== "string" || !entry.id || seen.has(entry.id))
      continue;
    seen.add(entry.id);
    const window = contextWindow(entry.context_length);
    catalog.push({
      id: entry.id,
      ...(window ? { contextWindow: window } : {}),
      efforts: efforts(entry.efforts),
    });
  }
  const model = catalog[0]?.id;
  if (!model) throw new Error("Grok requires an account model.");
  const marker = join(home, defaultEffortFile);
  const stored = (await readFile(marker, "utf8").catch(() => "")).trim();
  const writeConfig = async (preferred: string | null): Promise<void> => {
    const config = configText(catalog, baseUrl, model, preferred);
    const target = join(home, "config.toml");
    const pending = `${target}.${randomUUID()}.pending`;
    await writeFile(pending, config, { mode: 0o600 });
    await rename(pending, target);
  };
  await writeConfig(stored || null);
  return {
    home,
    environment: grokEnvironment(home, environment),
    model,
    models: catalog.map(({ id }) => id),
    async readDefaultEffort() {
      return (await readFile(marker, "utf8").catch(() => "")).trim() || "auto";
    },
    async setDefaultEffort(value: string) {
      if (!reasoningEffortValues.includes(value))
        throw new Error("Unsupported Grok reasoning effort.");
      const pending = `${marker}.${randomUUID()}.pending`;
      await writeFile(pending, `${value}\n`, { mode: 0o600 });
      await rename(pending, marker);
      await writeConfig(value);
    },
  };
}

/** Remove a persisted Grok session when the ACP delete extension is absent. */
export async function deleteGrokSession(
  home: string,
  sessionId: string,
): Promise<boolean> {
  if (!/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return false;
  const sessions = join(home, "sessions");
  const entries = await readdir(sessions, { withFileTypes: true }).catch(
    () => null,
  );
  if (!entries) return false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const target = join(sessions, entry.name, sessionId);
    try {
      if (!(await lstat(target)).isDirectory()) continue;
    } catch {
      continue;
    }
    await rm(target, { recursive: true, force: true });
    return true;
  }
  return false;
}
