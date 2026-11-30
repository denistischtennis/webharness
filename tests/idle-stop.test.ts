import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseRuntimeConfig } from "../src/runtime/config.ts";
import { WorkspaceManager } from "../src/runtime/lifecycle.ts";

const baseEnv = {
  WH_RUNTIME_SOCKET: "/tmp/wh-test.sock",
  WH_WORKSPACE_IMAGE: `sha256:${"0".repeat(64)}`,
};

test("WH_IDLE_STOP_MINUTES defaults to 30 and zero disables idle stop", () => {
  assert.equal(parseRuntimeConfig({ ...baseEnv }).idleStopMs, 30 * 60_000);
  assert.equal(
    parseRuntimeConfig({ ...baseEnv, WH_IDLE_STOP_MINUTES: "0" }).idleStopMs,
    0,
  );
});

test("idle sweep stops only expired idle workspaces, never busy or connected ones", async () => {
  const manager = new WorkspaceManager({
    ...parseRuntimeConfig(baseEnv),
    idleStopMs: 1_000,
  });
  manager.close();
  const idle = randomUUID();
  const busy = randomUUID();
  const connected = randomUUID();
  const stopped: string[] = [];
  manager.runnerBusy = async (id: string) => id === busy;
  manager.stop = async (id: string) => {
    stopped.push(id);
    return "stopped" as const;
  };

  manager.touch(idle);
  manager.touch(busy);
  const disconnect = manager.connect(connected);
  const passive = randomUUID();
  const disconnectPassive = manager.connect(passive, "passive");

  assert.deepEqual(await manager.sweepIdle(Date.now()), []);
  assert.deepEqual(await manager.sweepIdle(Date.now() + 1_001), [
    idle,
    passive,
  ]);
  assert.deepEqual(await manager.sweepIdle(Date.now() + 2_001), []);

  disconnect();
  disconnectPassive();
  assert.deepEqual(await manager.sweepIdle(Date.now() + 3_002), [connected]);

  const persistent = randomUUID();
  manager.setAutoStop(persistent, false);
  manager.touch(persistent);
  assert.deepEqual(await manager.sweepIdle(Date.now() + 86_400_000), []);
  manager.setAutoStop(persistent, true);
  assert.deepEqual(await manager.sweepIdle(Date.now() + 86_400_001), [
    persistent,
  ]);
});

test("a disabled policy never sweeps", async () => {
  const manager = new WorkspaceManager({
    ...parseRuntimeConfig({ ...baseEnv, WH_IDLE_STOP_MINUTES: "0" }),
    idleStopMs: 0,
  });
  manager.close();
  manager.runnerBusy = async () => false;
  manager.stop = async () => {
    throw new Error("stop must not be called when idle stop is disabled.");
  };
  manager.touch(randomUUID());
  assert.deepEqual(await manager.sweepIdle(Date.now() + 86_400_000), []);
});
