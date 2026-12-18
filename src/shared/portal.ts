import { z } from "zod";
import { harnessDescriptor, harnessId, modelApiFormat } from "./harness.ts";
import { subagentItem, taskItem, workspacePathInput } from "./session.ts";

export const accountId = z.uuid();
export const workspaceId = z.uuid();
export const vpnId = z.uuid();
export const workspaceSessionId = z.uuid();
export type { HarnessId } from "./harness.ts";
export const modelId = z.string().trim().min(1).max(200);
export const budgetUsd = z.number().finite().min(0).max(1_000_000).nullable();
export const usageScope = z.object({
  spendUsd: z.number().finite().min(0),
  budgetUsd,
});
export const workspaceUsage = z.object({
  account: usageScope,
  workspace: z.object({ spendUsd: z.number().finite().min(0) }),
});
export type WorkspaceUsage = z.infer<typeof workspaceUsage>;

export const usageReportInput = z
  .object({
    workspaceId: workspaceId.optional(),
    model: modelId.optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    limit: z.number().int().min(1).max(1_000).default(200),
  })
  .strict();
export const usageReport = z.object({
  budgetUsd,
  spendUsd: z.number().nonnegative(),
  thresholds: z.array(
    z.object({ percent: z.enum(["50", "80", "95"]), reached: z.boolean() }),
  ),
  entries: z.array(
    z.object({
      id: z.string(),
      at: z.string(),
      workspaceId,
      model: modelId,
      inputTokens: z.number().int().nonnegative().nullable(),
      outputTokens: z.number().int().nonnegative().nullable(),
      costUsd: z.number().nonnegative(),
    }),
  ),
});
export const usageDeleteInput = z
  .object({ before: z.string().datetime() })
  .strict();
export type UsageReport = z.infer<typeof usageReport>;

const healthStatus = z.enum([
  "ok",
  "degraded",
  "unavailable",
  "stopped",
  "running",
]);
export const webVersion = z.object({
  version: z.string().nullable(),
  gitSha: z.string().nullable(),
  builtAt: z.string().nullable(),
});
export type WebVersion = z.infer<typeof webVersion>;

/**
 * Whether the served browser bundle and the API come from the same build.
 * Unknown identities (no git SHA on either side) never warn: a mismatch is
 * only reported when both SHAs are known and disagree.
 */
export function webBuildMatchesServer(
  serverVersion: string,
  web: WebVersion | null,
): boolean {
  const serverSha = serverVersion.split("+")[1];
  if (
    !web?.gitSha ||
    web.gitSha === "unknown" ||
    !serverSha ||
    serverSha === "unknown"
  )
    return true;
  return serverSha.startsWith(web.gitSha) || web.gitSha.startsWith(serverSha);
}

export const diagnosticReport = z.object({
  generatedAt: z.string(),
  api: healthStatus,
  database: healthStatus,
  runtime: healthStatus,
  modelGateway: healthStatus,
  nodeVersion: z.string(),
  apiVersion: z.string().default("unknown"),
  runtimeVersion: z.string().nullable().default(null),
  webVersion: webVersion.nullable().default(null),
  metrics: z
    .object({
      api: z.object({
        httpRequests: z.number(),
        provisioningCompleted: z.number(),
        provisioningAverageMs: z.number(),
        workspacesCreated: z.number(),
        workspacesDeleted: z.number(),
        sseConnected: z.number(),
        sseDisconnected: z.number(),
      }),
      runtime: z
        .object({
          starts: z.number(),
          stops: z.number(),
          deletes: z.number(),
          idleStops: z.number(),
          migrations: z.number(),
        })
        .nullable(),
      gateway: z
        .object({
          requests: z.number(),
          upstreamErrors: z.number(),
          settlements: z.number(),
          reservationsReset: z.number(),
          averageLatencyMs: z.number(),
          settlementFailures: z.number(),
        })
        .nullable(),
    })
    .nullable()
    .default(null),
  workspaces: z.array(
    z.object({
      id: workspaceId,
      name: z.string().trim().min(1).max(80),
      harness: harnessId,
      container: healthStatus,
      runner: healthStatus,
      image: z.string().nullable(),
      bundleVersion: z.string().nullable(),
      harnessVersion: z.string().nullable(),
      mcp: healthStatus.nullable(),
    }),
  ),
});
export type DiagnosticReport = z.infer<typeof diagnosticReport>;
export const activityReport = z.object({
  generatedAt: z.string().datetime(),
  workspaces: z.array(
    z.object({
      id: workspaceId,
      name: z.string().trim().min(1).max(80),
      harness: harnessId,
      status: z.enum(["stopped", "running"]),
      sessions: z.array(
        z.object({
          id: workspaceSessionId,
          name: z.string().trim().min(1).max(80),
          status: z.enum([
            "stopped",
            "ready",
            "running",
            "awaiting_permission",
            "interrupted",
          ]),
          tasks: z.array(taskItem).max(100),
          subagents: z.array(subagentItem).max(100),
        }),
      ),
    }),
  ),
});
export type ActivityReport = z.infer<typeof activityReport>;
export const usernameInput = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);
const legacyUsername = (value: unknown): string | undefined => {
  if (typeof value !== "string") return;
  const stem = value
    .split("@", 1)[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9._-]+$/g, "")
    .slice(0, 64);
  return stem && usernameInput.safeParse(stem).success ? stem : undefined;
};
export const passwordInput = z.string().max(256);
export const newPasswordInput = passwordInput.min(8);
export const loginInput = z
  .object({ username: usernameInput, password: passwordInput })
  .strict();
export const inviteInput = z.object({ username: usernameInput }).strict();
export const inviteResult = z.object({
  code: z.string(),
  expiresAt: z.string(),
});
export const redeemInput = z
  .object({ code: z.string().regex(/^[\w-]{43}$/), password: newPasswordInput })
  .strict();
const publicAccountFields = {
  id: accountId,
  username: usernameInput,
  role: z.enum(["admin", "owner"]),
  budgetUsd,
  spendUsd: z.number().finite().min(0),
  credentialsActive: z.boolean(),
};
const normalizeLegacyAccount = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || "username" in value) return value;
  const username = legacyUsername(Reflect.get(value, "email"));
  return username ? { ...value, username } : value;
};
export const publicAccount = z.preprocess(
  normalizeLegacyAccount,
  z.object(publicAccountFields),
);
export const adminAccounts = z.array(
  z.preprocess(
    normalizeLegacyAccount,
    z.object({
      ...publicAccountFields,
      disabled: z.boolean(),
      workspaceLimit: z
        .number()
        .int()
        .min(0)
        .max(1000)
        .nullable()
        .default(null),
      workspaceCount: z.number().int().min(0).default(0),
    }),
  ),
);
export const reasoningEffort = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/);
export const modelTokenLimit = z.number().int().positive().max(100_000_000);
export const modelCatalog = z.array(
  z.object({
    id: modelId,
    name: z.string().min(1).max(200),
    providerId: z.string().min(1).max(100),
    upstream: z.string().min(1).max(200),
    reasoning: z.boolean(),
    efforts: z.array(reasoningEffort),
    imageInput: z.boolean(),
    contextWindow: modelTokenLimit.optional(),
    maxOutputTokens: modelTokenLimit.optional(),
    inputUsdPerMillion: z.number().finite().min(0),
    outputUsdPerMillion: z.number().finite().min(0),
    apiFormat: modelApiFormat,
    custom: z.boolean(),
  }),
);
export const providerCatalog = z.array(
  z.object({
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(200),
    auth: z.enum(["api_key", "oauth", "none"]),
    connected: z.boolean(),
    baseUrl: z.url(),
    apiFormat: modelApiFormat,
    custom: z.boolean(),
  }),
);
export const accountBudgetInput = z.object({ budgetUsd }).strict();
export const accountWorkspaceLimitInput = z
  .object({ workspaceLimit: z.number().int().min(0).max(1000).nullable() })
  .strict();
export const providerConnectInput = z
  .object({
    providerId: z.string().min(1).max(100),
    apiKey: z.string().min(1).max(4096),
  })
  .strict();
export const customModelInput = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._:-]+$/),
    name: z.string().trim().min(1).max(200),
    upstream: z.string().trim().min(1).max(200),
    reasoning: z.boolean(),
    efforts: z.array(reasoningEffort).max(16),
    imageInput: z.boolean().default(false),
    contextWindow: modelTokenLimit.optional(),
    maxOutputTokens: modelTokenLimit.optional(),
    inputUsdPerMillion: z.number().finite().min(0),
    outputUsdPerMillion: z.number().finite().min(0),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.efforts).size !== value.efforts.length)
      context.addIssue({
        code: "custom",
        path: ["efforts"],
        message: "Duplicate effort level",
      });
  });
const customProviderFields = {
  id: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{0,99}$/),
  name: z.string().trim().min(1).max(200),
  baseUrl: z
    .url()
    .refine((value) => ["http:", "https:"].includes(new URL(value).protocol)),
  apiFormat: modelApiFormat,
  auth: z.enum(["api_key", "none"]),
  apiKey: z.string().max(4096).optional(),
  models: z.array(customModelInput).max(100),
};
export const customProviderInput = z
  .object(customProviderFields)
  .strict()
  .superRefine((value, context) => {
    const ids = value.models.map(({ id }) => id);
    if (new Set(ids).size !== ids.length)
      context.addIssue({
        code: "custom",
        path: ["models"],
        message: "Duplicate model ID",
      });
  });
export const customProviderTestInput = z
  .object({
    baseUrl: customProviderFields.baseUrl,
    apiFormat: customProviderFields.apiFormat,
    auth: customProviderFields.auth,
    apiKey: customProviderFields.apiKey,
  })
  .strict();
export const workspaceName = z.string().trim().min(1).max(80);
export const sessionName = z.string().trim().min(1).max(80);
export const publicWorkspaceSession = z.object({
  id: workspaceSessionId,
  name: sessionName,
  archivedAt: z.string().nullable(),
  folder: workspacePathInput.default(""),
});
export const workspaceProvisioningPhase = z.enum([
  "database",
  "runtime",
  "settings",
  "skills",
  "mcps",
  "tools",
  "migrate",
  "ready",
]);
export const workspaceProvisioningState = z.enum([
  "provisioning",
  "ready",
  "failed",
]);
export type WorkspaceProvisioningPhase = z.infer<
  typeof workspaceProvisioningPhase
>;
export const workspaceProvisioning = z
  .object({
    state: workspaceProvisioningState,
    phase: workspaceProvisioningPhase,
    progress: z.number().int().min(0).max(100),
    message: z.string().min(1).max(200),
    error: z.string().min(1).max(500).nullable(),
  })
  .strict();
export type WorkspaceProvisioning = z.infer<typeof workspaceProvisioning>;

const provisioningSteps: Record<
  WorkspaceProvisioningPhase,
  { progress: number; message: string }
> = {
  database: { progress: 5, message: "Creating workspace record" },
  runtime: { progress: 20, message: "Preparing the workspace runtime" },
  settings: { progress: 35, message: "Applying agent settings" },
  skills: { progress: 55, message: "Installing Skills" },
  mcps: { progress: 75, message: "Configuring MCP servers" },
  tools: { progress: 90, message: "Activating Tools" },
  migrate: { progress: 50, message: "Migrating the workspace environment" },
  ready: { progress: 100, message: "Workspace ready" },
};

export function workspaceProvisioningValue(
  state: WorkspaceProvisioning["state"],
  phase: WorkspaceProvisioningPhase,
  error: string | null = null,
): WorkspaceProvisioning {
  const step = provisioningSteps[phase];
  return workspaceProvisioning.parse({
    state,
    phase,
    progress: step.progress,
    message: state === "failed" ? "Workspace creation failed" : step.message,
    error: error && error.length > 0 ? error.slice(0, 500) : null,
  });
}
export const workspaceIsolation = z.enum(["sandbox", "container"]);
export type WorkspaceIsolation = z.infer<typeof workspaceIsolation>;
export const workspacePortMapping = z
  .string()
  .regex(
    /^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(\/(?:tcp|udp))?$/,
    "Use host:container or host:container/tcp.",
  )
  .refine(
    (value) =>
      value
        .split(/[:/]/)
        .every(
          (part) => part === "tcp" || part === "udp" || Number(part) <= 65_535,
        ),
    "Ports must be 1-65535.",
  );
export const publicWorkspace = z.preprocess(
  (value) => {
    if (!value || typeof value !== "object" || "ownerUsername" in value)
      return value;
    const ownerUsername = legacyUsername(Reflect.get(value, "ownerEmail"));
    return ownerUsername ? { ...value, ownerUsername } : value;
  },
  z.object({
    id: workspaceId,
    name: workspaceName,
    ownerUsername: usernameInput,
    harness: harnessId,
    isolation: workspaceIsolation.default("sandbox"),
    autoStop: z.boolean().default(true),
    ports: z.array(workspacePortMapping).default([]),
    vpnEnabled: z.boolean().default(false),
    vpnId: vpnId.nullable().default(null),
    vpnName: z.string().default(""),
    provisioning: workspaceProvisioning.default(
      workspaceProvisioningValue("ready", "ready"),
    ),
    sessions: z.array(publicWorkspaceSession).min(1),
  }),
);
export const runtimeWorkspace = z.object({
  status: z.enum(["stopped", "running"]),
});
export const createWorkspaceInput = z
  .object({
    name: workspaceName,
    harness: harnessId,
    isolation: workspaceIsolation.default("sandbox"),
  })
  .strict();
export const workspaceAutoStopInput = z
  .object({ enabled: z.boolean() })
  .strict();
export const workspacePortsInput = z
  .object({ ports: z.array(workspacePortMapping).max(8) })
  .strict();
export const workspaceVpnInput = z
  .object({ vpnId: vpnId.nullable(), enabled: z.boolean() })
  .strict();
export const createVpnInput = z
  .object({
    name: workspaceName,
    config: z.string().min(1).max(64_000),
    auth: z.string().max(8_000).default(""),
  })
  .strict();
export function joinVpnAuth(user: string, password: string): string {
  if (user === "" && password === "") return "";
  return `${user}\n${password}`;
}
export const vpnWorkspaceInput = z.object({ workspaceId }).strict();
export const publicVpnWorkspace = z
  .object({ id: workspaceId, name: workspaceName, enabled: z.boolean() })
  .strict();
export const publicVpn = z
  .object({
    id: vpnId,
    name: workspaceName,
    gateway: z.string().default(""),
    username: z.string().default(""),
    config: z.string().default(""),
    auth: z.string().default(""),
    workspaces: z.array(publicVpnWorkspace).default([]),
  })
  .strict();
export const vpnsResponse = z.object({ vpns: z.array(publicVpn) }).strict();
export const migrationPlan = z.object({
  currentIsolation: workspaceIsolation,
  environmentLabel: z.string(),
  environmentName: z.string(),
  homeBytes: z.number().int(),
  targetIsolation: workspaceIsolation,
  steps: z.array(z.string()),
});
export type MigrationPlan = z.infer<typeof migrationPlan>;
export const createWorkspaceSessionInput = z
  .object({
    name: sessionName.optional(),
    draft: z.string().max(48_000).optional(),
    sourceSessionId: workspaceSessionId.optional(),
    sourceMessageId: z.string().max(256).optional(),
    folder: workspacePathInput.optional(),
  })
  .strict()
  .refine(
    ({ sourceSessionId, sourceMessageId }) =>
      (sourceSessionId === undefined) === (sourceMessageId === undefined),
    { message: "Fork source fields must be supplied together." },
  );
export const portalState = z.object({
  mode: z.literal("accounts"),
  account: publicAccount.nullable(),
  workspaces: z.array(publicWorkspace),
  harnesses: z.array(harnessDescriptor).min(1),
  models: modelCatalog,
  providers: providerCatalog,
  serverVersion: z.string().default("unknown"),
  webVersion: webVersion.nullable().default(null),
});
export const auditEntries = z.array(
  z.object({
    id: z.number(),
    at: z.string(),
    actorUsername: z.string(),
    action: z.string(),
    target: z.string(),
    outcome: z.enum(["success", "denied", "failed"]),
  }),
);

export type PortalState = z.infer<typeof portalState>;
export type PublicAccount = z.infer<typeof publicAccount>;
export type PublicWorkspace = z.infer<typeof publicWorkspace>;
export type PublicWorkspaceSession = z.infer<typeof publicWorkspaceSession>;
export type PublicVpn = z.infer<typeof publicVpn>;
export type CreateVpnInput = z.infer<typeof createVpnInput>;
export type ModelCatalog = z.infer<typeof modelCatalog>;
export type ProviderCatalog = z.infer<typeof providerCatalog>;
export type CustomProviderInput = z.infer<typeof customProviderInput>;
export type CustomModelInput = z.infer<typeof customModelInput>;
