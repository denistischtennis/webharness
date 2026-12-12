import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  ConflictError,
  type WorkspaceHandle,
  type WorkspaceRuntime,
} from "../src/runtime/backend.ts";
import { RoutingWorkspaceRuntime } from "../src/runtime/routing.ts";
import type { WorkspaceIsolation } from "../src/shared/portal.ts";
import type {
  RuntimeDiagnostic,
  WorkspaceRegistrationInput,
} from "../src/shared/runtime.ts";

interface Stub extends WorkspaceRuntime {
  readonly calls: string[];
}

function stub(label: string, isolation: WorkspaceIsolation): Stub {
  const calls: string[] = [];
  const entry: Stub = {
    calls,
    async status(id) {
      calls.push(`status:${id}`);
      return "stopped";
    },
    async diagnostic(): Promise<RuntimeDiagnostic> {
      return {
        status: "stopped",
        runner: "stopped",
        image: null,
        baseImage: `sha256:${"a".repeat(64)}`,
        harness: "omp",
      };
    },
    async start(id) {
      calls.push(`start:${id}`);
      return "running";
    },
    async waitUntilReady(id) {
      calls.push(`ready:${id}`);
    },
    async waitUntilRunnerReady(id) {
      calls.push(`runner-ready:${id}`);
    },
    async stop(id) {
      calls.push(`stop:${id}`);
      return "stopped";
    },
    async delete(id) {
      calls.push(`delete:${id}`);
    },
    async requireRunning(id): Promise<WorkspaceHandle> {
      return { id: `${label}-${id}`, workspaceId: id, isolation };
    },
    async runnerBusy() {
      return false;
    },
    async execCapture(handle, argv) {
      calls.push(`exec:${handle.id}:${argv.join(",")}`);
      return { code: 0, stdout: Buffer.from(label) };
    },
    execStream(): ChildProcess {
      throw new Error("not used");
    },
    async register(input) {
      calls.push(`register:${input.id}`);
    },
    setAutoStop(id) {
      calls.push(`auto-stop:${id}`);
    },
    touch(id) {
      calls.push(`touch:${id}`);
    },
    connect() {
      return () => undefined;
    },
    async sweepIdle() {
      return [];
    },
    close() {
      calls.push("close");
    },
    async verify() {
      calls.push("verify");
    },
  };
  return entry;
}

function registration(
  id: string,
  isolation: WorkspaceIsolation,
): WorkspaceRegistrationInput {
  return {
    id,
    harness: "omp",
    isolation,
    autoStop: true,
    accountId: randomUUID(),
    ports: [],
    vpnEnabled: false,
    vpnConfig: "",
    vpnAuth: "",
  };
}

test("routing sends each workspace to its registered backend", async () => {
  const sandboxes = stub("sbx", "sandbox");
  const containers = stub("docker", "container");
  const runtime = new RoutingWorkspaceRuntime(sandboxes, containers);
  const sandboxId = randomUUID();
  const containerId = randomUUID();
  await runtime.register(registration(sandboxId, "sandbox"));
  await runtime.register(registration(containerId, "container"));
  assert.deepEqual(sandboxes.calls, [`register:${sandboxId}`]);
  assert.deepEqual(containers.calls, [`register:${containerId}`]);

  assert.equal(await runtime.start(sandboxId), "running");
  assert.equal(await runtime.start(containerId), "running");
  assert.deepEqual(sandboxes.calls, [
    `register:${sandboxId}`,
    `start:${sandboxId}`,
  ]);
  assert.deepEqual(containers.calls, [
    `register:${containerId}`,
    `start:${containerId}`,
  ]);

  const handle = await runtime.requireRunning(containerId);
  const result = await runtime.execCapture(handle, ["echo"]);
  assert.equal(result.stdout.toString(), "docker");
  assert.deepEqual(containers.calls, [
    `register:${containerId}`,
    `start:${containerId}`,
    `exec:docker-${containerId}:echo`,
  ]);

  await assert.rejects(
    runtime.start(randomUUID()),
    (error: unknown) =>
      error instanceof ConflictError &&
      error.message === "Workspace is not registered.",
  );
  await runtime.status(randomUUID());
  assert.equal(sandboxes.calls.at(-1)?.startsWith("status:"), true);
  await runtime.delete(sandboxId);
  await assert.rejects(runtime.start(sandboxId), ConflictError);
  const unregistered = randomUUID();
  await runtime.delete(unregistered);
  assert.deepEqual(sandboxes.calls.slice(-2), [
    `delete:${sandboxId}`,
    `delete:${unregistered}`,
  ]);
  assert.deepEqual(containers.calls.slice(-1), [`delete:${unregistered}`]);
  runtime.close();
  assert.equal(sandboxes.calls.at(-1), "close");
  assert.equal(containers.calls.at(-1), "close");
});
