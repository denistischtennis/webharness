import { z } from "zod";

const harnessDefinitions = {
  omp: {
    name: "Oh My Pi",
    agentName: "omp",
    protocol: "ACP",
    capabilities: [
      "attachments",
      "files",
      "harness-settings",
      "history",
      "notifications",
      "permissions",
      "session-config",
    ],
    modelApiFormat: "openai",
    version: "19.2.1",
  },
  codex: {
    name: "OpenAI Codex",
    agentName: "Codex",
    protocol: "App Server",
    capabilities: [
      "attachments",
      "files",
      "history",
      "notifications",
      "permissions",
      "session-config",
    ],
    modelApiFormat: "openai",
    version: "0.172.0",
  },
  claude: {
    name: "Claude Code",
    agentName: "Claude",
    protocol: "Agent SDK",
    capabilities: [
      "attachments",
      "files",
      "history",
      "notifications",
      "permissions",
      "session-config",
    ],
    modelApiFormat: "anthropic",
    version: "2.1.332",
  },
  grok: {
    name: "Grok Build",
    agentName: "Grok",
    protocol: "ACP",
    capabilities: ["files", "notifications", "permissions", "session-config"],
    modelApiFormat: "openai",
    version: "1.0.106",
  },
} as const;

export const harnessId = z.enum(
  Object.keys(harnessDefinitions) as [
    keyof typeof harnessDefinitions,
    ...(keyof typeof harnessDefinitions)[],
  ],
);
export type HarnessId = z.infer<typeof harnessId>;

export const modelApiFormat = z.enum(["openai", "anthropic"]);
export type ModelApiFormat = z.infer<typeof modelApiFormat>;

export const harnessCapability = z.enum([
  "attachments",
  "files",
  "history",
  "notifications",
  "harness-settings",
  "permissions",
  "session-config",
]);

export const harnessDescriptor = z
  .object({
    id: harnessId,
    name: z.string().min(1).max(80),
    agentName: z.string().min(1).max(80),
    protocol: z.string().min(1).max(32),
    capabilities: z.array(harnessCapability),
  })
  .strict();
export type HarnessDescriptor = z.infer<typeof harnessDescriptor>;

export interface HarnessDefinition extends HarnessDescriptor {
  readonly modelApiFormat: ModelApiFormat;
  readonly version: string;
}

/** Compile-time harness registry shared by browser, API, runtime, and runner. */
export const harnessRegistry = Object.fromEntries(
  Object.entries(harnessDefinitions).map(([id, definition]) => [
    id,
    harnessDescriptor
      .extend({ modelApiFormat, version: z.string().min(1) })
      .parse({ id, ...definition }),
  ]),
) as Record<HarnessId, HarnessDefinition>;

export const harnessCatalog: readonly HarnessDescriptor[] = Object.values(
  harnessRegistry,
).map(({ modelApiFormat: _format, version: _version, ...descriptor }) =>
  harnessDescriptor.parse(descriptor),
);

export function harnessById(id: HarnessId): HarnessDescriptor {
  return harnessCatalog.find((entry) => entry.id === id) as HarnessDescriptor;
}
