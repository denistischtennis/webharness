import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  activityReport,
  adminAccounts,
  auditEntries,
  diagnosticReport,
  inviteResult,
  portalState,
  publicWorkspace,
  publicWorkspaceSession,
  workspaceProvisioning,
} from "../src/shared/portal.ts";
import { sessionSnapshot } from "../src/shared/session.ts";
import { nativeHistoryResponse } from "../src/shared/session-lifecycle.ts";
import { createPortalRuntime } from "./fixtures/portal-runtime.ts";

const password = "correct-horse-battery";

test("invited accounts cannot access other workspaces; revocation closes live streams", {
  timeout: 20_000,
}, async (t) => {
  const runtime = await createPortalRuntime();
  t.after(runtime.close);
  const publicResponse = await fetch(`${runtime.url}/api/portal?schema=2`);
  assert.equal(publicResponse.status, 200);
  assert.equal(publicResponse.headers.get("x-frame-options"), "DENY");
  assert.match(
    publicResponse.headers.get("content-security-policy") ?? "",
    /default-src 'self'.*object-src 'none'.*script-src 'self'/,
  );
  assert.equal(
    publicResponse.headers.get("permissions-policy"),
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  const call = (path: string, cookie?: string, body?: object) =>
    fetch(`${runtime.url}/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined
          ? {}
          : { origin: runtime.url, "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function waitForProvisioning(id: string, cookie: string) {
    let last = workspaceProvisioning.parse({
      state: "provisioning",
      phase: "database",
      progress: 5,
      message: "Creating workspace record",
      error: null,
    });
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const response = await call(`workspaces/${id}/provisioning`, cookie);
      assert.equal(response.status, 200);
      last = workspaceProvisioning.parse(await response.json());
      if (last.state === "ready") return;
      if (last.state === "failed")
        throw new Error(last.error ?? "Provisioning failed.");
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
    }
    throw new Error(
      `Workspace provisioning timed out at ${last.phase} (${last.progress}%).`,
    );
  }
  async function credentials(path: string, body: object) {
    const response = await call(path, undefined, body);
    assert.equal(response.status, 204);
    const header = response.headers.get("set-cookie");
    assert.match(header ?? "", /HttpOnly; SameSite=Strict/);
    const cookie = header?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }
  async function newOwner(admin: string, username: string) {
    const response = await call("admin/invites", admin, { username });
    assert.equal(response.status, 201);
    const { code } = inviteResult.parse(await response.json());
    const cookie = await credentials("invitations/redeem", { code, password });
    assert.equal(
      (await call("invitations/redeem", undefined, { code, password })).status,
      401,
    );
    const state = portalState.parse(
      await (await call("portal", cookie)).json(),
    );
    assert.ok(state.mode === "accounts" && state.account);
    assert.deepEqual(
      state.harnesses.map(({ id }) => id),
      ["omp"],
    );
    const modernState = portalState.parse(
      await (await call("portal?schema=2", cookie)).json(),
    );
    assert.ok(modernState.mode === "accounts");
    assert.deepEqual(
      modernState.harnesses.map(({ id }) => id),
      ["omp", "grok"],
    );
    assert.deepEqual(
      modernState.providers.map(({ apiFormat }) => apiFormat),
      ["openai"],
    );
    assert.ok(
      modernState.models.every(({ apiFormat }) =>
        ["openai", "anthropic"].includes(apiFormat),
      ),
    );
    assert.ok(
      modernState.providers.every(({ apiFormat }) =>
        ["openai", "anthropic"].includes(apiFormat),
      ),
    );
    assert.ok(
      state.harnesses.every(({ capabilities }) =>
        capabilities.includes("files"),
      ),
    );
    assert.equal(state.account.username, username);
    assert.equal(state.workspaces.length, 1);
    assert.equal(state.workspaces[0]?.sessions.length, 1);
    assert.equal(state.workspaces[0]?.autoStop, true);
    const owner = state.account.id;
    const workspace = state.workspaces[0]?.id;
    const session = state.workspaces[0]?.sessions[0]?.id;
    assert.ok(workspace && session);
    const diagnostics = await call("diagnostics", cookie);
    assert.equal(diagnostics.status, 200);
    diagnosticReport.parse(await diagnostics.json());
    const activity = await call("activity", cookie);
    assert.equal(activity.status, 200);
    activityReport.parse(await activity.json());
    return { cookie, owner, workspace, session };
  }

  assert.equal((await call("session")).status, 404);
  assert.equal(
    (await call(`workspaces/${randomUUID()}/sessions/${randomUUID()}/events`))
      .status,
    401,
  );
  assert.equal((await call("manifest.webmanifest")).status, 401);
  const admin = await credentials("invitations/redeem", {
    code: runtime.invitation,
    password,
  });
  const manifest = await call("manifest.webmanifest", admin);
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get("content-type") ?? "", /manifest\+json/);
  assert.deepEqual(await manifest.json(), {
    id: "/",
    name: "webharness",
    short_name: "webharness",
    description: "Browser workspace for coding-agent sessions.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#1b1916",
    theme_color: "#1b1916",
    lang: "en",
    categories: ["developer tools", "productivity"],
    icons: [
      {
        src: "/app-icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any maskable",
      },
    ],
  });
  const first = await newOwner(admin, "first");
  const second = await newOwner(admin, "second");
  const created = await call("workspaces", first.cookie, {
    name: "Named workspace",
    harness: "omp",
  });
  assert.equal(created.status, 202);
  const createdWorkspace = publicWorkspace.parse(await created.json());
  assert.equal(createdWorkspace.name, "Named workspace");
  assert.equal(createdWorkspace.ownerUsername, "first");
  assert.equal(createdWorkspace.harness, "omp");
  assert.equal(createdWorkspace.sessions.length, 1);
  assert.equal(createdWorkspace.autoStop, true);
  await waitForProvisioning(createdWorkspace.id, first.cookie);
  const creationRegistration = runtime.forwarded.findIndex((path) =>
    path.startsWith(`registration:{"id":"${createdWorkspace.id}"`),
  );
  const creationSkillSync = runtime.forwarded.findIndex((path) =>
    path.endsWith(
      `/api/workspaces/${createdWorkspace.id}/custom-skill-install`,
    ),
  );
  assert.ok(creationRegistration >= 0);
  // Preloaded Skills are bundled into the image; a fresh account has no custom
  // archives, so provisioning must not try to install one.
  assert.equal(creationSkillSync, -1);
  assert.equal(
    (await call(`workspaces/${second.workspace}/delete`, first.cookie, {}))
      .status,
    404,
  );
  const grok = await call("workspaces", first.cookie, {
    name: "Grok workspace",
    harness: "grok",
  });
  assert.equal(grok.status, 202);
  const grokWorkspace = publicWorkspace.parse(await grok.json());
  assert.equal(grokWorkspace.harness, "grok");
  await waitForProvisioning(grokWorkspace.id, first.cookie);
  assert.equal(createdWorkspace.sessions[0]?.name, "Session 1");
  assert.equal(createdWorkspace.sessions[0]?.archivedAt, null);
  assert.equal(createdWorkspace.sessions[0]?.folder, "");
  assert.equal(
    (
      await call("workspaces", first.cookie, {
        name: "Unsupported",
        harness: "unsupported",
      })
    ).status,
    400,
  );
  const firstState = portalState.parse(
    await (await call("portal", first.cookie)).json(),
  );
  assert.ok(firstState.mode === "accounts");
  assert.deepEqual(firstState.workspaces.map(({ harness }) => harness).sort(), [
    "omp",
    "omp",
  ]);
  assert.equal(firstState.workspaces.length, 2);
  const autoStop = await call(
    `workspaces/${createdWorkspace.id}/auto-stop`,
    first.cookie,
    { enabled: false },
  );
  assert.equal(autoStop.status, 204);
  const afterAutoStop = portalState.parse(
    await (await call("portal", first.cookie)).json(),
  );
  assert.ok(afterAutoStop.mode === "accounts");
  assert.equal(
    afterAutoStop.workspaces.find(({ id }) => id === createdWorkspace.id)
      ?.autoStop,
    false,
  );
  assert.equal(
    (
      await call(`workspaces/${second.workspace}/auto-stop`, first.cookie, {
        enabled: false,
      })
    ).status,
    404,
  );
  const lifecycleWorkspace = await call("workspaces", first.cookie, {
    name: "Lifecycle workspace",
    harness: "omp",
  });
  assert.equal(lifecycleWorkspace.status, 202);
  const lifecycleId = ((await lifecycleWorkspace.json()) as { id: string }).id;
  await waitForProvisioning(lifecycleId, first.cookie);
  assert.equal(
    (await call(`workspaces/${lifecycleId}/stop`, first.cookie, {})).status,
    204,
  );
  assert.equal(
    (await call(`workspaces/${lifecycleId}/delete`, first.cookie, {})).status,
    204,
  );
  const afterWorkspaceDelete = portalState.parse(
    await (await call("portal?schema=2", first.cookie)).json(),
  );
  assert.ok(afterWorkspaceDelete.mode === "accounts");
  assert.equal(
    afterWorkspaceDelete.workspaces.some(({ id }) => id === lifecycleId),
    false,
  );
  const listed = adminAccounts.parse(
    await (await call("admin/accounts", admin)).json(),
  );
  const firstAccount = listed.find(({ username }) => username === "first");
  assert.ok(firstAccount);
  assert.equal(firstAccount.workspaceCount, 3);
  assert.equal(firstAccount.workspaceLimit, null);
  assert.equal(
    (
      await call(`admin/accounts/${first.owner}/workspace-limit`, admin, {
        workspaceLimit: 3,
      })
    ).status,
    204,
  );
  const blocked = await call("workspaces", first.cookie, {
    name: "Over quota",
    harness: "omp",
  });
  assert.equal(blocked.status, 409);
  const blockedBody = await blocked.json();
  const blockedError =
    blockedBody &&
    typeof blockedBody === "object" &&
    "error" in blockedBody &&
    typeof blockedBody.error === "string"
      ? blockedBody.error
      : "";
  assert.match(blockedError, /limit reached \(3\)/);
  const capped = adminAccounts.parse(
    await (await call("admin/accounts", admin)).json(),
  );
  assert.equal(
    capped.find(({ username }) => username === "first")?.workspaceLimit,
    3,
  );
  assert.equal(
    capped.find(({ username }) => username === "first")?.workspaceCount,
    3,
  );
  assert.equal(
    (
      await call(`admin/accounts/${first.owner}/workspace-limit`, admin, {
        workspaceLimit: 4,
      })
    ).status,
    204,
  );
  const quotaWorkspace = await call("workspaces", first.cookie, {
    name: "Quota workspace",
    harness: "omp",
  });
  assert.equal(quotaWorkspace.status, 202);
  const quotaId = publicWorkspace.parse(await quotaWorkspace.json()).id;
  await waitForProvisioning(quotaId, first.cookie);
  assert.equal(
    (await call(`workspaces/${quotaId}/stop`, first.cookie, {})).status,
    204,
  );
  assert.equal(
    (await call(`workspaces/${quotaId}/delete`, first.cookie, {})).status,
    204,
  );
  assert.equal(
    (
      await call(`admin/accounts/${first.owner}/workspace-limit`, admin, {
        workspaceLimit: null,
      })
    ).status,
    204,
  );
  assert.equal(
    adminAccounts
      .parse(await (await call("admin/accounts", admin)).json())
      .find(({ username }) => username === "first")?.workspaceLimit,
    null,
  );
  const secondState = portalState.parse(
    await (await call("portal", second.cookie)).json(),
  );
  assert.ok(secondState.mode === "accounts");
  assert.equal(secondState.workspaces.length, 1);
  assert.ok(secondState.models.some(({ id }) => id === "fixture/model"));
  const settings = await call("account/settings", second.cookie);
  assert.equal(settings.status, 200);
  const settingsBody = (await settings.json()) as {
    global: { settings: { id: string; value: unknown }[] }[];
  };
  assert.equal(
    settingsBody.global
      .flatMap(({ settings }) => settings)
      .find(({ id }) => id === "approval-mode")?.value,
    "write",
  );
  assert.equal(
    (
      await call("account/settings", second.cookie, {
        harness: null,
        id: "approval-mode",
        value: "yolo",
      })
    ).status,
    204,
  );
  const updatedSettings = (await (
    await call("account/settings", second.cookie)
  ).json()) as typeof settingsBody;
  assert.equal(
    updatedSettings.global
      .flatMap(({ settings }) => settings)
      .find(({ id }) => id === "approval-mode")?.value,
    "yolo",
  );
  const workspaceWithDefaults = await call("workspaces", second.cookie, {
    name: "Workspace with saved defaults",
    harness: "omp",
  });
  assert.equal(workspaceWithDefaults.status, 202);
  const defaultsWorkspace = publicWorkspace.parse(
    await workspaceWithDefaults.json(),
  );
  await waitForProvisioning(defaultsWorkspace.id, second.cookie);
  assert.equal(secondState.providers[0]?.connected, false);
  assert.equal(secondState.account?.credentialsActive, false);
  const connectedResponse = await call("account/providers", second.cookie, {
    providerId: "fixture",
    apiKey: "second-provider-secret",
  });
  assert.equal(connectedResponse.status, 201);
  const connectedState = portalState.parse(
    await (await call("portal", second.cookie)).json(),
  );
  assert.ok(connectedState.mode === "accounts");
  assert.equal(connectedState.providers[0]?.connected, true);
  const configured = await call("account/model", second.cookie, {
    model: "fixture/model",
  });
  assert.equal(configured.status, 200);
  const customProvider = await call("account/custom-providers", second.cookie, {
    id: "local",
    name: "Local provider",
    baseUrl: "http://127.0.0.1:11434/",
    apiFormat: "openai",
    auth: "none",
    apiKey: "",
    models: [
      {
        id: "coder",
        name: "Local coder",
        upstream: "qwen-coder",
        reasoning: true,
        efforts: ["low", "medium", "high"],
        imageInput: true,
        contextWindow: 500_000,
        maxOutputTokens: 128_000,
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
    ],
  });
  assert.equal(customProvider.status, 201);
  const customState = portalState.parse(
    await (await call("portal", second.cookie)).json(),
  );
  assert.ok(customState.mode === "accounts");
  assert.ok(
    customState.providers.some(({ id, custom }) => id === "local" && custom),
  );
  assert.ok(customState.models.some(({ id }) => id === "local/coder"));
  const customModel = customState.models.find(({ id }) => id === "local/coder");
  assert.deepEqual(customModel?.efforts, ["low", "medium", "high"]);
  assert.equal(customModel?.contextWindow, 500_000);
  assert.equal(customModel?.maxOutputTokens, 128_000);
  const resavedProvider = await call(
    "account/custom-providers",
    second.cookie,
    {
      id: "local",
      name: "Local provider",
      baseUrl: "http://127.0.0.1:11434/",
      apiFormat: "openai",
      auth: "none",
      apiKey: "",
      models: customState.models
        .filter(({ providerId }) => providerId === "local")
        .map(
          ({
            id,
            providerId: _providerId,
            apiFormat: _apiFormat,
            custom: _custom,
            ...model
          }) => ({ ...model, id: id.slice("local/".length) }),
        ),
    },
  );
  assert.equal(resavedProvider.status, 201);
  const firstWithoutCustom = portalState.parse(
    await (await call("portal", first.cookie)).json(),
  );
  assert.ok(
    firstWithoutCustom.mode === "accounts" &&
      !firstWithoutCustom.providers.some(({ id }) => id === "local"),
  );
  assert.equal(
    (
      await call(`admin/accounts/${second.owner}/budget`, admin, {
        budgetUsd: 1.5,
      })
    ).status,
    200,
  );
  const configuredState = portalState.parse(
    await (await call("portal", second.cookie)).json(),
  );
  assert.ok(configuredState.mode === "accounts");
  assert.equal(configuredState.account?.model, "fixture/model");
  assert.equal(configuredState.account?.budgetUsd, 1.5);
  assert.equal(configuredState.account?.credentialsActive, true);
  assert.equal(
    (await call(`admin/accounts/${second.owner}/revoke-model`, admin, {}))
      .status,
    204,
  );
  const revokedState = portalState.parse(
    await (await call("portal", second.cookie)).json(),
  );
  assert.ok(revokedState.mode === "accounts");
  assert.equal(revokedState.account?.credentialsActive, false);
  assert.equal((await call("admin/audit", second.cookie)).status, 403);
  const workspace = `workspaces/${first.workspace}`;
  const firstSession = `${workspace}/sessions/${first.session}`;
  const createdSession = await call(`${workspace}/sessions`, first.cookie, {
    name: "Parallel review",
  });
  assert.equal(createdSession.status, 201);
  const secondSession = (await createdSession.json()) as {
    id: string;
    name: string;
    folder: string;
  };
  assert.equal(secondSession.name, "Parallel review");
  assert.equal(secondSession.folder, "");
  assert.notEqual(secondSession.id, first.session);
  const scopedSession = publicWorkspaceSession.parse(
    await (
      await call(`${workspace}/sessions`, first.cookie, {
        name: "Scoped",
        folder: "projects/alpha",
      })
    ).json(),
  );
  assert.equal(scopedSession.folder, "projects/alpha");
  const scopedState = portalState.parse(
    await (await call("portal", first.cookie)).json(),
  );
  assert.ok(scopedState.mode === "accounts");
  assert.equal(
    scopedState.workspaces
      .find(({ id }) => id === first.workspace)
      ?.sessions.find(({ id }) => id === scopedSession.id)?.folder,
    "projects/alpha",
  );
  assert.equal(
    (
      await call(
        `${workspace}/sessions/${scopedSession.id}/delete`,
        first.cookie,
        { native: true },
      )
    ).status,
    204,
  );
  const renamedSession = await call(
    `${workspace}/sessions/${secondSession.id}/rename`,
    first.cookie,
    { name: "Renamed review" },
  );
  assert.equal(renamedSession.status, 200);
  assert.equal((await renamedSession.json()).name, "Renamed review");
  const archivedSession = await call(
    `${workspace}/sessions/${secondSession.id}/archive`,
    first.cookie,
    {},
  );
  assert.equal(archivedSession.status, 200);
  assert.equal(typeof (await archivedSession.json()).archivedAt, "string");
  assert.equal(
    (
      await call(
        `${workspace}/sessions/${secondSession.id}/prompt`,
        first.cookie,
        {
          id: randomUUID(),
          text: "Archived",
        },
      )
    ).status,
    404,
  );
  const restoredSession = await call(
    `${workspace}/sessions/${secondSession.id}/restore`,
    first.cookie,
    {},
  );
  assert.equal(restoredSession.status, 200);
  assert.equal((await restoredSession.json()).archivedAt, null);
  assert.equal(
    (
      await call(`${firstSession}/prompt`, admin, {
        id: randomUUID(),
        text: "Start automatically",
      })
    ).status,
    202,
  );
  const invalidPrompt = await call(`${firstSession}/prompt`, admin, {
    text: "Missing request id",
  });
  assert.equal(invalidPrompt.status, 400);
  assert.deepEqual(await invalidPrompt.json(), {
    error: "Invalid prompt request: id.",
  });
  assert.equal(
    (
      await call(`${workspace}/sessions/${secondSession.id}/prompt`, admin, {
        id: randomUUID(),
        text: "Run in parallel",
      })
    ).status,
    202,
  );
  const history = await call(
    `${workspace}/sessions/${secondSession.id}/history`,
    first.cookie,
    { limit: 10 },
  );
  assert.equal(history.status, 200);
  const historyPage = nativeHistoryResponse.parse(await history.json());
  const liveSession = await call(
    `${workspace}/sessions/${secondSession.id}/session`,
    first.cookie,
  );
  assert.equal(historyPage.total, 501);
  assert.equal(historyPage.nextCursor, 10);
  assert.equal(historyPage.entries[0]?.text, "Oldest stored message");
  assert.match(
    JSON.stringify(sessionSnapshot.parse(await liveSession.json()).entries),
    /Private workspace transcript/,
  );
  const gitStatus = await call(`${workspace}/git-status`, first.cookie, {});
  assert.equal(gitStatus.status, 200);
  assert.equal((await gitStatus.json()).branch, "main");
  assert.equal(
    (await call(`${workspace}/git-status`, second.cookie, {})).status,
    404,
  );
  const deletedSession = await call(
    `${workspace}/sessions/${secondSession.id}/delete`,
    first.cookie,
    { native: true },
  );
  assert.equal(deletedSession.status, 204);
  const afterDelete = portalState.parse(
    await (await call("portal", first.cookie)).json(),
  );
  assert.ok(afterDelete.mode === "accounts");
  assert.equal(
    afterDelete.workspaces
      .find(({ id }) => id === first.workspace)
      ?.sessions.some(({ id }) => id === secondSession.id),
    false,
  );
  const forwarded = runtime.forwarded.length;
  for (const suffix of ["/session", "/events"]) {
    assert.equal(
      (await call(`${firstSession}${suffix}`, second.cookie)).status,
      404,
    );
  }
  assert.equal(
    (
      await call(`${firstSession}/prompt`, second.cookie, {
        id: randomUUID(),
        text: "Not authorized",
      })
    ).status,
    404,
  );
  assert.equal(runtime.forwarded.length, forwarded);
  assert.equal(
    (await call(`workspaces/${first.workspace}/terminals`, second.cookie, {}))
      .status,
    404,
  );

  assert.equal((await call("logout", first.cookie, {})).status, 204);
  const ownerCookie = await credentials("login", {
    username: "first",
    password,
  });
  assert.equal(
    (await call(`${firstSession}/session`, first.cookie)).status,
    401,
  );
  assert.match(
    await (await call(`${firstSession}/session`, admin)).text(),
    /Private workspace transcript/,
  );
  const abortedStream = runtime.openStream(
    `/api/${firstSession}/events`,
    ownerCookie,
  );
  t.after(abortedStream.close);
  assert.match(await abortedStream.opened, /Private workspace transcript/);
  const fileStream = runtime.openStream(
    `/api/workspaces/${first.workspace}/file-events`,
    ownerCookie,
  );
  t.after(fileStream.close);
  assert.match(await fileStream.opened, /connected/);
  runtime.abortStreams("file:");
  assert.deepEqual(await fileStream.closed, {
    aborted: false,
    complete: true,
    error: null,
  });
  runtime.abortStreams("events:");
  assert.deepEqual(await abortedStream.closed, {
    aborted: false,
    complete: true,
    error: null,
  });
  const revokedStream = runtime.openStream(
    `/api/${firstSession}/events`,
    ownerCookie,
  );
  t.after(revokedStream.close);
  assert.match(await revokedStream.opened, /Private workspace transcript/);
  assert.equal(
    (await call(`admin/accounts/${first.owner}/disable`, admin, {})).status,
    204,
  );
  await revokedStream.closed;
  assert.equal(
    (await call(`${firstSession}/session`, ownerCookie)).status,
    401,
  );
  assert.equal(
    (await call("login", undefined, { username: "first", password })).status,
    401,
  );
  assert.equal(
    (await call(`admin/accounts/${first.owner}/enable`, admin, {})).status,
    204,
  );
  const enabledCookie = await credentials("login", {
    username: "first",
    password,
  });
  const enabledState = portalState.parse(
    await (await call("portal", enabledCookie)).json(),
  );
  assert.ok(enabledState.mode === "accounts");
  assert.equal(enabledState.account?.username, "first");
  assert.equal(
    (await call(`admin/accounts/${first.owner}/enable`, admin, {})).status,
    204,
  );
  const originalSession = first.session;
  const deletedLastSession = await call(
    `workspaces/${first.workspace}/sessions/${originalSession}/delete`,
    admin,
    { native: true },
  );
  assert.equal(deletedLastSession.status, 204);
  const afterLastDelete = portalState.parse(
    await (await call("portal?schema=2", admin)).json(),
  );
  assert.ok(afterLastDelete.mode === "accounts");
  const repairedWorkspace = afterLastDelete.workspaces.find(
    ({ id }) => id === first.workspace,
  );
  assert.equal(repairedWorkspace?.sessions.length, 1);
  assert.equal(repairedWorkspace?.sessions[0]?.name, "Session 1");
  assert.equal(repairedWorkspace?.sessions[0]?.archivedAt, null);
  assert.notEqual(repairedWorkspace?.sessions[0]?.id, originalSession);
  const audit = auditEntries.parse(
    await (await call("admin/audit", admin)).json(),
  );
  for (const action of [
    "workspace.prompt",
    "workspace.read",
    "account.disable",
    "account.enable",
    "account.budget.configure",
    "account.model.revoke",
  ]) {
    assert.ok(
      audit.some(
        (entry) =>
          entry.actorUsername === "admin" &&
          entry.action === action &&
          entry.outcome === "success",
      ),
    );
  }
  assert.ok(
    audit.some(
      (entry) =>
        entry.actorUsername === "second" &&
        entry.action === "account.model.configure" &&
        entry.outcome === "success",
    ),
  );
  assert.ok(
    audit.some(
      (entry) =>
        entry.actorUsername === "second" &&
        entry.action === "account.provider.connect" &&
        entry.target === "fixture" &&
        entry.outcome === "success",
    ),
  );
  assert.ok(
    audit.some(
      (entry) =>
        entry.actorUsername === "first" &&
        entry.action === "workspace.create" &&
        entry.outcome === "success",
    ),
  );
  const activeReplacement = repairedWorkspace?.sessions[0]?.id;
  assert.ok(activeReplacement);
  assert.equal(
    (
      await call(
        `workspaces/${first.workspace}/sessions/${activeReplacement}/archive`,
        admin,
        {},
      )
    ).status,
    200,
  );
  const afterArchive = portalState.parse(
    await (await call("portal?schema=2", admin)).json(),
  );
  assert.ok(afterArchive.mode === "accounts");
  const archivedWorkspace = afterArchive.workspaces.find(
    ({ id }) => id === first.workspace,
  );
  assert.equal(archivedWorkspace?.sessions.length, 2);
  assert.equal(
    archivedWorkspace?.sessions.filter(({ archivedAt }) => archivedAt === null)
      .length,
    1,
  );
  assert.notEqual(
    archivedWorkspace?.sessions.find(({ archivedAt }) => archivedAt === null)
      ?.id,
    activeReplacement,
  );
});
