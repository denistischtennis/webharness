import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { SessionSnapshot } from "../src/shared/session.ts";
import { conversationNotification } from "../src/web/notifications.ts";

const turnId = randomUUID();
const permissionId = randomUUID();
const snapshot = (value: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  workspace: "workspace",
  status: "ready",
  turnId: null,
  entries: [],
  permission: null,
  notice: null,
  capabilities: { steer: true },
  configOptions: [],
  commands: [],
  tasks: [],
  subagents: [],
  usage: null,
  turn: null,
  usageTurns: [],
  ...value,
});

test("notifies only hidden opted-in tabs when a turn finishes", () => {
  const running = snapshot({ status: "running", turnId });
  const ready = snapshot();
  assert.deepEqual(
    conversationNotification(running, ready, "Project Alpha", true, "hidden"),
    {
      title: "Turn finished",
      body: "A turn finished in Project Alpha.",
    },
  );
  assert.equal(
    conversationNotification(running, ready, "Project Alpha", true, "visible"),
    null,
  );
  assert.equal(
    conversationNotification(running, ready, "Project Alpha", false, "hidden"),
    null,
  );
});

test("notifies once when approval becomes pending without exposing prompt data", () => {
  const running = snapshot({ status: "running", turnId });
  const approval = snapshot({
    status: "awaiting_permission",
    turnId,
    permission: {
      id: permissionId,
      title: "Sensitive command and prompt data",
      options: [],
    },
  });
  const notification = conversationNotification(
    running,
    approval,
    "Private project",
    true,
    "hidden",
  );
  assert.deepEqual(notification, {
    title: "Approval required",
    body: "Private project needs your approval.",
  });
  assert.equal(
    conversationNotification(
      approval,
      approval,
      "Private project",
      true,
      "hidden",
    ),
    null,
  );
});
