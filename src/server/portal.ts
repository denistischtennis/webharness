import { request as runtimeRequest, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { gitDiffInput } from "../shared/git.ts";
import { type HarnessId, harnessCatalog } from "../shared/harness.ts";
import {
  accountBudgetInput,
  accountId,
  accountModelInput,
  activityReport,
  createVpnInput,
  createWorkspaceInput,
  createWorkspaceSessionInput,
  customProviderInput,
  customProviderTestInput,
  diagnosticReport,
  inviteInput,
  loginInput,
  type PublicWorkspace,
  providerConnectInput,
  publicWorkspace,
  publicWorkspaceSession,
  redeemInput,
  usageDeleteInput,
  usageReport,
  usageReportInput,
  vpnsResponse,
  vpnWorkspaceInput,
  workspaceAutoStopInput,
  workspaceId,
  workspacePortsInput,
  workspaceProvisioning,
  workspaceSessionId,
  workspaceUsage,
  workspaceVpnInput,
} from "../shared/portal.ts";
import {
  cancelInput,
  customSkillInstallInput,
  globalMcpInstallInput,
  globalMcpRemoveInput,
  globalMcps,
  globalMcpsInput,
  globalSkillRemoveInput,
  globalSkills,
  globalToolRemoveInput,
  globalTools,
  globalToolsInput,
  managedExtensionsInput,
  permissionInput,
  promptInput,
  sessionConfigInput,
  steerInput,
  subagentActionInput,
  taskRunInput,
  workspaceDownloadInput,
  workspaceFileInput,
  workspaceFileSearchInput,
  workspaceMkdirInput,
  workspaceUploadInput,
} from "../shared/session.ts";
import {
  deleteSessionInput,
  nativeHistoryInput,
  renameSessionInput,
  sessionLifecycleInput,
} from "../shared/session-lifecycle.ts";
import {
  accountSettingInput,
  accountSettingsResponse,
  type HarnessSettingsResponse,
  harnessSettingsResponse,
  updateSettingsResponse,
} from "../shared/settings.ts";
import {
  terminalCloseInput,
  terminalId,
  terminalInput,
  terminalOpenInput,
  terminalResizeInput,
} from "../shared/terminal.ts";
import { toolArchiveMaxBytes } from "../shared/tool-package.ts";
import {
  workspaceImageBuildInput,
  workspaceImageBuildResult,
  workspaceImageBuildStatus,
  workspaceImageRollbackInput,
  workspaceImageSettings,
} from "../shared/workspace-image.ts";
import { type Actor, openAccounts, sessionLifetime } from "./accounts.ts";
import { forward } from "./forward.ts";
import { GlobalMcps } from "./global-mcps.ts";
import { GlobalSkills } from "./global-skills.ts";
import { GlobalTools } from "./global-tools.ts";
import type { GatewayConfig } from "./model-config.ts";
import type { ModelAccounts } from "./models.ts";
import { sendPwaManifest } from "./pwa.ts";

const emptyBody = z.object({}).strict();
const runtimeBusyResponse = z.object({ busy: z.boolean() }).strict();
const workspaceParams = z.object({ id: workspaceId });
const vpnParams = z.object({ id: z.uuid() });
const workspaceSessionParams = z.object({
  id: workspaceId,
  sessionId: workspaceSessionId,
});
const workspaceTerminalParams = z.object({ id: workspaceId, terminalId });
const accountParams = z.object({ id: accountId });
const portalQuery = z.object({ schema: z.literal("2").optional() }).strict();
const skillDownloadParams = z.object({
  name: globalSkillRemoveInput.shape.name,
});
const mcpDownloadParams = z.object({ id: globalMcpRemoveInput.shape.id });
const toolDownloadParams = z.object({ id: globalToolRemoveInput.shape.id });
const cookieName = "wh_session";
const defaultWorkspaceDockerfile = (baseImageId: string) =>
  `FROM ${baseImageId}\n\nUSER root\n# Add workspace-specific packages and files here.\n\nUSER node\n`;
const responseError = (reply: FastifyReply, status: number, error: string) =>
  reply.code(status).send({ error });
const invalidWorkspaceAction = (
  reply: FastifyReply,
  action: string,
  error: z.ZodError,
) => {
  const fields = [
    ...new Set(
      error.issues.map(({ path }) =>
        path.length ? path.map(String).join(".") : "body",
      ),
    ),
  ];
  return responseError(
    reply,
    400,
    `Invalid ${action} request${fields.length ? `: ${fields.join(", ")}` : ""}.`,
  );
};
const workspaceReads = ["", "/file-events"] as const;
const workspaceWrites = {
  prompt: promptInput,
  steer: steerInput,
  permission: permissionInput,
  cancel: cancelInput,
  stop: emptyBody,
  reconnect: emptyBody,
  subagent: subagentActionInput,
  history: nativeHistoryInput,
  config: sessionConfigInput,
  tree: workspaceFileInput,
  file: workspaceFileInput,
  download: workspaceDownloadInput,
  "git-status": emptyBody,
  "git-diff": gitDiffInput,
  "search-files": workspaceFileSearchInput,
  mkdir: workspaceMkdirInput,
  upload: workspaceUploadInput,
};
type LiveRequest = { actor: Actor; response: ServerResponse };

function runtimeCall(
  socket: string,
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<{ status: number; payload: unknown }> {
  const result = Promise.withResolvers<{ status: number; payload: unknown }>();
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  const request = runtimeRequest(
    {
      socketPath: socket,
      method,
      path,
      headers:
        encoded === undefined
          ? undefined
          : {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(encoded),
            },
    },
    async (response) => {
      let text = "";
      for await (const chunk of response) text += String(chunk);
      result.resolve({
        status: response.statusCode ?? 502,
        payload: text ? JSON.parse(text) : null,
      });
    },
  );
  request.once("error", result.reject);
  request.end(encoded);
  return result.promise;
}

export async function registerPortal(
  app: FastifyInstance,
  models: ModelAccounts,
  _gateway: GatewayConfig,
) {
  const socket = process.env.WH_RUNTIME_SOCKET;
  if (!socket || !isAbsolute(socket))
    throw new Error(
      "WH_RUNTIME_SOCKET must be an absolute path in accounts mode.",
    );
  const runtimeSocket = socket;
  const skills = new GlobalSkills();
  const mcps = new GlobalMcps();
  const tools = new GlobalTools();
  const accounts = await openAccounts();
  const live = new Set<LiveRequest>();
  let authInFlight = 0;
  let failedAuth = 0;
  let authReset = Date.now() + 60_000;

  await Promise.all(
    accounts.runtimeWorkspaces().map(async (workspace) => {
      await models.registerWorkspace(
        workspace.accountId,
        workspace.id,
        workspace.harness,
      );
      const registration = await runtimeCall(
        runtimeSocket,
        "POST",
        "/api/workspaces/register",
        workspace,
      );
      if (registration.status !== 204)
        throw new Error(
          `Workspace ${workspace.id} could not be registered with the runtime.`,
        );
    }),
  );

  function identify(request: FastifyRequest) {
    const cookies = request.headers.cookie?.split(";");
    const prefix = `${cookieName}=`;
    const matches = cookies
      ?.map((cookie) => cookie.trim())
      .filter((cookie) => cookie.startsWith(prefix));
    return accounts.actor(
      matches?.length === 1 ? matches[0]?.slice(prefix.length) : undefined,
    );
  }

  function authenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    admin = false,
  ) {
    const actor = identify(request);
    if (!actor) {
      responseError(reply, 401, "Sign in required.");
      return;
    }
    if (admin && actor.role !== "admin") {
      responseError(reply, 403, "Administrator access required.");
      return;
    }
    return actor;
  }
  async function registerWorkspace(
    actor: Actor,
    id: string,
    requireReady = true,
  ): Promise<boolean> {
    const visible = accounts
      .workspaces(actor)
      .find(({ id: candidate }) => candidate === id);
    if (!visible || (requireReady && visible.provisioning.state !== "ready"))
      return false;
    const workspace = accounts.runtimeWorkspace(actor, id);
    if (!workspace) return false;
    await models.registerWorkspace(workspace.accountId, id, workspace.harness);
    const result = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      {
        ...workspace,
        autoStop: workspace.autoStop === 1,
      },
    );
    return result.status === 204;
  }

  function workspaceReady(
    actor: Actor,
    id: string,
    reply: FastifyReply,
  ): PublicWorkspace | undefined {
    const workspace = accounts
      .workspaces(actor)
      .find(({ id: candidate }) => candidate === id);
    if (!workspace) {
      responseError(reply, 404, "Workspace not found.");
      return;
    }
    if (workspace.provisioning.state === "provisioning") {
      responseError(
        reply,
        409,
        `Workspace creation is ${workspace.provisioning.progress}% complete: ${workspace.provisioning.message}.`,
      );
      return;
    }
    if (workspace.provisioning.state === "failed") {
      responseError(
        reply,
        409,
        workspace.provisioning.error ?? "Workspace creation failed.",
      );
      return;
    }
    return workspace;
  }

  async function requireRegisteredWorkspace(
    actor: Actor,
    id: string,
    reply: FastifyReply,
  ): Promise<PublicWorkspace | undefined> {
    const workspace = workspaceReady(actor, id, reply);
    if (!workspace) return;
    if (await registerWorkspace(actor, id)) return workspace;
    responseError(reply, 502, "Workspace runtime registration failed.");
  }

  async function provisionWorkspace(
    actor: Actor,
    id: string,
    harness: HarnessId,
    progress: (phase: z.infer<typeof workspaceProvisioning>["phase"]) => void,
  ): Promise<void> {
    progress("runtime");
    await skills.ensure(actor.id);
    if (!(await registerWorkspace(actor, id, false)))
      throw new Error("Workspace runtime could not be initialized.");
    progress("settings");
    if (!(await syncWorkspaceSettings(actor, harness, id)))
      throw new Error("Workspace defaults could not be initialized.");
    progress("skills");
    if (!(await syncGlobalSkills(actor.id, id)))
      throw new Error("Global Skills could not be installed.");
    progress("mcps");
    if (!(await syncGlobalMcps(actor.id, id)))
      throw new Error("Global MCPs could not be installed.");
    progress("tools");
    if (!(await syncGlobalTools(actor.id, id)))
      throw new Error("Global Tools could not be installed.");
    progress("ready");
  }

  async function syncGlobalSkills(
    accountId: string,
    workspaceId?: string,
  ): Promise<boolean> {
    const workspaces = workspaceId
      ? accounts
          .accountWorkspaces(accountId)
          .filter(({ id }) => id === workspaceId)
      : accounts.accountWorkspaces(accountId);
    const archives = await skills.archives(accountId);
    for (const workspace of workspaces) {
      const registration = await runtimeCall(
        runtimeSocket,
        "POST",
        "/api/workspaces/register",
        { ...workspace, accountId },
      );
      if (registration.status !== 204) return false;
      for (const archive of archives) {
        const installed = await runtimeCall(
          runtimeSocket,
          "POST",
          `/api/workspaces/${workspace.id}/custom-skill-install`,
          { archive },
        );
        if (installed.status >= 400) return false;
      }
    }
    return true;
  }
  async function removeGlobalSkill(
    accountId: string,
    name: string,
  ): Promise<boolean> {
    const workspaces = accounts.accountWorkspaces(accountId);
    for (const workspace of workspaces) {
      const registration = await runtimeCall(
        runtimeSocket,
        "POST",
        "/api/workspaces/register",
        { ...workspace, accountId },
      );
      if (registration.status !== 204) return false;
      const removed = await runtimeCall(
        runtimeSocket,
        "POST",
        `/api/workspaces/${workspace.id}/custom-skill-remove`,
        { id: `custom:${name}` },
      );
      if (removed.status >= 400) return false;
    }
    return skills.remove(accountId, name);
  }
  async function syncGlobalMcps(
    accountId: string,
    workspaceId?: string,
  ): Promise<boolean> {
    const archives = (await mcps.enabledPackages(accountId)).map(
      (item) => item.archive,
    );
    const workspaces = workspaceId
      ? accounts
          .accountWorkspaces(accountId)
          .filter(({ id }) => id === workspaceId)
      : accounts.accountWorkspaces(accountId);
    const results = await Promise.all(
      workspaces.map(async (workspace) => {
        const registration = await runtimeCall(
          runtimeSocket,
          "POST",
          "/api/workspaces/register",
          { ...workspace, accountId },
        );
        if (registration.status !== 204) return registration;
        return runtimeCall(
          runtimeSocket,
          "POST",
          `/api/workspaces/${workspace.id}/global-mcps-sync`,
          { archives },
        );
      }),
    );
    return results.every(({ status }) => status === 204);
  }
  async function syncGlobalTools(
    accountId: string,
    workspaceId?: string,
  ): Promise<boolean> {
    const packages = await tools.enabledPackages(accountId);
    const workspaces = workspaceId
      ? accounts
          .accountWorkspaces(accountId)
          .filter(({ id }) => id === workspaceId)
      : accounts.accountWorkspaces(accountId);
    const results = await Promise.all(
      workspaces.map(async (workspace) => {
        const registration = await runtimeCall(
          runtimeSocket,
          "POST",
          "/api/workspaces/register",
          { ...workspace, accountId },
        );
        if (registration.status !== 204) return registration;
        return runtimeCall(
          runtimeSocket,
          "POST",
          `/api/workspaces/${workspace.id}/global-tools-sync`,
          { tools: packages },
        );
      }),
    );
    return results.every(({ status }) => status === 204);
  }

  function setCookie(reply: FastifyReply, bare: string, maxAge: number) {
    reply.header(
      "Set-Cookie",
      `${cookieName}=${bare}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
    );
  }

  function revoke(revoked: (actor: Actor) => boolean) {
    for (const entry of live)
      if (revoked(entry.actor)) entry.response.destroy();
  }

  function track(reply: FastifyReply, actor: Actor) {
    const entry = { actor, response: reply.raw };
    const timer = setTimeout(
      () => entry.response.destroy(),
      Math.max(0, actor.expiresAt - Date.now()),
    );
    timer.unref();
    live.add(entry);
    entry.response.once("close", () => {
      clearTimeout(timer);
      live.delete(entry);
    });
  }

  async function login(
    reply: FastifyReply,
    run: () => Promise<string | undefined>,
  ) {
    if (Date.now() >= authReset) {
      failedAuth = 0;
      authReset = Date.now() + 60_000;
    }
    if (authInFlight >= 4 || failedAuth >= 30)
      return responseError(
        reply,
        429,
        "Too many sign-in attempts. Try again shortly.",
      );
    authInFlight++;
    try {
      const bare = await run();
      if (!bare) {
        failedAuth++;
        return responseError(reply, 401, "Invalid credentials or invitation.");
      }
      setCookie(reply, bare, sessionLifetime / 1000);
      return reply.code(204).send();
    } finally {
      authInFlight--;
    }
  }

  async function readAccountHarnessSettings(
    actor: Actor,
    harness: HarnessId,
  ): Promise<HarnessSettingsResponse | null> {
    const stored = accounts.harnessSettings(actor, harness);
    if (stored) return harnessSettingsResponse.parse(JSON.parse(stored));
    const workspace = accounts.ownedWorkspaceIds(actor, harness)[0];
    if (!workspace) return harnessSettingsResponse.parse({ groups: [] });
    const result = await runtimeCall(
      runtimeSocket,
      "GET",
      `/api/workspaces/${workspace}/settings`,
    );
    if (result.status !== 200) return null;
    const settings = harnessSettingsResponse.parse(result.payload);
    accounts.saveHarnessSettings(actor, harness, JSON.stringify(settings));
    return settings;
  }

  async function workspaceBusy(workspaceId: string): Promise<boolean> {
    const result = await runtimeCall(
      runtimeSocket,
      "GET",
      `/api/workspaces/${workspaceId}/busy`,
    );
    return (
      result.status !== 200 || runtimeBusyResponse.parse(result.payload).busy
    );
  }

  async function writeWorkspaceSetting(
    workspaceId: string,
    input: { id: string; value: unknown },
  ): Promise<boolean> {
    const result = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${workspaceId}/setting`,
      input,
    );
    return result.status < 400;
  }

  async function syncWorkspaceSettings(
    actor: Actor,
    harness: HarnessId,
    workspaceId: string,
  ): Promise<boolean> {
    const stored = accounts.harnessSettings(actor, harness);
    if (!stored) return true;
    const settings = harnessSettingsResponse.parse(JSON.parse(stored));
    for (const setting of settings.groups.flatMap(({ settings }) => settings))
      if (
        !(await writeWorkspaceSetting(workspaceId, {
          id: setting.id,
          value: setting.value,
        }))
      )
        return false;
    return true;
  }

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });
  app.addHook("onClose", async () => {
    accounts.close();
    await models.close();
  });
  app.get("/api/portal", async (request, reply) => {
    const query = portalQuery.safeParse(request.query);
    if (!query.success)
      return responseError(reply, 400, "Invalid portal schema version.");
    const actor = identify(request);
    const account = actor
      ? models.account(
          { id: actor.id, username: actor.username, role: actor.role },
          await models.profile(actor.id),
        )
      : null;
    const modern = query.data.schema === "2";
    const workspaces = actor
      ? accounts
          .workspaces(actor)
          .filter(({ harness }) => modern || harness !== "claude")
      : [];
    if (actor)
      await Promise.all(
        workspaces.map(async (workspace) => {
          await models.registerWorkspace(
            actor.id,
            workspace.id,
            workspace.harness,
          );
          return registerWorkspace(actor, workspace.id);
        }),
      );
    const catalogs = actor
      ? await models.catalogs(actor.id)
      : { providers: [], models: [] };
    return {
      mode: "accounts",
      account,
      workspaces,
      harnesses: modern
        ? harnessCatalog
        : harnessCatalog.filter(({ id }) => id !== "claude"),
      models: modern
        ? catalogs.models
        : catalogs.models.filter(({ apiFormat }) => apiFormat === "openai"),
      providers: modern
        ? catalogs.providers
        : catalogs.providers.filter(({ apiFormat }) => apiFormat === "openai"),
    };
  });

  app.get("/api/account/settings", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const harnesses: z.infer<typeof accountSettingsResponse>["harnesses"] = [];
    const global: z.infer<typeof accountSettingsResponse>["global"] = [];
    for (const descriptor of harnessCatalog) {
      const settings = await readAccountHarnessSettings(actor, descriptor.id);
      if (!settings) continue;
      const globalGroups = settings.groups
        .map((group) => ({
          ...group,
          settings: group.settings.filter(({ scope }) => scope === "global"),
        }))
        .filter(({ settings }) => settings.length > 0);
      for (const group of globalGroups)
        if (!global.some(({ id }) => id === group.id)) global.push(group);
      const harnessGroups = settings.groups
        .map((group) => ({
          ...group,
          settings: group.settings.filter(({ scope }) => scope === "harness"),
        }))
        .filter(({ settings }) => settings.length > 0);
      if (harnessGroups.length)
        harnesses.push({
          id: descriptor.id,
          name: descriptor.name,
          groups: harnessGroups,
        });
    }
    return accountSettingsResponse.parse({ global, harnesses });
  });

  app.post("/api/account/settings", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = accountSettingInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid account setting.");
    const harnesses: HarnessId[] = input.data.harness
      ? [input.data.harness]
      : harnessCatalog.map(({ id }) => id);
    const originals = new Map<HarnessId, HarnessSettingsResponse>();
    const updates = new Map<HarnessId, HarnessSettingsResponse>();
    const workspaces = new Map<HarnessId, string[]>();
    for (const harness of harnesses) {
      const current = await readAccountHarnessSettings(actor, harness);
      if (!current)
        return responseError(
          reply,
          409,
          "Create a workspace before changing agent defaults.",
        );
      const setting = current.groups
        .flatMap(({ settings }) => settings)
        .find(({ id }) => id === input.data.id);
      const expectedScope = input.data.harness ? "harness" : "global";
      if (!setting) {
        if (input.data.harness)
          return responseError(reply, 400, "Unsupported account setting.");
        continue;
      }
      if (setting.scope !== expectedScope)
        return responseError(reply, 400, "Unsupported account setting.");
      const updated = updateSettingsResponse(current, input.data);
      if (!updated)
        return responseError(reply, 400, "Invalid account setting value.");
      const ids = accounts.ownedWorkspaceIds(actor, harness);
      for (const id of ids)
        if (await workspaceBusy(id))
          return responseError(
            reply,
            409,
            "Wait for active sessions before changing agent defaults.",
          );
      originals.set(harness, current);
      updates.set(harness, updated);
      workspaces.set(harness, ids);
    }
    const applied: { harness: HarnessId; workspace: string }[] = [];
    for (const [harness, updated] of updates) {
      const setting = updated.groups
        .flatMap(({ settings }) => settings)
        .find(({ id }) => id === input.data.id);
      if (!setting) continue;
      for (const workspace of workspaces.get(harness) ?? []) {
        if (
          !(await writeWorkspaceSetting(workspace, {
            id: setting.id,
            value: setting.value,
          }))
        ) {
          for (const previous of applied.reverse()) {
            const original = originals
              .get(previous.harness)
              ?.groups.flatMap(({ settings }) => settings)
              .find(({ id }) => id === input.data.id);
            if (original)
              await writeWorkspaceSetting(previous.workspace, {
                id: original.id,
                value: original.value,
              });
          }
          return responseError(
            reply,
            502,
            "Agent defaults could not be synchronized.",
          );
        }
        applied.push({ harness, workspace });
      }
    }
    for (const [harness, updated] of updates)
      accounts.saveHarnessSettings(actor, harness, JSON.stringify(updated));
    accounts.audit(
      actor.username,
      "account.settings.configure",
      input.data.id,
      "success",
    );
    return reply.code(204).send();
  });
  app.get("/api/manifest.webmanifest", (request, reply) => {
    if (!authenticate(request, reply)) return reply;
    return sendPwaManifest(reply);
  });
  app.post("/api/login", async (request, reply) => {
    const input = loginInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid sign-in details.");
    return login(reply, () =>
      accounts.signIn(input.data.username, input.data.password),
    );
  });
  app.post("/api/invitations/redeem", async (request, reply) => {
    const input = redeemInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid invitation or password.");
    return login(reply, () =>
      accounts.redeem(input.data.code, input.data.password),
    );
  });
  app.post("/api/logout", async (request, reply) => {
    if (!emptyBody.safeParse(request.body).success)
      return responseError(reply, 400, "Expected an empty object.");
    const actor = identify(request);
    if (actor) {
      accounts.signOut(actor);
      revoke((candidate) => candidate.session === actor.session);
    }
    setCookie(reply, "", 0);
    return reply.code(204).send();
  });
  app.post("/api/workspaces", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = createWorkspaceInput.safeParse(request.body);
    if (!input.success)
      return responseError(
        reply,
        400,
        "Enter a workspace name and supported harness.",
      );
    const workspace = accounts.createWorkspace(
      actor,
      input.data.name,
      input.data.harness,
    );
    const created = publicWorkspace.parse(workspace);
    let currentPhase: z.infer<typeof workspaceProvisioning>["phase"] =
      "database";
    const progress = (phase: typeof currentPhase) => {
      currentPhase = phase;
      return accounts.setWorkspaceProvisioning(
        workspace.id,
        phase === "ready" ? "ready" : "provisioning",
        phase,
      );
    };
    void provisionWorkspace(
      actor,
      workspace.id,
      input.data.harness,
      progress,
    ).catch((failure) => {
      const message =
        failure instanceof Error
          ? failure.message
          : "Workspace provisioning failed.";
      accounts.setWorkspaceProvisioning(
        workspace.id,
        "failed",
        currentPhase,
        message,
      );
      console.error(`Workspace ${workspace.id} provisioning failed:`, message);
    });
    return reply.code(202).send(created);
  });
  app.get("/api/workspaces/:id/provisioning", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success)
      return responseError(reply, 400, "Invalid workspace ID.");
    const workspace = accounts
      .workspaces(actor)
      .find(({ id }) => id === params.data.id);
    if (!workspace) return responseError(reply, 404, "Workspace not found.");
    return workspaceProvisioning.parse(workspace.provisioning);
  });
  app.post("/api/workspaces/:id/auto-stop", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = workspaceAutoStopInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace auto-stop setting.");
    if (
      !accounts.setWorkspaceAutoStop(actor, params.data.id, input.data.enabled)
    )
      return responseError(reply, 404, "Workspace not found.");
    const workspace = accounts
      .workspaces(actor)
      .find(({ id }) => id === params.data.id);
    if (!workspace) return responseError(reply, 404, "Workspace not found.");
    const registration = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      {
        ...accounts.runtimeWorkspace(actor, workspace.id),
        autoStop: workspace.autoStop,
      },
    );
    if (registration.status !== 204)
      return responseError(
        reply,
        502,
        "Workspace auto-stop could not be applied.",
      );
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/vpn", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = workspaceVpnInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace VPN setting.");
    if (!accounts.setWorkspaceVpn(actor, params.data.id, input.data))
      return responseError(reply, 404, "Workspace not found.");
    const workspace = accounts
      .workspaces(actor)
      .find(({ id }) => id === params.data.id);
    if (!workspace) return responseError(reply, 404, "Workspace not found.");
    const registration = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      {
        ...accounts.runtimeWorkspace(actor, workspace.id),
        autoStop: workspace.autoStop,
      },
    );
    if (registration.status !== 204)
      return responseError(reply, 502, "Workspace VPN could not be applied.");
    return reply.code(204).send();
  });
  app.get("/api/vpns", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    return reply.send(vpnsResponse.parse({ vpns: accounts.vpns(actor) }));
  });
  app.post("/api/vpns", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = createVpnInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid VPN profile.");
    return reply.code(201).send(accounts.createVpn(actor, input.data));
  });
  app.post("/api/vpns/:id/update", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = vpnParams.safeParse(request.params);
    const input = createVpnInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid VPN profile.");
    const attached = accounts.vpnWorkspaceIds(params.data.id);
    if (!accounts.updateVpn(actor, params.data.id, input.data))
      return responseError(reply, 404, "VPN profile not found.");
    let failed = 0;
    for (const workspaceId of attached) {
      const workspace = accounts.runtimeWorkspace(actor, workspaceId);
      if (workspace === undefined) continue;
      const registration = await runtimeCall(
        runtimeSocket,
        "POST",
        "/api/workspaces/register",
        workspace,
      );
      if (registration.status !== 204) failed += 1;
    }
    if (failed > 0)
      return responseError(
        reply,
        502,
        `The VPN profile could not be applied to ${failed} workspace(s).`,
      );
    return reply.code(204).send();
  });
  app.post("/api/vpns/:id/remove", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = vpnParams.safeParse(request.params);
    if (!params.success)
      return responseError(reply, 400, "Invalid VPN profile.");
    const result = accounts.deleteVpn(actor, params.data.id);
    if (result === "missing")
      return responseError(reply, 404, "VPN profile not found.");
    if (result === "attached")
      return responseError(
        reply,
        409,
        "Detach this VPN from its workspaces first.",
      );
    return reply.code(204).send();
  });
  app.post("/api/vpns/:id/workspaces", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = vpnParams.safeParse(request.params);
    const input = vpnWorkspaceInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid VPN workspace.");
    if (
      !accounts.attachVpnWorkspace(
        actor,
        params.data.id,
        input.data.workspaceId,
      )
    )
      return responseError(reply, 404, "VPN or workspace not found.");
    const workspace = accounts.runtimeWorkspace(actor, input.data.workspaceId);
    if (workspace === undefined)
      return responseError(reply, 404, "Workspace not found.");
    const registration = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      workspace,
    );
    if (registration.status !== 204)
      return responseError(reply, 502, "The VPN could not be applied.");
    return reply.code(204).send();
  });
  app.post("/api/vpns/:id/workspaces/remove", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = vpnParams.safeParse(request.params);
    const input = vpnWorkspaceInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid VPN workspace.");
    if (
      !accounts.detachVpnWorkspace(
        actor,
        params.data.id,
        input.data.workspaceId,
      )
    )
      return responseError(reply, 404, "VPN or workspace not found.");
    const workspace = accounts.runtimeWorkspace(actor, input.data.workspaceId);
    if (workspace === undefined)
      return responseError(reply, 404, "Workspace not found.");
    const registration = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      workspace,
    );
    if (registration.status !== 204)
      return responseError(reply, 502, "The VPN could not be removed.");
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/ports", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = workspacePortsInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace ports setting.");
    if (!accounts.setWorkspacePorts(actor, params.data.id, input.data.ports))
      return responseError(reply, 404, "Workspace not found.");
    const workspace = accounts
      .workspaces(actor)
      .find(({ id }) => id === params.data.id);
    if (!workspace) return responseError(reply, 404, "Workspace not found.");
    const registration = await runtimeCall(
      runtimeSocket,
      "POST",
      "/api/workspaces/register",
      {
        ...accounts.runtimeWorkspace(actor, workspace.id),
        autoStop: workspace.autoStop,
      },
    );
    if (registration.status !== 204)
      return responseError(reply, 502, "Workspace ports could not be applied.");
    return reply.code(204).send();
  });
  app.get("/api/workspaces/:id/image", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    const source = accounts.workspaceImageSource(actor, params.data.id);
    if (!source) return responseError(reply, 404, "Workspace not found.");
    const diagnostic = await runtimeCall(
      runtimeSocket,
      "GET",
      `/api/workspaces/${params.data.id}/diagnostic`,
    );
    const baseImageId =
      diagnostic.status === 200 &&
      diagnostic.payload &&
      typeof diagnostic.payload === "object" &&
      "baseImage" in diagnostic.payload &&
      typeof diagnostic.payload.baseImage === "string"
        ? diagnostic.payload.baseImage
        : (process.env.WH_WORKSPACE_IMAGE ?? "");
    const defaultDockerfile = defaultWorkspaceDockerfile(baseImageId);
    return workspaceImageSettings.parse({
      baseImageId,
      defaultDockerfile,
      dockerfile: source.dockerfile ?? defaultDockerfile,
      contextName: source.contextName,
      activeBuildId: source.activeBuildId,
      history: source.history,
    });
  });
  app.post("/api/workspaces/:id/image/build", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = workspaceImageBuildInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace image build.");
    if (!accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    if (input.data.activate && (await workspaceBusy(params.data.id)))
      return responseError(
        reply,
        409,
        "Wait for active sessions before rebuilding the workspace.",
      );
    if (!(await requireRegisteredWorkspace(actor, params.data.id, reply)))
      return reply;
    const source = accounts.workspaceImageSource(actor, params.data.id);
    if (!source) return responseError(reply, 404, "Workspace not found.");
    const context =
      input.data.contextZip === undefined
        ? source.context
        : input.data.contextZip === null
          ? null
          : Buffer.from(input.data.contextZip, "base64");
    const contextName =
      input.data.contextName === undefined
        ? source.contextName
        : input.data.contextName;
    const built = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${params.data.id}/image-build`,
      {
        dockerfile: input.data.dockerfile,
        contextZip: context?.toString("base64") ?? null,
        contextName,
      },
    );
    if (built.status !== 200) {
      const error =
        built.payload &&
        typeof built.payload === "object" &&
        "error" in built.payload &&
        typeof built.payload.error === "string"
          ? built.payload.error
          : "Workspace image build failed.";
      return responseError(reply, built.status, error);
    }
    const result = workspaceImageBuildResult.parse(built.payload);
    const buildId = accounts.recordWorkspaceImageBuild(actor, params.data.id, {
      dockerfile: input.data.dockerfile,
      context,
      contextName,
      imageId: result.imageId,
      log: result.log,
    });
    if (!buildId) return responseError(reply, 404, "Workspace not found.");
    if (input.data.activate) {
      const activated = await runtimeCall(
        runtimeSocket,
        "POST",
        `/api/workspaces/${params.data.id}/image-activate`,
        { imageId: result.imageId },
      );
      if (activated.status !== 200) {
        accounts.activateWorkspaceImageBuild(actor, params.data.id, null);
        await registerWorkspace(actor, params.data.id);
        return responseError(reply, 502, "The built image could not start.");
      }
      accounts.activateWorkspaceImageBuild(actor, params.data.id, buildId);
    }
    return { buildId, ...result };
  });
  app.post("/api/workspaces/:id/image/rollback", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = workspaceImageRollbackInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace image rollback.");
    const build = accounts.workspaceImageBuild(
      actor,
      params.data.id,
      input.data.buildId,
    );
    if (!build) return responseError(reply, 404, "Workspace image not found.");
    if (await workspaceBusy(params.data.id))
      return responseError(
        reply,
        409,
        "Wait for active sessions before rollback.",
      );
    const activated = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${params.data.id}/image-activate`,
      { imageId: build.imageId },
    );
    if (activated.status !== 200)
      return responseError(reply, 502, "The selected image could not start.");
    accounts.activateWorkspaceImageBuild(actor, params.data.id, build.id);
    await registerWorkspace(actor, params.data.id);
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/image/reset", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !emptyBody.safeParse(request.body).success)
      return responseError(reply, 400, "Invalid workspace image reset.");
    if (!accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    if (await workspaceBusy(params.data.id))
      return responseError(
        reply,
        409,
        "Wait for active sessions before reset.",
      );
    const activated = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${params.data.id}/image-activate`,
      { imageId: null },
    );
    if (activated.status !== 200)
      return responseError(reply, 502, "The default image could not start.");
    accounts.activateWorkspaceImageBuild(actor, params.data.id, null);
    await registerWorkspace(actor, params.data.id);
    return reply.code(204).send();
  });
  app.get("/api/workspaces/:id/image/build-status", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    const status = await runtimeCall(
      runtimeSocket,
      "GET",
      `/api/workspaces/${params.data.id}/image-build`,
    );
    if (status.status !== 200)
      return responseError(reply, 502, "Build status is unavailable.");
    return workspaceImageBuildStatus.parse(status.payload);
  });
  app.post("/api/workspaces/:id/stop", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    if (await workspaceBusy(params.data.id))
      return responseError(
        reply,
        409,
        "Wait for active sessions before stopping the workspace.",
      );
    const result = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${params.data.id}/stop`,
      {},
    );
    if (result.status !== 204)
      return responseError(reply, 502, "Workspace could not be stopped.");
    accounts.audit(actor.username, "workspace.stop", params.data.id, "success");
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/delete", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    if (await workspaceBusy(params.data.id))
      return responseError(
        reply,
        409,
        "Wait for active sessions before deleting the workspace.",
      );
    const result = await runtimeCall(
      runtimeSocket,
      "POST",
      `/api/workspaces/${params.data.id}/delete`,
      {},
    );
    if (result.status !== 204)
      return responseError(reply, 502, "Workspace could not be deleted.");
    if (!accounts.deleteWorkspace(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/sessions", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    const input = createWorkspaceSessionInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid workspace session request.");
    let source: PublicWorkspace["sessions"][number] | undefined;
    if (input.data.sourceSessionId !== undefined) {
      source = accounts.activeSession(
        actor,
        params.data.id,
        input.data.sourceSessionId,
      );
      if (!source)
        return responseError(reply, 404, "Fork source session not found.");
    }
    const folder = input.data.folder ?? source?.folder ?? "";
    const session = accounts.createWorkspaceSession(
      actor,
      params.data.id,
      input.data.name,
      folder,
    );
    if (!session) return responseError(reply, 404, "Workspace not found.");
    if (folder) {
      if (!(await requireRegisteredWorkspace(actor, params.data.id, reply))) {
        accounts.deleteWorkspaceSession(actor, params.data.id, session.id);
        return reply;
      }
      const created = await runtimeCall(
        socket,
        "POST",
        `/api/workspaces/${params.data.id}/sessions/${session.id}/create`,
        { folder },
      );
      if (created.status >= 400) {
        accounts.deleteWorkspaceSession(actor, params.data.id, session.id);
        const payload = created.payload as { error?: unknown } | null;
        const message =
          typeof payload?.error === "string"
            ? payload.error
            : "Workspace runtime unavailable.";
        return responseError(reply, created.status, message);
      }
    }
    return reply.code(201).send(publicWorkspaceSession.parse(session));
  });
  app.get("/api/workspaces/:id/usage", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (!params.success || !accounts.canAccess(actor, params.data.id))
      return responseError(reply, 404, "Workspace not found.");
    const profile = await models.profile(actor.id);
    return workspaceUsage.parse({
      account: {
        spendUsd: profile.spendUsd,
        budgetUsd: profile.budgetUsd,
      },
      workspace: { spendUsd: await models.workspaceSpend(params.data.id) },
    });
  });
  app.get("/api/account/skills", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    return globalSkills.parse({
      items: await skills.list(actor.id),
      workspaceCount: accounts.accountWorkspaces(actor.id).length,
    });
  });
  app.get("/api/account/skills/:name/download", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = skillDownloadParams.safeParse(request.params);
    if (!params.success)
      return responseError(reply, 400, "Invalid global Skill.");
    const archive = await skills.download(actor.id, params.data.name);
    if (!archive) return responseError(reply, 404, "Global Skill not found.");
    accounts.audit(
      actor.username,
      "account.skill.download",
      params.data.name,
      "success",
    );
    return reply
      .header("Content-Type", "application/zip")
      .header(
        "Content-Disposition",
        `attachment; filename="${params.data.name}.zip"`,
      )
      .header("Cache-Control", "no-store")
      .send(archive);
  });
  app.post("/api/account/skills", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = customSkillInstallInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global Skill ZIP.");
    try {
      await skills.install(actor.id, input.data.archive);
      if (!(await syncGlobalSkills(actor.id)))
        return responseError(
          reply,
          502,
          "Global Skill synchronization failed.",
        );
      accounts.audit(
        actor.username,
        "account.skill.install",
        actor.id,
        "success",
      );
      return globalSkills.parse({
        items: await skills.list(actor.id),
        workspaceCount: accounts.accountWorkspaces(actor.id).length,
      });
    } catch (error) {
      return responseError(
        reply,
        400,
        error instanceof Error
          ? error.message
          : "Global Skill installation failed.",
      );
    }
  });
  app.post("/api/account/skills/remove", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalSkillRemoveInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global Skill.");
    if (!(await removeGlobalSkill(actor.id, input.data.name)))
      return responseError(reply, 404, "Global Skill not found.");
    accounts.audit(
      actor.username,
      "account.skill.remove",
      input.data.name,
      "success",
    );
    return globalSkills.parse({
      items: await skills.list(actor.id),
      workspaceCount: accounts.accountWorkspaces(actor.id).length,
    });
  });
  app.get("/api/account/mcps", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    return globalMcps.parse(
      await mcps.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  app.get("/api/account/mcps/:id/download", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = mcpDownloadParams.safeParse(request.params);
    if (!params.success)
      return responseError(reply, 400, "Invalid global MCP package.");
    const archive = await mcps.download(actor.id, params.data.id);
    if (!archive)
      return responseError(reply, 404, "Global MCP package not found.");
    accounts.audit(
      actor.username,
      "account.mcp.download",
      params.data.id,
      "success",
    );
    return reply
      .header("Content-Type", "application/zip")
      .header(
        "Content-Disposition",
        `attachment; filename="${params.data.id}.zip"`,
      )
      .header("Cache-Control", "no-store")
      .send(archive);
  });
  app.post("/api/account/mcps", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalMcpsInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global MCP selection.");
    await mcps.write(actor.id, input.data.enabled);
    if (!(await syncGlobalMcps(actor.id)))
      return responseError(reply, 502, "Global MCP synchronization failed.");
    accounts.audit(
      actor.username,
      "account.mcp.configure",
      actor.id,
      "success",
    );
    return globalMcps.parse(
      await mcps.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  app.post("/api/account/mcps/install", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalMcpInstallInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global MCP ZIP.");
    try {
      await mcps.install(actor.id, input.data.archive);
      if (!(await syncGlobalMcps(actor.id)))
        return responseError(reply, 502, "Global MCP synchronization failed.");
      accounts.audit(
        actor.username,
        "account.mcp.install",
        actor.id,
        "success",
      );
      return globalMcps.parse(
        await mcps.read(actor.id, accounts.accountWorkspaces(actor.id).length),
      );
    } catch (error) {
      return responseError(
        reply,
        400,
        error instanceof Error
          ? error.message
          : "Global MCP installation failed.",
      );
    }
  });
  app.post("/api/account/mcps/remove", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalMcpRemoveInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global MCP package.");
    if (!(await mcps.remove(actor.id, input.data.id)))
      return responseError(reply, 404, "Global MCP package not found.");
    if (!(await syncGlobalMcps(actor.id)))
      return responseError(reply, 502, "Global MCP synchronization failed.");
    accounts.audit(
      actor.username,
      "account.mcp.remove",
      input.data.id,
      "success",
    );
    return globalMcps.parse(
      await mcps.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  app.get("/api/account/tools", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    return globalTools.parse(
      await tools.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  app.get("/api/account/tools/:id/download", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = toolDownloadParams.safeParse(request.params);
    if (!params.success)
      return responseError(reply, 400, "Invalid global Tool package.");
    const archive = await tools.download(actor.id, params.data.id);
    if (!archive)
      return responseError(
        reply,
        404,
        "Download is available for uploaded Tool ZIPs only.",
      );
    accounts.audit(
      actor.username,
      "account.tool.download",
      params.data.id,
      "success",
    );
    return reply
      .header("Content-Type", "application/zip")
      .header(
        "Content-Disposition",
        `attachment; filename="${params.data.id}.zip"`,
      )
      .header("Cache-Control", "no-store")
      .send(archive);
  });
  app.post("/api/account/tools", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalToolsInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global Tool selection.");
    await tools.write(actor.id, input.data.enabled);
    if (!(await syncGlobalTools(actor.id)))
      return responseError(reply, 502, "Global Tool synchronization failed.");
    accounts.audit(
      actor.username,
      "account.tool.configure",
      actor.id,
      "success",
    );
    return globalTools.parse(
      await tools.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  app.put(
    "/api/account/tools/install",
    { bodyLimit: toolArchiveMaxBytes() },
    async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      if (!Buffer.isBuffer(request.body))
        return responseError(reply, 400, "Invalid global Tool ZIP.");
      try {
        await tools.install(actor.id, request.body);
        if (!(await syncGlobalTools(actor.id)))
          return responseError(
            reply,
            502,
            "Global Tool synchronization failed.",
          );
        accounts.audit(
          actor.username,
          "account.tool.install",
          actor.id,
          "success",
        );
        return globalTools.parse(
          await tools.read(
            actor.id,
            accounts.accountWorkspaces(actor.id).length,
          ),
        );
      } catch (error) {
        return responseError(
          reply,
          400,
          error instanceof Error
            ? error.message
            : "Global Tool installation failed.",
        );
      }
    },
  );
  app.post("/api/account/tools/remove", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = globalToolRemoveInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid global Tool package.");
    if (!(await tools.remove(actor.id, input.data.id)))
      return responseError(reply, 404, "Global Tool package not found.");
    if (!(await syncGlobalTools(actor.id)))
      return responseError(reply, 502, "Global Tool synchronization failed.");
    accounts.audit(
      actor.username,
      "account.tool.remove",
      input.data.id,
      "success",
    );
    return globalTools.parse(
      await tools.read(actor.id, accounts.accountWorkspaces(actor.id).length),
    );
  });
  for (const [method, action] of [
    ["GET", "extensions"],
    ["POST", "extensions-test"],
    ["POST", "extensions-update"],
    ["GET", "extensions-upgrade-preview"],
    ["POST", "extensions-upgrade"],
    ["POST", "extensions-rollback"],
    ["GET", "tasks"],
    ["POST", "tasks-run"],
  ] as const) {
    app.route({
      method,
      url: `/api/workspaces/:id/${action}`,
      handler: async (request, reply) => {
        const actor = authenticate(request, reply);
        if (!actor) return reply;
        const params = workspaceParams.safeParse(request.params);
        if (!params.success || !accounts.canAccess(actor, params.data.id))
          return responseError(reply, 404, "Workspace not found.");
        if (!(await requireRegisteredWorkspace(actor, params.data.id, reply)))
          return reply;
        if (action === "extensions-update") {
          const body = managedExtensionsInput.safeParse(request.body);
          if (!body.success)
            return responseError(
              reply,
              400,
              "Invalid managed extensions request.",
            );
          request.body = body.data;
        } else if (action === "tasks-run") {
          const body = taskRunInput.safeParse(request.body);
          if (!body.success)
            return responseError(reply, 400, "Unknown task command.");
          request.body = body.data;
        } else if (method === "POST") request.body = {};
        track(reply, actor);
        forward(
          socket,
          `/api/workspaces/${params.data.id}/${action}`,
          request,
          reply,
          (status) =>
            accounts.audit(
              actor.username,
              `workspace.${action}`,
              params.data.id,
              status < 400 ? "success" : status < 500 ? "denied" : "failed",
            ),
        );
      },
    });
  }
  app.post("/api/account/usage", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = usageReportInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid usage report filters.");
    if (
      input.data.workspaceId &&
      !accounts.canAccess(actor, input.data.workspaceId)
    )
      return responseError(reply, 404, "Workspace not found.");
    return usageReport.parse(await models.usageReport(actor.id, input.data));
  });
  app.post("/api/account/usage/delete", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = usageDeleteInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid retention date.");
    const deleted = await models.deleteUsage(actor.id, input.data.before);
    accounts.audit(
      actor.username,
      "account.usage.delete",
      input.data.before,
      "success",
    );
    return { deleted };
  });
  app.get("/api/diagnostics", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const workspaces = accounts.workspaces(actor);
    const reports = await Promise.all(
      workspaces.map(async (workspace) => {
        const runtime = await runtimeCall(
          runtimeSocket,
          "GET",
          `/api/workspaces/${workspace.id}/diagnostic`,
        ).catch(() => null);
        const data = runtime?.status === 200 ? runtime.payload : null;
        const value = (name: string): unknown =>
          data && typeof data === "object" && name in data
            ? data[name as keyof typeof data]
            : undefined;
        let details: unknown = null;
        if (value("runner") === "ok")
          details = (
            await runtimeCall(
              runtimeSocket,
              "GET",
              `/api/workspaces/${workspace.id}/runner-diagnostic`,
            ).catch(() => null)
          )?.payload;
        const detail = (name: string): string | null => {
          if (!details || typeof details !== "object" || !(name in details))
            return null;
          const candidate = details[name as keyof typeof details];
          return typeof candidate === "string" ? candidate : null;
        };
        const container = value("status");
        const runner = value("runner");
        const image = value("image");
        return {
          id: workspace.id,
          name: workspace.name,
          harness: workspace.harness,
          container:
            container === "running" || container === "stopped"
              ? container
              : "unavailable",
          runner:
            runner === "ok" || runner === "stopped" || runner === "unavailable"
              ? runner
              : "unavailable",
          image: typeof image === "string" ? image : null,
          bundleVersion: detail("bundleVersion"),
          harnessVersion: detail("harnessVersion"),
          mcp:
            detail("mcp") === "ok" || detail("mcp") === "degraded"
              ? detail("mcp")
              : null,
        };
      }),
    );
    const healthy = await models.healthy();
    return diagnosticReport.parse({
      generatedAt: new Date().toISOString(),
      api: "ok",
      database: healthy ? "ok" : "unavailable",
      runtime: reports.some(({ container }) => container === "unavailable")
        ? "degraded"
        : "ok",
      modelGateway: healthy ? "ok" : "unavailable",
      nodeVersion: process.version,
      workspaces: reports,
    });
  });
  app.get("/api/activity", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const workspaces = accounts.workspaces(actor);
    const reports = await Promise.all(
      workspaces.map(async (workspace) => {
        const status = await runtimeCall(
          runtimeSocket,
          "GET",
          `/api/workspaces/${workspace.id}`,
        ).catch(() => null);
        const running =
          status?.status === 200 &&
          status.payload &&
          typeof status.payload === "object" &&
          "status" in status.payload &&
          status.payload.status === "running";
        const activity = running
          ? await runtimeCall(
              runtimeSocket,
              "GET",
              `/api/workspaces/${workspace.id}/activity`,
            ).catch(() => null)
          : null;
        const nativeSessions = new Map<
          string,
          { status: string; tasks: unknown[]; subagents: unknown[] }
        >();
        if (
          activity?.status === 200 &&
          activity.payload &&
          typeof activity.payload === "object" &&
          "sessions" in activity.payload &&
          Array.isArray(activity.payload.sessions)
        )
          for (const session of activity.payload.sessions) {
            if (
              session &&
              typeof session === "object" &&
              "sessionId" in session &&
              typeof session.sessionId === "string" &&
              "status" in session &&
              typeof session.status === "string" &&
              "tasks" in session &&
              Array.isArray(session.tasks) &&
              "subagents" in session &&
              Array.isArray(session.subagents)
            )
              nativeSessions.set(session.sessionId, {
                status: session.status,
                tasks: session.tasks,
                subagents: session.subagents,
              });
          }
        return {
          id: workspace.id,
          name: workspace.name,
          harness: workspace.harness,
          status: running ? "running" : "stopped",
          sessions: workspace.sessions
            .filter(({ archivedAt }) => archivedAt === null)
            .map((session) => {
              const native = nativeSessions.get(session.id);
              return {
                id: session.id,
                name: session.name,
                status: native?.status ?? "stopped",
                tasks: native?.tasks ?? [],
                subagents: native?.subagents ?? [],
              };
            }),
        };
      }),
    );
    return activityReport.parse({
      generatedAt: new Date().toISOString(),
      workspaces: reports,
    });
  });
  app.post(
    "/api/workspaces/:id/sessions/:sessionId/rename",
    async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const params = workspaceSessionParams.safeParse(request.params);
      const input = renameSessionInput.safeParse(request.body);
      if (!params.success || !input.success)
        return responseError(reply, 400, "Invalid workspace session request.");
      const session = accounts.renameWorkspaceSession(
        actor,
        params.data.id,
        params.data.sessionId,
        input.data.name,
      );
      if (!session)
        return responseError(reply, 404, "Workspace session not found.");
      return publicWorkspaceSession.parse(session);
    },
  );
  for (const archived of [true, false]) {
    const action = archived ? "archive" : "restore";
    app.post(
      `/api/workspaces/:id/sessions/:sessionId/${action}`,
      async (request, reply) => {
        const actor = authenticate(request, reply);
        if (!actor) return reply;
        const params = workspaceSessionParams.safeParse(request.params);
        if (
          !params.success ||
          !sessionLifecycleInput.safeParse(request.body).success
        )
          return responseError(
            reply,
            400,
            "Invalid workspace session request.",
          );
        const session = accounts.setWorkspaceSessionArchived(
          actor,
          params.data.id,
          params.data.sessionId,
          archived,
        );
        if (!session)
          return responseError(reply, 404, "Workspace session not found.");
        return publicWorkspaceSession.parse(session);
      },
    );
  }
  app.post(
    "/api/workspaces/:id/sessions/:sessionId/delete",
    async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const params = workspaceSessionParams.safeParse(request.params);
      const input = deleteSessionInput.safeParse(request.body);
      if (!params.success || !input.success)
        return responseError(reply, 400, "Invalid workspace session request.");
      if (!accounts.session(actor, params.data.id, params.data.sessionId))
        return responseError(reply, 404, "Workspace session not found.");
      request.body = input.data;
      track(reply, actor);
      forward(
        socket,
        `/api/workspaces/${params.data.id}/sessions/${params.data.sessionId}/delete`,
        request,
        reply,
        (status) => {
          if (status < 400) {
            accounts.deleteWorkspaceSession(
              actor,
              params.data.id,
              params.data.sessionId,
            );
          } else {
            accounts.audit(
              actor.username,
              "workspace.session.delete",
              params.data.sessionId,
              status < 500 ? "denied" : "failed",
            );
          }
        },
      );
    },
  );
  app.get("/api/admin/accounts", async (request, reply) => {
    if (!authenticate(request, reply, true)) return reply;
    const accountsList = accounts.listAccounts();
    const profiles = await models.profiles(accountsList.map(({ id }) => id));
    return accountsList.map((account) =>
      models.account(
        account,
        profiles[account.id] ?? {
          model: null,
          budgetUsd: null,
          spendUsd: 0,
          credentialsActive: false,
        },
      ),
    );
  });
  app.get("/api/admin/audit", async (request, reply) => {
    if (authenticate(request, reply, true)) return accounts.recentAudit();
    return reply;
  });
  app.post("/api/admin/invites", async (request, reply) => {
    const actor = authenticate(request, reply, true);
    if (!actor) return reply;
    const input = inviteInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "A valid username is required.");
    const invitation = accounts.invite(
      actor.username,
      input.data.username,
      "owner",
    );
    if (!invitation)
      return responseError(
        reply,
        409,
        "An account already exists for that username.",
      );
    return reply.code(201).send(invitation);
  });
  app.post("/api/account/providers", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = providerConnectInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Add a valid provider API key.");
    const catalogs = await models.catalogs(actor.id);
    const provider = catalogs.providers.find(
      ({ id }) => id === input.data.providerId,
    );
    if (provider?.auth !== "api_key")
      return responseError(reply, 400, "Unknown or non-API-key provider.");
    await models.connectProvider(
      actor.id,
      provider.id,
      "api_key",
      input.data.apiKey,
    );
    accounts.audit(
      actor.username,
      "account.provider.connect",
      provider.id,
      "success",
    );
    return reply.code(201).send({
      id: provider.id,
      name: provider.name,
      auth: "api_key",
      connected: true,
    });
  });
  app.post("/api/account/custom-providers", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = customProviderInput.safeParse(request.body);
    if (!input.success) {
      const fields = [
        ...new Set(
          input.error.issues.map(({ path }) =>
            path.length ? path.map(String).join(".") : "provider",
          ),
        ),
      ];
      return responseError(
        reply,
        400,
        `Invalid custom provider configuration: ${fields.join(", ")}.`,
      );
    }
    try {
      await models.saveCustomProvider(actor.id, input.data);
      accounts.audit(
        actor.username,
        "account.provider.custom.save",
        input.data.id,
        "success",
      );
      return reply.code(201).send();
    } catch (error) {
      return responseError(
        reply,
        409,
        error instanceof Error ? error.message : "Could not save provider.",
      );
    }
  });
  app.post("/api/account/custom-providers/test", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = customProviderTestInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid provider test configuration.");
    try {
      const anthropic = input.data.apiFormat === "anthropic";
      const response = await fetch(
        new URL(anthropic ? "v1/messages" : "v1/models", input.data.baseUrl),
        {
          method: anthropic ? "POST" : "GET",
          headers: {
            ...(input.data.auth === "api_key" && input.data.apiKey
              ? anthropic
                ? { "x-api-key": input.data.apiKey }
                : { Authorization: `Bearer ${input.data.apiKey}` }
              : {}),
            ...(anthropic
              ? {
                  "anthropic-version": "2023-06-01",
                  "Content-Type": "application/json",
                }
              : {}),
          },
          ...(anthropic
            ? {
                body: JSON.stringify({
                  model: "connection-test",
                  max_tokens: 1,
                  messages: [{ role: "user", content: "." }],
                }),
              }
            : {}),
          signal: AbortSignal.timeout(10_000),
        },
      );
      return reply.send({
        ok: response.ok || (anthropic && response.status === 404),
        status: response.status,
      });
    } catch {
      return reply.send({ ok: false, status: null });
    }
  });
  app.post(
    "/api/account/custom-providers/:id/delete",
    async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const provider = z
        .object({ id: z.string().min(1).max(100) })
        .safeParse(request.params);
      if (!provider.success || !emptyBody.safeParse(request.body).success)
        return responseError(reply, 400, "Invalid provider request.");
      if (!(await models.deleteCustomProvider(actor.id, provider.data.id)))
        return responseError(reply, 404, "Custom provider not found.");
      accounts.audit(
        actor.username,
        "account.provider.custom.delete",
        provider.data.id,
        "success",
      );
      return reply.code(204).send();
    },
  );
  app.post("/api/account/model", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const input = accountModelInput.safeParse(request.body);
    if (!input.success)
      return responseError(reply, 400, "Invalid account model configuration.");
    try {
      const configured = await models.configure(actor.id, input.data);
      accounts.audit(
        actor.username,
        "account.model.configure",
        actor.id,
        "success",
      );
      return configured;
    } catch {
      return responseError(
        reply,
        400,
        "Choose a model from a connected provider.",
      );
    }
  });
  app.post("/api/admin/accounts/:id/budget", async (request, reply) => {
    const actor = authenticate(request, reply, true);
    if (!actor) return reply;
    const params = accountParams.safeParse(request.params);
    const input = accountBudgetInput.safeParse(request.body);
    if (!params.success || !input.success)
      return responseError(reply, 400, "Invalid account budget.");
    const configured = await models.setBudget(
      params.data.id,
      input.data.budgetUsd,
    );
    accounts.audit(
      actor.username,
      "account.budget.configure",
      params.data.id,
      "success",
    );
    return configured;
  });
  app.post("/api/account/providers/:id/disconnect", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const provider = z
      .object({ id: z.string().min(1).max(100) })
      .safeParse(request.params);
    if (!provider.success || !emptyBody.safeParse(request.body).success)
      return responseError(reply, 400, "Invalid provider request.");
    if (!(await models.disconnectProvider(actor.id, provider.data.id)))
      return responseError(reply, 404, "Provider connection not found.");
    accounts.audit(
      actor.username,
      "account.provider.disconnect",
      provider.data.id,
      "success",
    );
    return reply.code(204).send();
  });
  app.post("/api/admin/accounts/:id/revoke-model", async (request, reply) => {
    const actor = authenticate(request, reply, true);
    if (!actor) return reply;
    const input = accountParams.safeParse(request.params);
    if (!input.success || !emptyBody.safeParse(request.body).success)
      return responseError(reply, 400, "Invalid account request.");
    if (!(await models.revoke(input.data.id)))
      return responseError(reply, 404, "Owner account not found.");
    accounts.audit(
      actor.username,
      "account.model.revoke",
      input.data.id,
      "success",
    );
    return reply.code(204).send();
  });
  app.post("/api/admin/accounts/:id/disable", async (request, reply) => {
    const actor = authenticate(request, reply, true);
    if (!actor) return reply;
    const input = accountParams.safeParse(request.params);
    if (!input.success || !emptyBody.safeParse(request.body).success)
      return responseError(reply, 400, "Invalid account request.");
    if (!accounts.disable(actor, input.data.id))
      return responseError(reply, 404, "Owner account not found.");
    await models.revoke(input.data.id);
    revoke((candidate) => candidate.id === input.data.id);
    return reply.code(204).send();
  });
  app.post("/api/workspaces/:id/terminals", async (request, reply) => {
    const actor = authenticate(request, reply);
    if (!actor) return reply;
    const params = workspaceParams.safeParse(request.params);
    if (
      !params.success ||
      !accounts.canAccess(actor, params.data.id) ||
      !terminalOpenInput.safeParse(request.body).success
    )
      return responseError(reply, 404, "Workspace not found.");
    if (!(await requireRegisteredWorkspace(actor, params.data.id, reply)))
      return reply;
    track(reply, actor);
    forward(
      socket,
      `/api/workspaces/${params.data.id}/terminals`,
      request,
      reply,
      (status) =>
        accounts.audit(
          actor.username,
          "workspace.terminal.open",
          params.data.id,
          status < 400 ? "success" : "failed",
        ),
    );
  });
  app.get(
    "/api/workspaces/:id/terminals/:terminalId/events",
    async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const params = workspaceTerminalParams.safeParse(request.params);
      if (!params.success || !accounts.canAccess(actor, params.data.id))
        return responseError(reply, 404, "Terminal not found.");
      if (!(await requireRegisteredWorkspace(actor, params.data.id, reply)))
        return reply;
      track(reply, actor);
      forward(
        socket,
        `/api/workspaces/${params.data.id}/terminals/${params.data.terminalId}/events`,
        request,
        reply,
      );
    },
  );
  for (const [action, schema] of [
    ["input", terminalInput],
    ["resize", terminalResizeInput],
    ["close", terminalCloseInput],
  ] as const) {
    app.post(
      `/api/workspaces/:id/terminals/:terminalId/${action}`,
      async (request, reply) => {
        const actor = authenticate(request, reply);
        if (!actor) return reply;
        const params = workspaceTerminalParams.safeParse(request.params);
        const body = schema.safeParse(request.body);
        if (
          !params.success ||
          !body.success ||
          !accounts.canAccess(actor, params.data.id)
        )
          return responseError(reply, 404, "Terminal not found.");
        if (!(await requireRegisteredWorkspace(actor, params.data.id, reply)))
          return reply;
        request.body = body.data;
        track(reply, actor);
        forward(
          socket,
          `/api/workspaces/${params.data.id}/terminals/${params.data.terminalId}/${action}`,
          request,
          reply,
          action === "close"
            ? (status) =>
                accounts.audit(
                  actor.username,
                  "workspace.terminal.close",
                  params.data.terminalId,
                  status < 400 ? "success" : "failed",
                )
            : undefined,
        );
      },
    );
  }

  for (const suffix of ["/session", "/events"] as const) {
    app.get(
      `/api/workspaces/:id/sessions/:sessionId${suffix}`,
      async (request, reply) => {
        const actor = authenticate(request, reply);
        if (!actor) return reply;
        const input = workspaceSessionParams.safeParse(request.params);
        if (
          !input.success ||
          !accounts.activeSession(actor, input.data.id, input.data.sessionId)
        )
          return responseError(reply, 404, "Workspace session not found.");
        if (!(await requireRegisteredWorkspace(actor, input.data.id, reply)))
          return reply;
        track(reply, actor);
        forward(
          socket,
          `/api/workspaces/${input.data.id}/sessions/${input.data.sessionId}${suffix}`,
          request,
          reply,
          (status) =>
            accounts.audit(
              actor.username,
              suffix === "/events" ? "workspace.stream" : "workspace.read",
              input.data.sessionId,
              status < 400 ? "success" : "failed",
            ),
        );
      },
    );
  }
  for (const [action, schema] of Object.entries(workspaceWrites).filter(
    ([action]) =>
      ![
        "tree",
        "file",
        "download",
        "git-status",
        "git-diff",
        "mkdir",
        "upload",
      ].includes(action),
  )) {
    app.post(
      `/api/workspaces/:id/sessions/:sessionId/${action}`,
      async (request, reply) => {
        const actor = authenticate(request, reply);
        if (!actor) return reply;
        const input = workspaceSessionParams.safeParse(request.params);
        if (
          !input.success ||
          !accounts.activeSession(actor, input.data.id, input.data.sessionId)
        )
          return responseError(reply, 404, "Workspace session not found.");
        if (!(await requireRegisteredWorkspace(actor, input.data.id, reply)))
          return reply;
        const body = schema.safeParse(request.body);
        if (!body.success)
          return invalidWorkspaceAction(reply, action, body.error);
        request.body = body.data;
        track(reply, actor);
        forward(
          socket,
          `/api/workspaces/${input.data.id}/sessions/${input.data.sessionId}/${action}`,
          request,
          reply,
          (status) =>
            accounts.audit(
              actor.username,
              `workspace.${action}`,
              input.data.sessionId,
              status < 400 ? "success" : status < 500 ? "denied" : "failed",
            ),
        );
      },
    );
  }

  for (const suffix of workspaceReads) {
    app.get(`/api/workspaces/:id${suffix}`, async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const input = workspaceParams.safeParse(request.params);
      if (!input.success || !accounts.canAccess(actor, input.data.id))
        return responseError(reply, 404, "Workspace not found.");
      const id = input.data.id;
      if (!(await requireRegisteredWorkspace(actor, id, reply))) return reply;
      track(reply, actor);
      const onResult =
        actor.role === "admin" && suffix !== ""
          ? (status: number) => {
              accounts.audit(
                actor.username,
                "workspace.file.stream",
                id,
                status < 400 ? "success" : "failed",
              );
            }
          : undefined;
      forward(
        socket,
        `/api/workspaces/${id}${suffix}`,
        request,
        reply,
        onResult,
      );
    });
  }
  for (const [action, schema] of Object.entries(workspaceWrites).filter(
    ([action]) =>
      [
        "tree",
        "file",
        "download",
        "git-status",
        "git-diff",
        "mkdir",
        "upload",
      ].includes(action),
  )) {
    app.post(`/api/workspaces/:id/${action}`, async (request, reply) => {
      const actor = authenticate(request, reply);
      if (!actor) return reply;
      const input = workspaceParams.safeParse(request.params);
      if (!input.success || !accounts.canAccess(actor, input.data.id))
        return responseError(reply, 404, "Workspace not found.");
      if (!(await requireRegisteredWorkspace(actor, input.data.id, reply)))
        return reply;
      const body = schema.safeParse(request.body);
      if (!body.success)
        return invalidWorkspaceAction(reply, action, body.error);
      request.body = body.data;
      const id = input.data.id;
      track(reply, actor);
      forward(
        socket,
        `/api/workspaces/${id}/${action}`,
        request,
        reply,
        (status) => {
          accounts.audit(
            actor.username,
            `workspace.${action}`,
            id,
            status < 400 ? "success" : status < 500 ? "denied" : "failed",
          );
        },
      );
    });
  }
}
