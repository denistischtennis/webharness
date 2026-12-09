import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  deleteGrokSession,
  grokEnvironment,
  grokSettings,
  prepareGrokHome,
  writeGrokSetting,
} from "../src/runner/grok-config.ts";
import { Session } from "../src/runner/session.ts";

async function gateway(
  status: number,
  payload: unknown,
): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    requests.push(
      `${request.method} ${request.url} ${request.headers.authorization ?? ""}`,
    );
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

test("writes Grok gateway models with catalog metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-grok-config-"));
  const catalog = await gateway(200, {
    data: [
      {
        id: "local/primary",
        context_length: 128000,
        efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "local/primary",
        context_length: 128000,
        efforts: ["low", "medium", "high", "xhigh"],
      },
      { id: "airouter/large", context_length: 200000, efforts: ["high"] },
      { id: "", context_length: 100 },
      { id: 7 },
    ],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await prepareGrokHome(dir, catalog.url, "gateway-key", {
    HTTP_PROXY: "http://proxy.invalid:8080",
    NO_PROXY: "*",
    KEEP: "yes",
    WH_MODEL_GATEWAY_KEY: "gateway-key",
  });
  assert.equal(prepared.home, join(dir, "grok-home"));
  assert.equal(prepared.model, "local/primary");
  assert.deepEqual(prepared.models, ["local/primary", "airouter/large"]);
  assert.equal(prepared.environment.GROK_HOME, prepared.home);
  assert.equal(prepared.environment.KEEP, "yes");
  assert.equal(prepared.environment.WH_MODEL_GATEWAY_KEY, "gateway-key");
  assert.equal(prepared.environment.HTTP_PROXY, undefined);
  assert.equal(prepared.environment.NO_PROXY, undefined);
  assert.equal(prepared.environment.GROK_TITLE_REFRESH, "false");
  assert.equal(prepared.environment.GROK_TURN_SUMMARY, "false");
  assert.equal(prepared.environment.GROK_TELEMETRY_ENABLED, "0");
  const configPath = join(prepared.home, "config.toml");
  const config = await readFile(configPath, "utf8");
  assert.match(config, /^\[models\]$/m);
  assert.match(config, /^default = "local\/primary"$/m);
  assert.match(
    config,
    /^allowed_models = \["local\/primary", "airouter\/large"\]$/m,
  );
  assert.match(config, /^\[model\."local\/primary"\]$/m);
  assert.match(config, /^context_window = 128000$/m);
  assert.match(config, /^\[model\."airouter\/large"\]$/m);
  assert.match(
    config,
    new RegExp(`^base_url = "${catalog.url}/model-gateway/v1"$`, "m"),
  );
  assert.match(config, /^env_key = "WH_MODEL_GATEWAY_KEY"$/m);
  assert.match(config, /^api_backend = "chat_completions"$/m);
  assert.match(config, /^reasoning_efforts = \[$/m);
  assert.match(config, /^ {2}\{ value = "low", label = "low" \},$/m);
  assert.match(
    config,
    /^ {2}\{ value = "medium", label = "medium", default = true \},$/m,
  );
  assert.match(config, /^ {2}\{ value = "xhigh", label = "xhigh" \}$/m);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.deepEqual(catalog.requests, [
    "GET /model-gateway/v1/models Bearer gateway-key",
  ]);
});

test("keeps the account default reasoning effort across Grok restarts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-grok-effort-"));
  const catalog = await gateway(200, {
    data: [
      {
        id: "local/primary",
        efforts: ["high", "xhigh"],
      },
    ],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await prepareGrokHome(dir, catalog.url, "gateway-key", {});
  const configPath = join(prepared.home, "config.toml");
  assert.match(
    await readFile(configPath, "utf8"),
    /^ {2}\{ value = "high", label = "high", default = true \},$/m,
  );
  await prepared.setDefaultEffort("xhigh");
  assert.equal(await prepared.readDefaultEffort(), "xhigh");
  const config = await readFile(configPath, "utf8");
  assert.match(config, /^ {2}\{ value = "high", label = "high" \},$/m);
  assert.match(
    config,
    /^ {2}\{ value = "xhigh", label = "xhigh", default = true \}$/m,
  );
  assert.equal(
    (await stat(join(prepared.home, "default-effort"))).mode & 0o777,
    0o600,
  );
  const restarted = await prepareGrokHome(dir, catalog.url, "gateway-key", {});
  assert.equal(await restarted.readDefaultEffort(), "xhigh");
  assert.match(
    await readFile(join(restarted.home, "config.toml"), "utf8"),
    /value = "xhigh", label = "xhigh", default = true/m,
  );
});

test("clamps the account default to the closest declared effort", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-grok-clamp-"));
  const catalog = await gateway(200, {
    data: [
      { id: "local/halogen", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "airouter/high-only", efforts: ["high", "xhigh"] },
    ],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await prepareGrokHome(dir, catalog.url, "gateway-key", {});
  await prepared.setDefaultEffort("max");
  const config = await readFile(join(prepared.home, "config.toml"), "utf8");
  assert.equal(
    config.match(/default = true/g)?.length,
    2,
    "every Grok model marks one default effort",
  );
  assert.doesNotMatch(
    config,
    /value = "medium", label = "medium", default = true/,
  );
  assert.equal(
    config.match(/value = "xhigh", label = "xhigh", default = true/g)?.length,
    2,
    "max clamps down to xhigh on models that top out at xhigh",
  );
  await prepared.setDefaultEffort("low");
  const clampedUp = await readFile(join(prepared.home, "config.toml"), "utf8");
  assert.match(clampedUp, /value = "low", label = "low", default = true/);
  assert.match(clampedUp, /value = "high", label = "high", default = true/);
  assert.equal(await prepared.readDefaultEffort(), "low");
});

test("rejects unavailable and empty Grok catalogs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-grok-errors-"));
  const unavailable = await gateway(503, {});
  const empty = await gateway(200, { data: [] });
  t.after(async () => {
    await unavailable.close();
    await empty.close();
    await rm(dir, { recursive: true, force: true });
  });
  await assert.rejects(
    prepareGrokHome(dir, unavailable.url, "gateway-key", {}),
    /Grok model catalog is unavailable/,
  );
  await assert.rejects(
    prepareGrokHome(dir, empty.url, "gateway-key", {}),
    /Grok requires an account model/,
  );
});

test("Grok sessions use ACP agent stdio and delete native history", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-grok-session-"));
  const argsFile = join(root, "args.json");
  const stateFile = join(root, "grok.state");
  const home = join(root, "grok-home");
  const agent = fileURLToPath(
    new URL("./fixtures/acp-agent.ts", import.meta.url),
  );
  const session = new Session({
    cwd: root,
    command: process.execPath,
    commandArgs: [agent, "agent", "stdio"],
    agentName: "Grok",
    stateFile,
    mcpServers: [],
    environment: {
      ...process.env,
      WH_ACP_ARGS_FILE: argsFile,
      WH_ACP_NO_DELETE: "1",
    },
    deleteMethod: "x.ai/session/delete",
    deleteFallback: (sessionId) => deleteGrokSession(home, sessionId),
    commandCategories: async () => new Map<string, string>(),
  });
  t.after(async () => {
    session.close();
    await rm(root, { recursive: true, force: true });
  });
  void session.start();
  const deadline = Date.now() + 10_000;
  while (!session.ready && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    session.ready,
    true,
    session.snapshot().notice ?? "Grok session did not start",
  );
  assert.deepEqual(JSON.parse(await readFile(argsFile, "utf8")), [
    "agent",
    "stdio",
  ]);
  const nativeSessionId = session.nativeSessionId;
  assert.ok(nativeSessionId);
  const sessionDir = join(home, "sessions", "%2Ftmp", nativeSessionId);
  await mkdir(sessionDir, { recursive: true });
  assert.equal(await session.deleteNative(true), true);
  await assert.rejects(stat(sessionDir), { code: "ENOENT" });
  await assert.rejects(readFile(stateFile, "utf8"), { code: "ENOENT" });
});

test("Grok environment removes every proxy variable", () => {
  const environment = grokEnvironment("/tmp/grok-home", {
    HTTP_PROXY: "http://proxy",
    HTTPS_PROXY: "http://proxy",
    ALL_PROXY: "socks5://proxy",
    NO_PROXY: "*",
    http_proxy: "http://proxy",
    https_proxy: "http://proxy",
    all_proxy: "socks5://proxy",
    no_proxy: "*",
    KEEP: "yes",
  });
  assert.deepEqual(environment, {
    KEEP: "yes",
    GROK_HOME: "/tmp/grok-home",
    GROK_TITLE_REFRESH: "false",
    GROK_TURN_SUMMARY: "false",
    GROK_TELEMETRY_ENABLED: "0",
  });
});

test("persists and renders the Grok approval mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-grok-approval-"));
  const catalog = await gateway(200, {
    data: [{ id: "local/primary", efforts: [] }],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await prepareGrokHome(dir, catalog.url, "gateway-key", {});
  assert.equal(await prepared.readApprovalMode(), "ask");
  assert.match(
    await readFile(join(prepared.home, "config.toml"), "utf8"),
    /^\[ui\]$/m,
  );
  assert.match(
    await readFile(join(prepared.home, "config.toml"), "utf8"),
    /^permission_mode = "ask"$/m,
  );
  assert.equal(
    await writeGrokSetting(prepared, {
      id: "approval-mode",
      value: "always-approve",
    }),
    true,
  );
  assert.equal(await prepared.readApprovalMode(), "always-approve");
  assert.equal(
    (await stat(join(prepared.home, "approval-mode"))).mode & 0o777,
    0o600,
  );
  assert.match(
    await readFile(join(prepared.home, "config.toml"), "utf8"),
    /^permission_mode = "always-approve"$/m,
  );
  assert.equal(
    await writeGrokSetting(prepared, { id: "approval-mode", value: "bogus" }),
    false,
  );
  assert.equal(
    await writeGrokSetting(prepared, { id: "unknown", value: "ask" }),
    false,
  );
  const restarted = await prepareGrokHome(dir, catalog.url, "gateway-key", {});
  assert.equal(await restarted.readApprovalMode(), "always-approve");
  const group = grokSettings(
    await restarted.readDefaultEffort(),
    await restarted.readApprovalMode(),
  ).groups.find(({ id }) => id === "Tool Safety & Approvals");
  assert.equal(group?.settings[0]?.value, "always-approve");
});
