import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

function toml(value: string): string {
  return JSON.stringify(value);
}

/** Build the private Codex home for the workspace model-gateway provider. */
export async function prepareCodexHome(
  stateDir: string,
  gatewayUrl: string,
  gatewayKey: string,
): Promise<{
  home: string;
  model: string;
  models: string[];
  efforts: Record<string, string[]>;
}> {
  const home = join(stateDir, "codex-home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const baseUrl = new URL("/model-gateway/v1", gatewayUrl).href.replace(
    /\/$/,
    "",
  );
  const response = await fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${gatewayKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Codex model catalog is unavailable.");
  const payload = (await response.json()) as {
    data?: { id?: unknown; efforts?: unknown }[];
  };
  const models = (payload.data ?? []).flatMap(({ id }) =>
    typeof id === "string" && id ? [id] : [],
  );
  const efforts: Record<string, string[]> = {};
  for (const entry of payload.data ?? []) {
    if (typeof entry.id !== "string" || !entry.id) continue;
    if (!Array.isArray(entry.efforts)) continue;
    const values = [
      ...new Set(
        entry.efforts.flatMap((effort) =>
          typeof effort === "string" && effort.trim() ? [effort.trim()] : [],
        ),
      ),
    ];
    if (values.length) efforts[entry.id] = values;
  }
  const model = models[0];
  if (!model) throw new Error("Codex requires an account model.");
  const config = [
    `model = ${toml(model)}`,
    'model_provider = "workspace_harness"',
    'approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    "",
    "[model_providers.workspace_harness]",
    'name = "Workspace Harness"',
    `base_url = ${toml(baseUrl)}`,
    'env_key = "WH_MODEL_GATEWAY_KEY"',
    'wire_api = "responses"',
    "requires_openai_auth = false",
    "request_max_retries = 0",
    "stream_max_retries = 0",
    "stream_idle_timeout_ms = 30000",
    "",
  ].join("\n");
  const target = join(home, "config.toml");
  const pending = `${target}.${randomUUID()}.pending`;
  await writeFile(pending, config, { mode: 0o600 });
  await rename(pending, target);
  return { home, model, models, efforts };
}
