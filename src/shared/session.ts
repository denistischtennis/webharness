import { z } from "zod";
import { harnessId } from "./harness.ts";
import { toolPackageId, toolPackageMetadata } from "./tool.ts";

/** A browser-attached file: sanitized name, MIME type, and base64 payload. */
export const promptFileInput = z
  .object({
    id: z.uuid().optional(),
    name: z.string().min(1).max(200),
    mime: z.string().max(200),
    data: z.string().min(1).max(2_800_000),
  })
  .strict();
/** Plain-text attachments even when browsers report no or generic MIME types. */
export function isTextFile(file: { name: string; mime: string }): boolean {
  return (
    file.mime.startsWith("text/") ||
    /\.(?:md|markdown|mdx|txt|text|log|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|cnf|env|ovpn|sh|bash|zsh|fish|ps1|py|js|mjs|cjs|jsx|ts|tsx|vue|svelte|rb|php|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|dart|lua|r|pl|vim|sql|xml|html|htm|css|scss|sass|less|svg|tex|patch|diff|mk|cmake|gradle|bazel|gitignore|gitattributes|editorconfig|npmrc|service|timer|socket|mount|resolv|hosts|fstab|crontab)$/i.test(
      file.name,
    ) ||
    /^(?:Dockerfile|Makefile|Rakefile|Gemfile|Justfile|Containerfile)$/i.test(
      file.name.slice(file.name.lastIndexOf("/") + 1),
    )
  );
}
/** The stored form of an attachment: metadata only, never the payload. */
export const promptFileMeta = z
  .object({
    id: z.uuid().optional(),
    name: z.string(),
    mime: z.string(),
  })
  .strict();
export const promptInput = z
  .object({
    id: z.uuid(),
    text: z.string().trim().max(32_768),
    files: z.array(promptFileInput).max(4).default([]),
  })
  .strict()
  .refine((value) => value.text.length > 0 || value.files.length > 0, {
    message: "Enter a message or attach at least one file.",
  });
/** Injects a user prompt into an active native turn. */
export const steerInput = promptInput.extend({
  queue: z.enum(["steering", "followUp"]),
});
export const permissionInput = z
  .object({ id: z.uuid(), optionId: z.string().min(1).max(256) })
  .strict();
export const cancelInput = z.object({ id: z.uuid() }).strict();
export const workspaceFileSearchInput = z
  .object({ query: z.string().trim().min(1).max(200) })
  .strict();
export type SteerInput = z.infer<typeof steerInput>;
export const sessionConfigInput = z
  .object({
    id: z.string().min(1).max(256),
    value: z.union([z.string().max(512), z.boolean()]),
  })
  .strict();
const sessionConfigOption = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select"),
    id: z.string(),
    name: z.string(),
    category: z.string().nullable(),
    currentValue: z.string(),
    options: z.array(z.object({ value: z.string(), name: z.string() })),
  }),
  z.object({
    type: z.literal("boolean"),
    id: z.string(),
    name: z.string(),
    category: z.string().nullable(),
    currentValue: z.boolean(),
  }),
]);
const sessionCommand = z.object({
  name: z.string().min(1).max(256),
  description: z.string().max(2048),
  inputHint: z.string().max(512).nullable(),
  category: z.string().min(1).max(80),
});

const fileLocation = z.object({
  path: z.string().min(1).max(1024),
  line: z.number().int().positive().optional(),
});
export type WorkspaceFileLocation = z.infer<typeof fileLocation>;

export const sessionEntry = z.discriminatedUnion("kind", [
  z.object({
    id: z.string(),
    kind: z.literal("user"),
    text: z.string(),
    files: z.array(promptFileMeta).optional(),
    clientId: z.uuid().optional(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("assistant"),
    text: z.string(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("thinking"),
    text: z.string(),
    timestamp: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("tool"),
    title: z.string(),
    name: z.string(),
    status: z.enum(["pending", "in_progress", "completed", "failed"]),
    input: z.string(),
    text: z.string(),
    locations: z.array(z.string()),
    fileLocations: z.array(fileLocation.nullable()).max(32).optional(),
    timestamp: z.string().optional(),
  }),
]);

export const taskItem = z.object({
  id: z.string().max(256),
  content: z.string().max(2_000),
  status: z.enum(["pending", "in_progress", "completed"]),
  priority: z.enum(["low", "medium", "high"]).nullable().default(null),
  phase: z.string().max(200).nullable().default(null),
  agentId: z.string().max(256).nullable().default(null),
  dependsOn: z.array(z.string().max(256)).max(100).default([]),
  blockedBy: z.string().max(2_000).nullable().default(null),
});
export type TaskItem = z.infer<typeof taskItem>;

export const subagentItem = z.object({
  id: z.string().max(256),
  agent: z.string().max(200),
  task: z.string().max(2_000),
  status: z.enum(["pending", "running", "completed", "failed", "aborted"]),
  parentId: z.string().max(256).nullable().default(null),
  currentTool: z.string().max(200).nullable(),
  currentStep: z.string().max(500).nullable().default(null),
  completionPercent: z.number().min(0).max(100).nullable().default(null),
  recentTools: z.array(z.string().max(200)).max(20).default([]),
  output: z.string().max(48_000).nullable().default(null),
  error: z.string().max(2_000).nullable().default(null),
  model: z.string().max(300).nullable().default(null),
  tokens: z.number().int().nonnegative().nullable().default(null),
  contextTokens: z.number().int().nonnegative().nullable().default(null),
  contextWindow: z.number().int().positive().nullable().default(null),
  cost: z.number().nonnegative().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  controls: z
    .object({
      cancel: z.boolean(),
      steer: z.boolean(),
      retry: z.boolean(),
      priority: z.boolean(),
    })
    .default({ cancel: false, steer: false, retry: false, priority: false }),
});
export type SubagentItem = z.infer<typeof subagentItem>;

export const subagentActionInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cancel"), id: z.string().min(1).max(256) }),
  z.object({
    action: z.literal("steer"),
    id: z.string().min(1).max(256),
    message: z.string().trim().min(1).max(8_000),
  }),
  z.object({ action: z.literal("retry"), id: z.string().min(1).max(256) }),
  z.object({
    action: z.literal("priority"),
    id: z.string().min(1).max(256),
    priority: z.enum(["low", "medium", "high"]),
  }),
]);
export type SubagentActionInput = z.infer<typeof subagentActionInput>;

export const runnerActivity = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.uuid(),
      status: z.enum([
        "ready",
        "running",
        "awaiting_permission",
        "interrupted",
      ]),
      tasks: z.array(taskItem).max(100),
      subagents: z.array(subagentItem).max(100),
    }),
  ),
});
export type RunnerActivity = z.infer<typeof runnerActivity>;

export const usageTurn = z.object({
  id: z.string().max(256),
  startedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative().nullable(),
  contextTokens: z.number().int().nonnegative().nullable(),
  contextWindow: z.number().int().positive().nullable(),
  cost: z.number().nonnegative().nullable(),
});
export type UsageTurn = z.infer<typeof usageTurn>;

export const managedExtension = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  kind: z.enum(["skill", "mcp"]),
  description: z.string().max(2_000),
  harnesses: z.array(harnessId).min(1),
  source: z.enum(["bundle", "custom"]).default("bundle"),
  enabled: z.boolean(),
});
export const managedExtensions = z.object({
  pinnedVersion: z.string().max(100),
  availableVersion: z.string().max(100),
  updateAvailable: z.boolean(),
  items: z.array(managedExtension).max(200),
});
export const managedExtensionsTest = z.object({
  ok: z.boolean(),
  checked: z.number().int().nonnegative(),
  results: z.array(
    z.object({
      id: z.string(),
      status: z.enum(["connected", "failed"]),
      error: z.string().nullable(),
    }),
  ),
});
export type ManagedExtensionsTest = z.infer<typeof managedExtensionsTest>;
export type ManagedExtensions = z.infer<typeof managedExtensions>;
export const managedExtensionsInput = z
  .object({ enabled: z.array(z.string().min(1).max(200)).max(200) })
  .strict();
export const customSkillInstallInput = z
  .object({ archive: z.base64().max(8 * 1024 * 1024) })
  .strict();
export const customSkillRemoveInput = z
  .object({ id: z.string().regex(/^custom:[a-z0-9][a-z0-9-]{0,63}$/) })
  .strict();
export const globalSkill = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  description: z.string().min(1).max(2_000),
  preloaded: z.boolean(),
});
export const globalSkills = z.object({
  items: z.array(globalSkill).max(200),
  workspaceCount: z.number().int().nonnegative(),
});
export const globalSkillRemoveInput = z
  .object({ name: globalSkill.shape.name })
  .strict();
export type GlobalSkills = z.infer<typeof globalSkills>;
export const globalMcp = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().min(1).max(200),
  description: z.string().max(2_000),
  harnesses: z.array(harnessId).min(1),
  preloaded: z.boolean().default(false),
  enabled: z.boolean(),
});
export const globalMcps = z.object({
  items: z.array(globalMcp).max(100),
  workspaceCount: z.number().int().nonnegative(),
});
export const globalMcpsInput = z
  .object({
    enabled: z.array(globalMcp.shape.id).max(100),
  })
  .strict();
export type GlobalMcps = z.infer<typeof globalMcps>;
export const globalMcpInstallInput = z
  .object({ archive: z.base64().max(8 * 1024 * 1024) })
  .strict();
export const globalMcpRemoveInput = z
  .object({ id: globalMcp.shape.id })
  .strict();
export const globalMcpSyncInput = z
  .object({
    archives: z.array(z.base64().max(8 * 1024 * 1024)).max(100),
  })
  .strict();
export const globalTool = z.object({
  id: toolPackageId,
  name: z.string().min(1).max(200),
  description: z.string().max(2_000),
  version: z.string().min(1).max(64),
  commands: z.array(z.string().min(1).max(64)).min(1).max(50),
  preloaded: z.boolean(),
  enabled: z.boolean(),
});
export const globalTools = z.object({
  items: z.array(globalTool).max(100),
  workspaceCount: z.number().int().nonnegative(),
});
export const globalToolsInput = z
  .object({ enabled: z.array(globalTool.shape.id).max(100) })
  .strict();
export const globalToolRemoveInput = z
  .object({ id: globalTool.shape.id })
  .strict();
export type GlobalTools = z.infer<typeof globalTools>;
export const globalToolSyncEntry = toolPackageMetadata;
export const globalToolSyncInput = z
  .object({ tools: z.array(globalToolSyncEntry).max(100) })
  .strict();
export const managedExtensionChange = z.object({
  id: z.string(),
  kind: z.enum(["added", "removed", "changed"]),
});
export const managedExtensionUpgrade = z.object({
  currentVersion: z.string(),
  availableVersion: z.string(),
  changes: z.array(managedExtensionChange),
  backupAvailable: z.boolean(),
  rollbackVersion: z.string().nullable(),
});

export const runnerDiagnostic = z.object({
  status: z.literal("ok"),
  nodeVersion: z.string(),
  harness: harnessId,
  harnessVersion: z.string().nullable(),
  bundleVersion: z.string().nullable(),
  mcp: z.enum(["ok", "degraded"]).nullable(),
});
export const taskCommand = z.enum(["test", "typecheck", "lint", "build"]);
export const taskRunInput = z.object({ command: taskCommand }).strict();
export const taskRunResult = z.object({
  id: z.string(),
  command: taskCommand,
  startedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  status: z.enum(["passed", "failed"]),
  exitCode: z.number().int().nullable(),
  passed: z.number().int().nonnegative().nullable(),
  failed: z.number().int().nonnegative().nullable(),
  skipped: z.number().int().nonnegative().nullable(),
  output: z.string().max(96_000),
  locations: z.array(fileLocation).max(100),
  previous: z
    .object({ status: z.enum(["passed", "failed"]), durationMs: z.number() })
    .nullable(),
});
export const taskDashboard = z.object({
  commands: z.array(
    z.object({ id: taskCommand, label: z.string(), available: z.boolean() }),
  ),
  latest: z.array(taskRunResult),
});
export type TaskRunResult = z.infer<typeof taskRunResult>;

export const sessionSnapshot = z.object({
  workspace: z.string(),
  status: z.enum(["ready", "running", "awaiting_permission", "interrupted"]),
  turnId: z.uuid().nullable(),
  entries: z.array(sessionEntry),
  permission: z
    .object({
      id: z.uuid(),
      title: z.string(),
      options: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          kind: z.enum([
            "allow_once",
            "allow_always",
            "reject_once",
            "reject_always",
          ]),
        }),
      ),
    })
    .nullable(),
  notice: z.string().nullable(),
  capabilities: z.object({ steer: z.boolean() }),
  configOptions: z.array(sessionConfigOption).default([]),
  commands: z.array(sessionCommand).default([]),
  tasks: z.array(taskItem).max(100).default([]),
  subagents: z.array(subagentItem).max(100).default([]),
  usage: z
    .object({
      used: z.number().int().nonnegative(),
      // Null when only the native transcript reports usage and the model
      // context window has not been announced by the agent yet.
      size: z.number().int().positive().nullable(),
      cost: z.number().nonnegative().nullable(),
    })
    .nullable()
    .default(null),
  turn: z
    .object({
      startedAt: z.string(),
      durationMs: z.number().int().nonnegative(),
      running: z.boolean(),
    })
    .nullable()
    .default(null),
  usageTurns: z.array(usageTurn).max(100).default([]),
});

export type SessionSnapshot = z.infer<typeof sessionSnapshot>;
export type SessionEntry = SessionSnapshot["entries"][number];
export type PromptInput = z.infer<typeof promptInput>;
export type PromptFileInput = z.infer<typeof promptFileInput>;
export type SessionConfigInput = z.infer<typeof sessionConfigInput>;
export type PromptFileMeta = z.infer<typeof promptFileMeta>;
export type PermissionInput = z.infer<typeof permissionInput>;
export type WorkspaceFileSearchInput = z.infer<typeof workspaceFileSearchInput>;

export const workspacePathInput = z
  .string()
  .max(1024)
  .refine(
    (value) => !value.startsWith("/") && !value.split("/").includes(".."),
  );
export const workspaceFileInput = z
  .object({ path: workspacePathInput })
  .strict();
export const workspaceDownloadInput = workspaceFileInput.extend({
  disposition: z.enum(["inline", "attachment"]),
});
export type WorkspaceDownloadInput = z.infer<typeof workspaceDownloadInput>;
export type WorkspaceFileInput = z.infer<typeof workspaceFileInput>;
export const workspaceMkdirInput = z
  .object({ path: workspacePathInput.refine((value) => value.length > 0) })
  .strict();
export const workspaceMkdirResponse = z
  .object({ path: workspacePathInput })
  .strict();
export type WorkspaceMkdirInput = z.infer<typeof workspaceMkdirInput>;
export type WorkspaceMkdirResponse = z.infer<typeof workspaceMkdirResponse>;
/**
 * Explorer uploads have no size cap: files larger than this chunk size are
 * sent as sequential offset/eof requests so no single JSON body exceeds the
 * engine string limit (~3.2 GiB base64). Upload routes set their Fastify
 * bodyLimit to MAX_SAFE_INTEGER (integer > 0 required).
 */
export const workspaceUploadChunkBytes = 8 * 1024 * 1024;
export const workspaceUploadBodyLimit = Number.MAX_SAFE_INTEGER;
export const workspaceUploadInput = z
  .object({
    path: workspacePathInput.refine((value) => value.length > 0),
    content: z.base64(),
    offset: z.number().int().min(0).optional(),
    eof: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.eof === undefined || value.offset !== undefined, {
    message: "eof requires an offset",
  });
export type WorkspaceUploadInput = z.infer<typeof workspaceUploadInput>;
export const workspaceUploadResponse = z
  .object({ path: workspacePathInput })
  .strict();
export type WorkspaceUploadResponse = z.infer<typeof workspaceUploadResponse>;

export const fileTreeResponse = z.object({
  path: workspacePathInput,
  entries: z.array(
    z.object({
      name: z.string(),
      path: workspacePathInput,
      kind: z.enum(["file", "directory"]),
      size: z.number().int().min(0),
    }),
  ),
});
export const fileContentResponse = z.object({
  path: workspacePathInput,
  content: z.string(),
  language: z.string(),
  mime: z.string(),
  previewKind: z.enum(["text", "image", "audio", "pdf", "docx", "binary"]),
  size: z.number().int().min(0),
  truncated: z.boolean(),
});
export const workspaceFileSearchResponse = z
  .object({ paths: z.array(workspacePathInput).max(100) })
  .strict();
export type WorkspaceFileSearchResponse = z.infer<
  typeof workspaceFileSearchResponse
>;
export type FileTreeResponse = z.infer<typeof fileTreeResponse>;
export type FileContentResponse = z.infer<typeof fileContentResponse>;
