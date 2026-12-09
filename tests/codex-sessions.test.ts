import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** Proxies the Codex fixture, holding its turn/start response until released. */
const delayedServer = String.raw`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { createInterface } from "node:readline";

const child = spawn(
  process.execPath,
  [process.env.CODEX_DELAY_FIXTURE, "app-server"],
  { stdio: ["pipe", "pipe", "inherit"] },
);
child.stdin.on("error", () => undefined);
const triggers = ["turn/start", "thread/compact/start", "review/start"];
const requestIds = new Set();
const held = [];
let buffering = false;
const flush = () => {
  for (const line of held.splice(0)) process.stdout.write(line + "\n");
};
const maybeRelease = () => {
  if (!buffering || !existsSync(process.env.CODEX_DELAY_RELEASE)) return;
  buffering = false;
  flush();
};
const watcher = watch(process.env.CODEX_DELAY_DIR, maybeRelease);
watcher.unref();
createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on("line", (line) => {
    try {
      const message = JSON.parse(line);
      if (message.id !== undefined && triggers.includes(message.method))
        requestIds.add(message.id);
    } catch {}
    child.stdin.write(line + "\n");
  })
  .on("close", () => child.stdin.end());
createInterface({ input: child.stdout, crlfDelay: Infinity }).on(
  "line",
  (line) => {
    if (buffering) {
      held.push(line);
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {}
    if (message && message.id !== undefined && requestIds.delete(message.id)) {
      buffering = true;
      held.push(line);
      maybeRelease();
      return;
    }
    process.stdout.write(line + "\n");
  },
);
child.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGTERM", () => {
  child.kill("SIGTERM");
  process.exit(0);
});
`;

async function delayedSession(root: string, id: string) {
  const release = join(root, "release");
  const command = join(root, "delayed-app-server.mjs");
  await writeFile(command, delayedServer, { mode: 0o755 });
  const session = new CodexSession({
    cwd: root,
    command,
    stateFile: join(root, `${id}.session`),
    codexHome: join(root, "codex-home"),
    model: "fixture/model",
    models: ["fixture/model"],
    environment: {
      ...process.env,
      CODEX_DELAY_FIXTURE: fixture,
      CODEX_DELAY_DIR: root,
      CODEX_DELAY_RELEASE: release,
    },
  });
  return { session, release };
}

function attachments(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}-${index}.txt`,
    mime: "text/plain",
    data: Buffer.alloc(64 * 1024, index + 1).toString("base64"),
  }));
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
    efforts: {
      "fixture/model": ["low", "medium", "high"],
      "fixture/second": ["low", "high"],
    },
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
  const effortOption = first
    .snapshot()
    .configOptions.find(({ id }) => id === "effort");
  assert.equal(effortOption?.type, "select");
  assert.equal(effortOption?.currentValue, "high");
  assert.deepEqual(
    effortOption?.type === "select"
      ? effortOption.options.map(({ value }) => value)
      : [],
    ["low", "medium", "high"],
  );
  assert.equal(await first.configure({ id: "effort", value: "low" }), true);
  assert.equal(
    first.snapshot().configOptions.find(({ id }) => id === "effort")
      ?.currentValue,
    "low",
  );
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
    first.snapshot().configOptions.find(({ id }) => id === "effort")
      ?.currentValue,
    "low",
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
  assert.equal(await second.stop(), true);
  assert.equal(second.busy, false);
  assert.equal(second.snapshot().status, "ready");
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

test("an unreadable state file fails the start without rejecting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = new CodexSession({
    cwd: root,
    command: fixture,
    stateFile: root,
    codexHome: join(root, "codex-home"),
    model: "fixture/model",
    models: ["fixture/model"],
    environment: { ...process.env },
  });
  t.after(() => session.close());
  assert.equal(await session.start(), false);
});

test("stop fails while a prompt is still pending", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { session, release } = await delayedSession(root, "pending");
  t.after(() => session.close());
  assert.equal(await session.start(), true);
  const pending = session.prompt({
    id: randomUUID(),
    text: "hello",
    files: [],
  });
  await waitFor(
    () =>
      session.snapshot().status === "running" &&
      session.snapshot().turnId === null,
    "pending prompt",
  );
  assert.equal(await session.stop(), false);
  assert.equal(session.snapshot().status, "running");
  await writeFile(release, "");
  assert.equal(await pending, "accepted");
  await waitFor(() => session.snapshot().permission !== null, "approval");
  assert.equal(await session.stop(), true);
  assert.equal(session.busy, false);
});

test("a late command failure cannot touch a new generation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { session } = await delayedSession(root, "command");
  t.after(() => session.close());
  assert.equal(await session.start(), true);
  const pending = session.prompt({
    id: randomUUID(),
    text: "/compact",
    files: [],
  });
  await waitFor(
    () =>
      session.snapshot().status === "running" &&
      session.snapshot().turnId === null,
    "pending command",
  );
  session.close();
  assert.equal(await pending, "unavailable");
  assert.equal(session.busy, false);
  assert.equal(session.snapshot().status, "interrupted");
  assert.equal(session.snapshot().notice, "The runner stopped.");
});

test("a prompt that loses the busy race removes its attachments", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { session, release } = await delayedSession(root, "busy");
  t.after(() => session.close());
  assert.equal(await session.start(), true);
  const slowFiles = attachments("slow", 4);
  const fastFiles = attachments("fast", 1);
  const slow = session.prompt({
    id: randomUUID(),
    text: "slow",
    files: slowFiles,
  });
  const fast = session.prompt({
    id: randomUUID(),
    text: "fast",
    files: fastFiles,
  });
  let loser: "slow" | "fast" | null = null;
  void slow.then((result) => {
    if (result === "busy") loser = "slow";
  });
  void fast.then((result) => {
    if (result === "busy") loser = "fast";
  });
  await waitFor(() => loser !== null, "busy admission");
  await writeFile(release, "");
  assert.equal(await (loser === "slow" ? fast : slow), "accepted");
  const remaining = await readdir(join(root, ".uploads"));
  const rejectedNames = (loser === "slow" ? slowFiles : fastFiles).map(
    ({ name }) => name,
  );
  const acceptedNames = (loser === "slow" ? fastFiles : slowFiles).map(
    ({ name }) => name,
  );
  for (const name of rejectedNames)
    assert.ok(!remaining.includes(name), `${name} should be removed`);
  for (const name of acceptedNames)
    assert.ok(remaining.includes(name), `${name} should remain`);
});
