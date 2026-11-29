import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CodexSession } from "../src/runner/codex-session.ts";

const fixture = fileURLToPath(
  new URL("./fixtures/codex-app-server.ts", import.meta.url),
);

async function waitFor(
  read: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (read()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

test("Codex sessions isolate approvals, persist threads, and hydrate native history", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = (id: string) => ({
    cwd: root,
    command: fixture,
    stateFile: join(root, `${id}.session`),
    codexHome: join(root, "codex-home"),
    model: "fixture/model",
    models: ["fixture/model", "fixture/second"],
    environment: { ...process.env },
  });
  const first = new CodexSession(options("first"));
  const second = new CodexSession(options("second"));
  t.after(() => {
    first.close();
    second.close();
  });
  assert.equal(await first.start(), true);
  assert.equal(await second.start(), true);
  const modelOption = first
    .snapshot()
    .configOptions.find(({ id }) => id === "model");
  assert.equal(modelOption?.type, "select");
  assert.deepEqual(modelOption?.type === "select" ? modelOption.options : [], [
    { value: "fixture/model", name: "fixture/model" },
    { value: "fixture/second", name: "fixture/second" },
  ]);
  assert.deepEqual(first.snapshot().commands, [
    {
      name: "compact",
      description: "Summarize the conversation to free context space.",
      inputHint: null,
      category: "Codex",
    },
    {
      name: "review",
      description: "Review staged, unstaged, and untracked changes.",
      inputHint: null,
      category: "Codex",
    },
  ]);
  assert.equal(
    await first.configure({ id: "model", value: "fixture/second" }),
    true,
  );
  assert.equal(
    first.snapshot().configOptions.find(({ id }) => id === "model")
      ?.currentValue,
    "fixture/second",
  );
  assert.equal(
    await first.prompt({ id: randomUUID(), text: "first", files: [] }),
    "accepted",
  );
  assert.equal(
    await second.prompt({ id: randomUUID(), text: "second", files: [] }),
    "accepted",
  );
  await waitFor(
    () => Boolean(first.snapshot().permission && second.snapshot().permission),
    "parallel approvals",
  );
  assert.equal(first.snapshot().notice, "Fixture warning");
  assert.deepEqual(first.snapshot().tasks, [
    {
      id: "task-0",
      content: "Inspect the fixture",
      status: "completed",
      priority: null,
      phase: null,
      agentId: null,
      dependsOn: [],
      blockedBy: null,
    },
    {
      id: "task-1",
      content: "Finish the turn",
      status: "in_progress",
      priority: null,
      phase: null,
      agentId: null,
      dependsOn: [],
      blockedBy: null,
    },
  ]);
  assert.deepEqual(first.snapshot().subagents, [
    {
      id: "subagent-thread",
      agent: "Codex agent",
      task: "Inspect the Codex adapter",
      status: "running",
      parentId: first.nativeSessionId,
      currentTool: "spawnAgent",
      currentStep: null,
      completionPercent: null,
      recentTools: ["spawnAgent"],
      output: null,
      error: null,
      model: null,
      tokens: null,
      contextTokens: null,
      contextWindow: null,
      cost: null,
      durationMs: null,
      controls: {
        cancel: false,
        steer: false,
        retry: false,
        priority: false,
      },
    },
  ]);
  const firstApproval = first.snapshot().permission;
  const secondApproval = second.snapshot().permission;
  assert.ok(firstApproval && secondApproval);
  assert.equal(first.reply({ id: firstApproval.id, optionId: "accept" }), true);
  await waitFor(() => first.snapshot().status === "ready", "first completion");
  assert.equal(second.snapshot().status, "awaiting_permission");
  assert.equal(
    second.reply({ id: secondApproval.id, optionId: "decline" }),
    true,
  );
  await waitFor(
    () => second.snapshot().status === "ready",
    "second completion",
  );
  assert.ok(
    first
      .snapshot()
      .entries.some(
        (entry) => entry.kind === "assistant" && entry.text.endsWith(":accept"),
      ),
  );
  assert.equal(
    first.snapshot().entries.filter((entry) => entry.kind === "user").length,
    1,
  );
  assert.ok(
    second
      .snapshot()
      .entries.some(
        (entry) =>
          entry.kind === "assistant" && entry.text.endsWith(":decline"),
      ),
  );
  assert.equal(
    await first.prompt({ id: randomUUID(), text: "/compact", files: [] }),
    "accepted",
  );
  await waitFor(() => first.snapshot().status === "ready", "Codex compaction");
  assert.equal(
    await first.prompt({ id: randomUUID(), text: "/review", files: [] }),
    "accepted",
  );
  await waitFor(() => first.snapshot().status === "ready", "Codex review");
  assert.match(
    await readFile(join(options("first").codexHome, "commands.log"), "utf8"),
    /:compact\n.*:review\n/s,
  );
  assert.ok(
    first
      .snapshot()
      .entries.some(
        (entry) =>
          entry.kind === "assistant" &&
          entry.text === "Fixture review complete",
      ),
  );
  const history = await first.history({ cursor: 0, limit: 50 });
  assert.ok(history?.entries.some((entry) => entry.kind === "user"));
  assert.ok(history?.entries.some((entry) => entry.kind === "assistant"));
  const threadId = (await readFile(options("first").stateFile, "utf8")).trim();
  first.close();
  const resumed = new CodexSession(options("first"));
  t.after(() => resumed.close());
  assert.equal(await resumed.start(), true);
  assert.equal(resumed.nativeSessionId, threadId);
  assert.equal(
    resumed.snapshot().configOptions.find(({ id }) => id === "model")
      ?.currentValue,
    "fixture/second",
  );
  assert.ok(
    resumed
      .snapshot()
      .entries.some(
        (entry) =>
          entry.kind === "assistant" && entry.text.startsWith("stored:"),
      ),
  );
});
