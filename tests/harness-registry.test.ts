import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeSession } from "../src/runner/claude-session.ts";
import { CodexSession } from "../src/runner/codex-session.ts";
import { runnerHarnessRegistry } from "../src/runner/harness-registry.ts";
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

test("prepares the omp gateway agent and creates a session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-omp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prepared = await runnerHarnessRegistry.omp({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {},
    mcpServers: [],
    gatewayUrl: "http://127.0.0.1:4320",
    gatewayKey: "gateway-key",
  });
  assert.equal(prepared.id, "omp");
  assert.match(
    await readFile(join(dir, "state", "gateway-agent", "models.yml"), "utf8"),
    /http:\/\/127\.0\.0\.1:4320\/model-gateway\/v1/,
  );
  const session = prepared.createSession(join(dir, "omp.state"));
  assert.ok(session instanceof Session);
  assert.equal(session.snapshot().status, "interrupted");
  session.close();
});

test("uses the native Codex home and model list", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-codex-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "codex-home");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "config.toml"), 'model = "native-model"\n');
  const prepared = await runnerHarnessRegistry.codex({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {
      WH_CODEX_HOME: home,
      WH_CODEX_MODELS: "first-model, second-model",
    },
    mcpServers: [],
  });
  assert.equal(prepared.id, "codex");
  assert.ok(
    prepared.createSession(join(dir, "thread")) instanceof CodexSession,
  );
  assert.deepEqual(await prepared.readSettings(), { groups: [] });
  assert.equal(prepared.writeSetting, undefined);
});

test("prepares Codex through the gateway model catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-codex-gateway-"));
  const catalog = await gateway(200, {
    data: [
      { id: "codex-first" },
      { id: "" },
      { id: 7 },
      { id: "codex-second" },
    ],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await runnerHarnessRegistry.codex({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {},
    mcpServers: [],
    gatewayUrl: catalog.url,
    gatewayKey: "gateway-key",
  });
  assert.equal(prepared.id, "codex");
  const config = await readFile(
    join(dir, "state", "codex-home", "config.toml"),
    "utf8",
  );
  assert.match(config, /^model = "codex-first"$/m);
  assert.match(
    config,
    new RegExp(`^base_url = "${catalog.url}/model-gateway/v1"$`, "m"),
  );
  assert.match(config, /^env_key = "WH_MODEL_GATEWAY_KEY"$/m);
  assert.equal(
    (await stat(join(dir, "state", "codex-home", "config.toml"))).mode & 0o777,
    0o600,
  );
  assert.deepEqual(catalog.requests, [
    `GET /model-gateway/v1/models Bearer gateway-key`,
  ]);
  assert.ok(
    prepared.createSession(join(dir, "thread")) instanceof CodexSession,
  );
});

test("rejects incomplete Codex gateway configuration and catalogs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-codex-errors-"));
  const unavailable = await gateway(503, {});
  const empty = await gateway(200, { data: [] });
  t.after(async () => {
    await unavailable.close();
    await empty.close();
    await rm(dir, { recursive: true, force: true });
  });
  const context = {
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {},
    mcpServers: [],
  };
  await assert.rejects(
    runnerHarnessRegistry.codex({
      ...context,
      gatewayUrl: unavailable.url,
      gatewayKey: "",
    }),
    /requires the model gateway/,
  );
  await assert.rejects(
    runnerHarnessRegistry.codex({
      ...context,
      gatewayUrl: unavailable.url,
      gatewayKey: "gateway-key",
    }),
    /Codex model catalog is unavailable/,
  );
  await assert.rejects(
    runnerHarnessRegistry.codex({
      ...context,
      gatewayUrl: empty.url,
      gatewayKey: "gateway-key",
    }),
    /Codex requires an account model/,
  );
});

test("uses the native Claude config and creates a session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-claude-native-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await runnerHarnessRegistry.claude({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {
      WH_CLAUDE_CONFIG_DIR: join(dir, "claude-home"),
      WH_CLAUDE_MODEL: "native-claude",
      WH_CLAUDE_MODELS: "first-claude, second-claude",
    },
    mcpServers: [],
  });
  assert.equal(prepared.id, "claude");
  const session = prepared.createSession(join(dir, "claude.state"));
  assert.ok(session instanceof ClaudeSession);
  const model = session
    .snapshot()
    .configOptions.find((option) => option.id === "model");
  assert.equal(model?.currentValue, "native-claude");
  assert.deepEqual(
    model?.type === "select" ? model.options.map(({ value }) => value) : [],
    ["native-claude", "first-claude", "second-claude"],
  );
  assert.equal(process.env.CLAUDE_CONFIG_DIR, join(dir, "claude-home"));
});

test("prepares Claude through the gateway model catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-claude-gateway-"));
  const catalog = await gateway(200, {
    data: [{ id: "claude-first" }, { id: "claude-second" }],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await runnerHarnessRegistry.claude({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {},
    mcpServers: [],
    gatewayUrl: catalog.url,
    gatewayKey: "gateway-key",
  });
  assert.equal(prepared.id, "claude");
  const session = prepared.createSession(join(dir, "claude.state"));
  assert.ok(session instanceof ClaudeSession);
  const snapshot = session.snapshot();
  const model = snapshot.configOptions.find((option) => option.id === "model");
  assert.equal(model?.currentValue, "claude-first");
  assert.deepEqual(
    model?.type === "select" ? model.options.map(({ value }) => value) : [],
    ["claude-first", "claude-second"],
  );
  assert.equal(
    (await stat(join(dir, "state", "claude-home"))).mode & 0o777,
    0o700,
  );
  assert.deepEqual(catalog.requests, [
    `GET /model-gateway/v1/models Bearer gateway-key`,
  ]);
});

test("rejects incomplete Claude gateway configuration and catalogs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-claude-errors-"));
  const unavailable = await gateway(500, {});
  const empty = await gateway(200, { data: [] });
  t.after(async () => {
    await unavailable.close();
    await empty.close();
    await rm(dir, { recursive: true, force: true });
  });
  const context = {
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {},
    mcpServers: [],
  };
  await assert.rejects(
    runnerHarnessRegistry.claude({
      ...context,
      gatewayUrl: unavailable.url,
      gatewayKey: "",
    }),
    /requires the model gateway/,
  );
  await assert.rejects(
    runnerHarnessRegistry.claude({
      ...context,
      gatewayUrl: unavailable.url,
      gatewayKey: "gateway-key",
    }),
    /Claude Code model catalog is unavailable/,
  );
  await assert.rejects(
    runnerHarnessRegistry.claude({
      ...context,
      gatewayUrl: empty.url,
      gatewayKey: "gateway-key",
    }),
    /Claude Code requires an Anthropic Messages model/,
  );
});

test("prepares Grok through the gateway model catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-grok-gateway-"));
  const catalog = await gateway(200, {
    data: [{ id: "grok-first", context_length: 128000 }, { id: "grok-second" }],
  });
  t.after(async () => {
    await catalog.close();
    await rm(dir, { recursive: true, force: true });
  });
  const prepared = await runnerHarnessRegistry.grok({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {
      HTTP_PROXY: "http://proxy.invalid",
      WH_MODEL_GATEWAY_KEY: "gateway-key",
    },
    mcpServers: [],
    gatewayUrl: catalog.url,
    gatewayKey: "gateway-key",
  });
  assert.equal(prepared.id, "grok");
  assert.equal(prepared.version, "1.0.106");
  const settings = await prepared.readSettings();
  assert.equal(settings.groups[0]?.id, "AI Model Defaults");
  assert.deepEqual(settings.groups[0]?.settings, [
    {
      id: "reasoning",
      label: "Reasoning",
      description:
        "Default effort level for thinking-capable models. A model without it uses the closest supported level.",
      scope: "global",
      type: "select",
      value: "auto",
      options: [
        { value: "auto", label: "auto" },
        { value: "off", label: "Off" },
        { value: "minimal", label: "minimal" },
        { value: "low", label: "low" },
        { value: "medium", label: "medium" },
        { value: "high", label: "high" },
        { value: "xhigh", label: "xhigh" },
        { value: "max", label: "max" },
      ],
    },
  ]);
  assert.equal(
    await prepared.writeSetting?.({ id: "reasoning", value: "xhigh" }),
    true,
  );
  assert.equal(
    (await prepared.readSettings()).groups[0]?.settings[0]?.value,
    "xhigh",
  );
  assert.equal(
    await prepared.writeSetting?.({ id: "reasoning", value: "bogus" }),
    false,
  );
  assert.ok(prepared.createSession(join(dir, "grok.state")) instanceof Session);
  const config = await readFile(
    join(dir, "state", "grok-home", "config.toml"),
    "utf8",
  );
  assert.match(config, /^default = "grok-first"$/m);
  assert.match(config, /^context_window = 128000$/m);
  assert.equal(
    (await stat(join(dir, "state", "grok-home"))).mode & 0o777,
    0o700,
  );
  assert.deepEqual(catalog.requests, [
    "GET /model-gateway/v1/models Bearer gateway-key",
  ]);
  await assert.rejects(
    runnerHarnessRegistry.grok({
      cwd: dir,
      stateDir: join(dir, "missing-key"),
      environment: {},
      mcpServers: [],
      gatewayUrl: catalog.url,
    }),
    /requires the model gateway/,
  );
});

test("uses the native Grok home without a gateway", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-harness-grok-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "grok-home");
  const prepared = await runnerHarnessRegistry.grok({
    cwd: dir,
    stateDir: join(dir, "state"),
    environment: {
      WH_GROK_HOME: home,
      WH_GROK_BIN: "/usr/local/bin/grok",
      HTTP_PROXY: "http://proxy.invalid",
    },
    mcpServers: [],
  });
  assert.equal(prepared.id, "grok");
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.ok(prepared.createSession(join(dir, "grok.state")) instanceof Session);
});
