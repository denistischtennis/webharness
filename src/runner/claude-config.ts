import { mkdir } from "node:fs/promises";
import { join } from "node:path";

/** Build the private Claude Code environment from the scoped model gateway. */
export async function prepareClaudeEnvironment(
  stateDir: string,
  gatewayUrl: string,
  gatewayKey: string,
): Promise<{
  configDir: string;
  environment: NodeJS.ProcessEnv;
  model: string;
  models: string[];
  efforts: Record<string, string[]>;
}> {
  const baseUrl = new URL("/model-gateway", gatewayUrl).href.replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${gatewayKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error("Claude Code model catalog is unavailable.");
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
  if (!model)
    throw new Error("Claude Code requires an Anthropic Messages model.");
  const configDir = join(stateDir, "claude-home");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  // SDK transcript helpers read CLAUDE_CONFIG_DIR from this runner process.
  // A runner hosts one workspace harness, so every Claude session shares it.
  process.env.CLAUDE_CONFIG_DIR = configDir;
  return {
    configDir,
    model,
    models,
    efforts,
    environment: {
      ...process.env,
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: gatewayKey,
      ANTHROPIC_MODEL: model,
      CLAUDE_CONFIG_DIR: configDir,
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
    },
  };
}
