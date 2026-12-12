import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  DockerUnavailableError,
  DockerWorkspaceManager,
  parseDockerConfig,
} from "../src/runtime/docker.ts";
import {
  type WorkspaceRegistrationInput,
  workspaceRegistrationInput,
} from "../src/shared/runtime.ts";

interface LoggedCall {
  args: string[];
}

function createArgs(log: LoggedCall[], name: string): string[] {
  const call = log.find(
    ({ args }) => args[0] === "create" && args.includes(name),
  );
  assert.ok(call, `expected create for ${name}`);
  return call.args;
}

async function fakeDocker(t: TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), `wh-${prefix}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
  const bin = join(root, "docker");
  await writeFile(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 },
  );
  const statePath = join(root, "state.json");
  const logPath = join(root, "docker.log");
  await writeFile(
    statePath,
    JSON.stringify({ containers: {}, volumes: {}, networks: {} }),
  );
  process.env.FAKE_DOCKER_STATE = statePath;
  process.env.FAKE_DOCKER_LOG = logPath;
  t.after(() => {
    delete process.env.FAKE_DOCKER_STATE;
    delete process.env.FAKE_DOCKER_LOG;
  });
  return { bin, statePath, logPath };
}

async function readLog(path: string): Promise<LoggedCall[]> {
  const text = await readFile(path, "utf8");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedCall);
}

test("Docker manager starts a VPN workspace, reuses it, and removes it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-docker-manager-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
  const bin = join(root, "docker");
  await writeFile(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 },
  );
  const statePath = join(root, "state.json");
  const logPath = join(root, "docker.log");
  await writeFile(
    statePath,
    JSON.stringify({ containers: {}, volumes: {}, networks: {} }),
  );
  const environment = {
    ...process.env,
    FAKE_DOCKER_STATE: statePath,
    FAKE_DOCKER_LOG: logPath,
  };
  process.env.FAKE_DOCKER_STATE = statePath;
  process.env.FAKE_DOCKER_LOG = logPath;
  t.after(() => {
    if (environment.FAKE_DOCKER_STATE === undefined)
      delete process.env.FAKE_DOCKER_STATE;
    else process.env.FAKE_DOCKER_STATE = environment.FAKE_DOCKER_STATE;
    if (environment.FAKE_DOCKER_LOG === undefined)
      delete process.env.FAKE_DOCKER_LOG;
    else process.env.FAKE_DOCKER_LOG = environment.FAKE_DOCKER_LOG;
  });
  const id = randomUUID();
  const accountId = randomUUID();
  const workspaceName = `wh-${id}`;
  const sidecarName = `${workspaceName}-vpn`;
  const config = parseDockerConfig({
    WH_DOCKER_BIN: bin,
    WH_CONTAINER_IMAGE: "workspace-test:local",
    WH_IDLE_STOP_MINUTES: "0",
    WH_MODEL_GATEWAY_URL: "http://192.0.2.10:4320",
    WH_GATEWAY_SECRET: "test-secret",
    WH_CONTAINER_VPN_DNS: "10.99.0.53",
    WH_VPN_LAN_SUBNETS: "192.168.0.0/16",
  });
  const manager = new DockerWorkspaceManager(config);
  t.after(() => manager.close());
  const input: WorkspaceRegistrationInput = workspaceRegistrationInput.parse({
    id,
    harness: "omp",
    isolation: "container",
    autoStop: true,
    accountId,
    ports: ["8080:80"],
    vpnEnabled: true,
    vpnConfig: "remote vpn.example 1194\nauth-user-pass\n",
    vpnAuth: "user\npassword",
  });
  await manager.register(input);
  assert.equal(await manager.start(id), "running");
  assert.equal(await manager.status(id), "running");
  const stable = (await readLog(logPath)).length;
  await manager.status(id);
  await manager.status(id);
  assert.equal((await readLog(logPath)).length, stable);
  const log = await readLog(logPath);
  const workspaceCreate = createArgs(log, workspaceName);
  const sidecarCreate = createArgs(log, sidecarName);
  assert.deepEqual(workspaceCreate.slice(0, 2), ["create", "--name"]);
  assert.ok(workspaceCreate.includes(`container:id-wh-${id}-vpn`));
  assert.ok(!workspaceCreate.includes("--publish"));
  assert.ok(workspaceCreate.includes("SYS_PTRACE"));
  assert.ok(!workspaceCreate.includes("NET_ADMIN"));
  assert.ok(workspaceCreate.includes("WH_ISOLATION=container"));
  assert.ok(
    workspaceCreate.some(
      (value) =>
        value.startsWith("WH_MODEL_GATEWAY_KEY=wh_") && value.includes(id),
    ),
  );
  assert.ok(sidecarCreate.includes("--publish"));
  assert.ok(sidecarCreate.includes("8080:80/tcp"));
  assert.ok(sidecarCreate.includes("--cap-add"));
  assert.ok(sidecarCreate.includes("NET_ADMIN"));
  assert.ok(sidecarCreate.includes("--device"));
  assert.ok(sidecarCreate.includes("/dev/net/tun"));
  assert.ok(sidecarCreate.includes("WH_VPN_MODE=on"));
  assert.ok(sidecarCreate.includes("WH_VPN_DNS=10.99.0.53"));
  assert.ok(
    log.some(
      ({ args }) =>
        args[0] === "exec" &&
        args.some((entry) => entry.includes("/etc/resolv.conf")),
    ),
  );
  assert.ok(sidecarCreate.includes(`--entrypoint`));
  assert.ok(
    sidecarCreate.includes("/opt/workspace-harness/src/runner/vpn-ctl.sh"),
  );
  const sidecarId = sidecarCreate[sidecarCreate.indexOf("--name") + 1];
  assert.equal(sidecarId, sidecarName);
  const handle = await manager.requireRunning(id);
  assert.equal(handle.workspaceId, id);
  assert.equal(handle.isolation, "container");
  assert.equal(handle.id, workspaceName);
  await manager.stop(id);
  assert.equal(await manager.status(id), "stopped");
  await manager.start(id);
  const restarted = await readLog(logPath);
  assert.equal(
    restarted.filter(
      ({ args }) => args[0] === "create" && args.includes(workspaceName),
    ).length,
    1,
  );
  await manager.delete(id);
  const state = JSON.parse(await readFile(statePath, "utf8")) as {
    containers: Record<string, unknown>;
    volumes: Record<string, unknown>;
    networks: Record<string, unknown>;
  };
  assert.deepEqual(state.containers, {});
  assert.deepEqual(state.volumes, {});
  assert.deepEqual(state.networks, {});
});

test("Docker manager switches a workspace from bridge to a VPN sidecar", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-docker-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
  const bin = join(root, "docker");
  await writeFile(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 },
  );
  const statePath = join(root, "state.json");
  const logPath = join(root, "docker.log");
  await writeFile(
    statePath,
    JSON.stringify({ containers: {}, volumes: {}, networks: {} }),
  );
  process.env.FAKE_DOCKER_STATE = statePath;
  process.env.FAKE_DOCKER_LOG = logPath;
  t.after(() => {
    delete process.env.FAKE_DOCKER_STATE;
    delete process.env.FAKE_DOCKER_LOG;
  });
  const id = randomUUID();
  const accountId = randomUUID();
  const manager = new DockerWorkspaceManager(
    parseDockerConfig({
      WH_DOCKER_BIN: bin,
      WH_CONTAINER_IMAGE: "workspace-test:local",
      WH_IDLE_STOP_MINUTES: "0",
    }),
  );
  t.after(() => manager.close());
  const base = {
    id,
    harness: "omp" as const,
    isolation: "container" as const,
    autoStop: true,
    accountId,
    ports: ["8080:80"],
    vpnEnabled: false,
    vpnConfig: "",
    vpnAuth: "",
  };
  await manager.register(workspaceRegistrationInput.parse(base));
  await manager.start(id);
  let log = await readLog(logPath);
  assert.equal(
    log.filter(
      ({ args }) => args[0] === "create" && args.includes(`wh-${id}-vpn`),
    ).length,
    0,
  );
  const bridgeCreate = createArgs(log, `wh-${id}`);
  assert.ok(bridgeCreate.includes("--publish"));
  assert.ok(bridgeCreate.includes("8080:80/tcp"));
  await manager.register(
    workspaceRegistrationInput.parse({
      ...base,
      vpnEnabled: true,
      vpnConfig: "",
      vpnAuth: "",
    }),
  );
  await manager.start(id);
  log = await readLog(logPath);
  assert.equal(
    log.filter(({ args }) => args[0] === "create" && args.includes(`wh-${id}`))
      .length,
    2,
  );
  const sidecar = createArgs(log, `wh-${id}-vpn`);
  assert.ok(sidecar.includes("WH_VPN_MODE=off"));
  assert.equal(await manager.status(id), "running");
  const switchedAt = (await readLog(logPath)).length;
  await manager.register(
    workspaceRegistrationInput.parse({ ...base, vpnEnabled: false }),
  );
  await manager.start(id);
  const switchedBack = (await readLog(logPath)).slice(switchedAt);
  const stopIndex = (name: string) =>
    switchedBack.findIndex(
      ({ args }) => args[0] === "stop" && args.includes(name),
    );
  assert.ok(stopIndex(`wh-${id}`) >= 0);
  assert.ok(
    stopIndex(`wh-${id}`) < stopIndex(`wh-${id}-vpn`),
    JSON.stringify(switchedBack.filter(({ args }) => args[0] === "stop")),
  );
  assert.equal(await manager.status(id), "running");
});

test("Docker manager recreates a workspace when device or capability config drifts", async (t) => {
  const { bin, statePath, logPath } = await fakeDocker(t, "docker-drift");
  const id = randomUUID();
  const manager = new DockerWorkspaceManager(
    parseDockerConfig({
      WH_DOCKER_BIN: bin,
      WH_CONTAINER_IMAGE: "workspace-test:local",
      WH_IDLE_STOP_MINUTES: "0",
      WH_CONTAINER_DEVICES: "/dev/null",
    }),
  );
  t.after(() => manager.close());
  await manager.register(
    workspaceRegistrationInput.parse({
      id,
      harness: "omp",
      isolation: "container",
      autoStop: true,
      accountId: randomUUID(),
      ports: [],
      vpnEnabled: false,
      vpnConfig: "",
      vpnAuth: "",
    }),
  );
  await manager.start(id);
  const state = JSON.parse(await readFile(statePath, "utf8")) as {
    containers: Record<
      string,
      {
        HostConfig: {
          Devices: unknown[];
          CapDrop: string[];
          SecurityOpt: string[];
        };
      }
    >;
  };
  const workspace = state.containers[`/wh-${id}`];
  assert.ok(workspace);
  workspace.HostConfig.Devices = [];
  workspace.HostConfig.CapDrop = [];
  workspace.HostConfig.SecurityOpt = [];
  await writeFile(statePath, JSON.stringify(state));
  await manager.start(id);
  const log = await readLog(logPath);
  assert.equal(
    log.filter(({ args }) => args[0] === "create" && args.includes(`wh-${id}`))
      .length,
    2,
  );
});

test("Docker command deadlines release the workspace lock", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-docker-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
  const bin = join(root, "docker");
  await writeFile(
    bin,
    `#!/bin/sh\nif [ "$1" = "version" ]; then sleep 2; fi\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 },
  );
  const statePath = join(root, "state.json");
  const logPath = join(root, "docker.log");
  await writeFile(
    statePath,
    JSON.stringify({ containers: {}, volumes: {}, networks: {} }),
  );
  process.env.FAKE_DOCKER_STATE = statePath;
  process.env.FAKE_DOCKER_LOG = logPath;
  process.env.WH_CONTAINER_COMMAND_TIMEOUT_MS = "200";
  t.after(() => {
    delete process.env.FAKE_DOCKER_STATE;
    delete process.env.FAKE_DOCKER_LOG;
    delete process.env.WH_CONTAINER_COMMAND_TIMEOUT_MS;
  });
  const id = randomUUID();
  const manager = new DockerWorkspaceManager(
    parseDockerConfig({
      WH_DOCKER_BIN: bin,
      WH_CONTAINER_IMAGE: "workspace-test:local",
      WH_IDLE_STOP_MINUTES: "0",
    }),
  );
  t.after(() => manager.close());
  await assert.rejects(manager.start(id), DockerUnavailableError);
  const started = Date.now();
  assert.equal(await manager.status(id), "stopped");
  assert.ok(Date.now() - started < 1_000);
});

test("Docker manager keeps one container for a bare uid", async (t) => {
  const { bin, logPath } = await fakeDocker(t, "docker-user");
  const id = randomUUID();
  const manager = new DockerWorkspaceManager(
    parseDockerConfig({
      WH_DOCKER_BIN: bin,
      WH_CONTAINER_IMAGE: "workspace-test:local",
      WH_IDLE_STOP_MINUTES: "0",
      WH_CONTAINER_USER: "1000",
    }),
  );
  t.after(() => manager.close());
  await manager.register(
    workspaceRegistrationInput.parse({
      id,
      harness: "omp",
      isolation: "container",
      autoStop: true,
      accountId: randomUUID(),
      ports: [],
      vpnEnabled: false,
      vpnConfig: "",
      vpnAuth: "",
    }),
  );
  await manager.start(id);
  await manager.stop(id);
  await manager.start(id);
  assert.equal(await manager.status(id), "running");
  const log = await readLog(logPath);
  assert.equal(
    log.filter(({ args }) => args[0] === "create" && args.includes(`wh-${id}`))
      .length,
    1,
  );
});

test("Docker config treats blank capability and security lists as defaults", () => {
  const config = parseDockerConfig({
    WH_CONTAINER_CAP_ADD: "",
    WH_CONTAINER_SECURITY_OPTS: "",
  });
  assert.ok(config.capAdd.includes("SYS_PTRACE"));
  assert.deepEqual(config.securityOpts, ["no-new-privileges=true"]);
  assert.throws(
    () => parseDockerConfig({ WH_CONTAINER_VPN_DNS: "2001:db8::53" }),
    /IPv4/,
  );
});

test("Docker config rejects capabilities that escape the sidecar", () => {
  assert.throws(
    () => parseDockerConfig({ WH_CONTAINER_CAP_ADD: "NET_ADMIN" }),
    /cannot grant NET_ADMIN or SYS_ADMIN/,
  );
  assert.throws(
    () => parseDockerConfig({ WH_CONTAINER_CAP_ADD: "SYS_ADMIN" }),
    /cannot grant NET_ADMIN or SYS_ADMIN/,
  );
  assert.throws(
    () => parseDockerConfig({ WH_CONTAINER_CAP_ADD: "ALL" }),
    /ALL is not allowed/,
  );
  const defaults = parseDockerConfig({});
  assert.ok(defaults.capAdd.includes("SYS_PTRACE"));
  assert.ok(!defaults.capAdd.includes("NET_ADMIN"));
  assert.ok(defaults.securityOpts.includes("no-new-privileges=true"));
});
