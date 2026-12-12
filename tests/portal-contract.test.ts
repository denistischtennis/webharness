import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createWorkspaceInput, portalState } from "../src/shared/portal.ts";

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
