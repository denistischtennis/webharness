import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  assert.equal(settings.groups[0]?.id, "Reasoning Defaults");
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
