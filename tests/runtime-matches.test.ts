import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContainerInspect } from "../src/runtime/docker.ts";
import { matchesConfig } from "../src/runtime/lifecycle.ts";

const imageId = "a".repeat(64);
const sidecarId = "b".repeat(64);
const accountId = "c".repeat(64);
const caps = ["CHOWN", "KILL", "NET_RAW"];

function check(networkMode: string, expectedNetwork: string): Promise<boolean> {
  const container: ContainerInspect = {
    Id: sidecarId,
    Name: "/wh-test-vpn",
    Config: {
      Image: `sha256:${imageId}`,
      User: "10000:600",
      Labels: { "wh.harness": "omp", "wh.account": accountId },
    },
    HostConfig: {
      NetworkMode: networkMode,
      CapAdd: caps,
      Binds: ["wh-test-data:/home/node"],
    },
    NetworkSettings: {},
  };
  return matchesConfig(
    container,
    "/usr/bin/false",
    imageId,
    expectedNetwork,
    "omp",
    accountId,
    caps,
    [],
    "10000:600",
    ["wh-test-data:/home/node"],
    [],
  );
}

test("matchesConfig accepts the engine-normalized container:<id> mode", async () => {
  assert.equal(
    await check(`container:${sidecarId}`, `container:${sidecarId}`),
    true,
  );
});

test("matchesConfig rejects a stale container:<other-id> expectation", async () => {
  // Engines normalize `--network container:<name>` to the full id; comparing
  // against anything else used to force a recreate on every start.
  assert.equal(await check(`container:${sidecarId}`, "container:other"), false);
});

test("matchesConfig compares plain bridge and none modes via HostConfig", async () => {
  assert.equal(await check("bridge", "bridge"), true);
  assert.equal(await check("wh-other-net", "bridge"), false);
  assert.equal(await check("none", "none"), true);
});
