import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { z } from "zod";
import type { components, paths } from "../src/shared/generated/api-types.ts";
import type * as Gen from "../src/shared/generated/contracts.ts";
import type { HarnessDescriptor } from "../src/shared/harness.ts";
import {
  type adminAccounts,
  type auditEntries,
  createWorkspaceInput,
  type DiagnosticReport,
  diagnosticReport,
  type inviteResult,
  type ModelCatalog,
  type PortalState,
  type ProviderCatalog,
  type PublicAccount,
  type PublicVpn,
  type PublicWorkspace,
  type PublicWorkspaceSession,
  portalState,
  type UsageReport,
  type vpnsResponse,
  type WebVersion,
  type WorkspaceProvisioning,
  webBuildMatchesServer,
} from "../src/shared/portal.ts";
import type {
  GlobalMcps,
  GlobalSkills,
  GlobalTools,
} from "../src/shared/session.ts";

/**
 * Drift guard: the generated C# DTO shapes (src/shared/generated/contracts.ts)
 * and the hand-written zod schemas must agree on field sets. The zod side
 * intentionally narrows some types (enums, optional token limits) and carries
 * rolling-deploy defaults, so equality is asserted on keys — adding,
 * removing, or renaming a DTO field breaks typecheck here until the zod
 * schema is updated to match. Regenerate with:
 *   dotnet run --project backend/tools/WebHarness.ContractGen
 */
type Exact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type SameKeys<A, B> = Exact<keyof A, keyof B>;

// The `Record<string, true>` annotation is load-bearing: each entry is
// `true as SameKeys<A, B>`, and when a shape drifts SameKeys becomes
// `false`, which is not assignable to `true` — so `pnpm typecheck` (CI)
// fails on drift. Without the annotation the casts compile vacuously and
// the runtime `every(Boolean)` check below can never fail.
export const contractShapeAssertions: Record<string, true> = {
  portalState: true as SameKeys<PortalState, Gen.PortalStateDto>,
  publicAccount: true as SameKeys<PublicAccount, Gen.PublicAccountDto>,
  publicWorkspace: true as SameKeys<PublicWorkspace, Gen.PublicWorkspaceDto>,
  workspaceSession: true as SameKeys<
    PublicWorkspaceSession,
    Gen.WorkspaceSessionDto
  >,
  provisioning: true as SameKeys<WorkspaceProvisioning, Gen.ProvisioningDto>,
  harness: true as SameKeys<HarnessDescriptor, Gen.HarnessDto>,
  model: true as SameKeys<ModelCatalog[number], Gen.ModelDto>,
  provider: true as SameKeys<ProviderCatalog[number], Gen.ProviderDto>,
  vpn: true as SameKeys<PublicVpn, Gen.PublicVpnDto>,
  vpnWorkspace: true as SameKeys<
    PublicVpn["workspaces"][number],
    Gen.PublicVpnWorkspaceDto
  >,
  diagnostics: true as SameKeys<DiagnosticReport, Gen.DiagnosticReportDto>,
  diagnosticWorkspace: true as SameKeys<
    DiagnosticReport["workspaces"][number],
    Gen.DiagnosticWorkspaceDto
  >,
  inviteResult: true as SameKeys<
    z.infer<typeof inviteResult>,
    Gen.InviteResultDto
  >,
  adminAccount: true as SameKeys<
    z.infer<typeof adminAccounts>[number],
    Gen.AdminAccountDto
  >,
  auditEntry: true as SameKeys<
    z.infer<typeof auditEntries>[number],
    Gen.AuditEntryDto
  >,
  globalSkills: true as SameKeys<GlobalSkills, Gen.GlobalSkillsDto>,
  globalSkill: true as SameKeys<
    GlobalSkills["items"][number],
    Gen.GlobalSkillDto
  >,
  globalMcps: true as SameKeys<GlobalMcps, Gen.GlobalMcpsDto>,
  globalMcp: true as SameKeys<GlobalMcps["items"][number], Gen.GlobalMcpDto>,
  globalTools: true as SameKeys<GlobalTools, Gen.GlobalToolsDto>,
  globalTool: true as SameKeys<GlobalTools["items"][number], Gen.GlobalToolDto>,
  usageReport: true as SameKeys<UsageReport, Gen.UsageReport>,
  usageEntry: true as SameKeys<UsageReport["entries"][number], Gen.UsageEntry>,
  usageThreshold: true as SameKeys<
    UsageReport["thresholds"][number],
    Gen.UsageThreshold
  >,
  webVersionExact: true as Exact<WebVersion, Gen.WebVersionDto>,
  autoStopExact: true as Exact<
    PublicWorkspace["autoStop"],
    Gen.PublicWorkspaceDto["autoStop"]
  >,
  serverVersionExact: true as Exact<
    PortalState["serverVersion"],
    Gen.PortalStateDto["serverVersion"]
  >,
  // Operation-level agreement: the OpenAPI responses (generated from the
  // Produces metadata) must describe the same shapes the zod schemas parse.
  portalOperation: true as SameKeys<
    PortalState,
    paths["/api/portal"]["get"]["responses"]["200"]["content"]["application/json"]
  >,
  diagnosticsOperation: true as SameKeys<
    DiagnosticReport,
    paths["/api/diagnostics"]["get"]["responses"]["200"]["content"]["application/json"]
  >,
  vpnsOperation: true as SameKeys<
    z.infer<typeof vpnsResponse>,
    paths["/api/vpns"]["get"]["responses"]["200"]["content"]["application/json"]
  >,
  usageOperation: true as SameKeys<
    UsageReport,
    paths["/api/account/usage"]["post"]["responses"]["200"]["content"]["application/json"]
  >,
  portalOperationSchema: true as Exact<
    paths["/api/portal"]["get"]["responses"]["200"]["content"]["application/json"],
    components["schemas"]["PortalStateDto"]
  >,
};

test("generated C# DTO shapes match the zod schemas field-for-field", () => {
  assert.ok(Object.values(contractShapeAssertions).every(Boolean));
});

test("older portal workspace rows default auto-stop during rolling deployment", () => {
  const workspace = randomUUID();
  const parsed = portalState.parse({
    mode: "accounts",
    account: null,
    workspaces: [
      {
        id: workspace,
        name: "Legacy workspace",
        ownerUsername: "owner",
        harness: "omp",
        sessions: [{ id: workspace, name: "Session 1", archivedAt: null }],
      },
    ],
    harnesses: [
      {
        id: "omp",
        name: "Oh My Pi",
        agentName: "omp",
        capabilities: ["attachments", "notifications", "files"],
        protocol: "ACP",
      },
    ],
    models: [],
    providers: [],
  });
  assert.equal(parsed.mode, "accounts");
  assert.equal(parsed.workspaces[0]?.autoStop, true);
  assert.equal(parsed.workspaces[0]?.isolation, "sandbox");
});

test("workspace creation defaults to a sandbox and accepts explicit containers", () => {
  assert.equal(
    createWorkspaceInput.parse({ name: "Default", harness: "omp" }).isolation,
    "sandbox",
  );
  assert.equal(
    createWorkspaceInput.parse({
      name: "Container",
      harness: "omp",
      isolation: "container",
    }).isolation,
    "container",
  );
  assert.equal(
    createWorkspaceInput.safeParse({
      name: "Invalid",
      harness: "omp",
      isolation: "vm",
    }).success,
    false,
  );
});

test("portal versions default for older API payloads", () => {
  const parsed = portalState.parse({
    mode: "accounts",
    account: null,
    workspaces: [],
    harnesses: [
      {
        id: "omp",
        name: "Oh My Pi",
        agentName: "omp",
        capabilities: ["attachments", "notifications", "files"],
        protocol: "ACP",
      },
    ],
    models: [],
    providers: [],
  });
  assert.equal(parsed.serverVersion, "unknown");
  assert.equal(parsed.webVersion, null);
});

test("diagnostic metrics default to null for older API payloads", () => {
  const base = {
    generatedAt: "2026-12-17T00:00:00.000Z",
    api: "ok",
    database: "ok",
    runtime: "ok",
    modelGateway: "ok",
    nodeVersion: "v24.0.0",
    workspaces: [],
  };
  assert.equal(diagnosticReport.parse(base).metrics, null);
  const withMetrics = diagnosticReport.parse({
    ...base,
    metrics: {
      api: {
        httpRequests: 3,
        provisioningCompleted: 1,
        provisioningAverageMs: 42,
        workspacesCreated: 1,
        workspacesDeleted: 0,
        sseConnected: 2,
        sseDisconnected: 1,
      },
      runtime: null,
      gateway: null,
    },
  });
  assert.equal(withMetrics.metrics?.api.httpRequests, 3);
  assert.equal(withMetrics.metrics?.runtime, null);
});

test("web build matching only fails when both git SHAs are known and differ", () => {
  const web = { version: "0.1.0", gitSha: "abc1234", builtAt: null };
  assert.equal(webBuildMatchesServer("0.1.0+abc1234", web), true);
  assert.equal(webBuildMatchesServer("0.1.0+abc1234deadbeef", web), true);
  assert.equal(webBuildMatchesServer("0.1.0+def5678", web), false);
  // Unknown identities never warn (dev builds, tarball installs).
  assert.equal(webBuildMatchesServer("0.1.0", web), true);
  assert.equal(webBuildMatchesServer("unknown", web), true);
  assert.equal(webBuildMatchesServer("0.1.0+def5678", null), true);
  assert.equal(
    webBuildMatchesServer("0.1.0+def5678", { ...web, gitSha: "unknown" }),
    true,
  );
  assert.equal(
    webBuildMatchesServer("0.1.0+def5678", { ...web, gitSha: null }),
    true,
  );
});

test("username portal accepts pre-update email identity fields", () => {
  const workspace = randomUUID();
  const account = randomUUID();
  const parsed = portalState.parse({
    mode: "accounts",
    account: {
      id: account,
      email: "Owner.Name@example.test",
      role: "owner",
      budgetUsd: null,
      spendUsd: 0,
      credentialsActive: false,
    },
    workspaces: [
      {
        id: workspace,
        name: "Legacy workspace",
        ownerEmail: "Owner.Name@example.test",
        harness: "omp",
        autoStop: true,
        sessions: [{ id: workspace, name: "Session 1", archivedAt: null }],
      },
    ],
    harnesses: [
      {
        id: "omp",
        name: "Oh My Pi",
        agentName: "omp",
        capabilities: ["attachments", "notifications", "files"],
        protocol: "ACP",
      },
    ],
    models: [],
    providers: [],
  });
  assert.equal(parsed.mode, "accounts");
  assert.equal(parsed.account?.username, "owner.name");
  assert.equal(parsed.workspaces[0]?.ownerUsername, "owner.name");
});
