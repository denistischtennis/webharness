import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sessionSnapshot } from "../src/shared/session.ts";

const agent = fileURLToPath(
  new URL("./fixtures/acp-agent.ts", import.meta.url),
);
const runnerEntry = fileURLToPath(
  new URL("../src/runner/main.ts", import.meta.url),
);

function call(socketPath: string, path: string, body?: object) {
  const response = Promise.withResolvers<{ status: number; body: string }>();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const upstream = request(
    {
      socketPath,
      path,
      method: payload === undefined ? "GET" : "POST",
      headers:
        payload === undefined
          ? undefined
          : {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            },
    },
    async (incoming) => {
      let text = "";
      for await (const chunk of incoming) text += String(chunk);
      response.resolve({ status: incoming.statusCode ?? 0, body: text });
    },
  );
  upstream.once("error", response.reject);
  upstream.end(payload);
  return response.promise;
}

async function startRunner(
  t: TestContext,
  options: { turnStallMs?: number } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-turn-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  const runner = spawn(process.execPath, [runnerEntry], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      WH_STATE_DIR: state,
      WH_WORKSPACE: root,
      WH_OMP_BIN: agent,
      WH_FIXTURE_TOOL_DELAY_MS: "2000",
      ...(options.turnStallMs
        ? { WH_TURN_STALL_MS: `${options.turnStallMs}` }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  let output = "";
  const ready = Promise.withResolvers<void>();
  runner.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("private socket.")) ready.resolve();
  });
  runner.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  runner.once("exit", (code) =>
    ready.reject(new Error(`runner exited ${code}: ${output}`)),
  );
  await ready.promise;

  const session = randomUUID();
  const snapshot = async () => {
    const response = await call(socket, `/api/sessions/${session}/session`);
    assert.equal(response.status, 200, response.body);
    return sessionSnapshot.parse(JSON.parse(response.body));
  };
  for (let attempt = 0; attempt < 1000; attempt++) {
    if ((await snapshot()).status === "ready")
      return { session, socket, snapshot };
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`session did not become ready: ${output}`);
}

test("runner keeps independent persisted sessions active in one workspace", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-sessions-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  const runner = spawn(process.execPath, [runnerEntry], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      WH_STATE_DIR: state,
      WH_WORKSPACE: root,
      WH_OMP_BIN: agent,
      WH_FIXTURE_TOOL_DELAY_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  let output = "";
  const ready = Promise.withResolvers<void>();
  runner.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("private socket.")) ready.resolve();
  });
  runner.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  runner.once("exit", (code) =>
    ready.reject(new Error(`runner exited ${code}: ${output}`)),
  );
  await ready.promise;

  const first = randomUUID();
  const second = randomUUID();
  const snapshots = await Promise.all(
    [first, second].map(async (id) => {
      for (let attempt = 0; attempt < 1000; attempt++) {
        const response = await call(socket, `/api/sessions/${id}/session`);
        assert.equal(response.status, 200);
        const snapshot = sessionSnapshot.parse(JSON.parse(response.body));
        if (snapshot.status === "ready" && snapshot.commands.length)
          return snapshot;
        if (snapshot.notice && !snapshot.notice.startsWith("Connecting"))
          throw new Error(`${snapshot.notice}: ${output}`);
        // The runner exposes no readiness event; yield while its ACP handshake progresses.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error(`session ${id} did not become ready: ${output}`);
    }),
  );
  assert.ok(
    snapshots.every(
      ({ status, capabilities }) => status === "ready" && capabilities.steer,
    ),
  );
  assert.deepEqual(snapshots[0]?.commands, [
    {
      name: "review",
      description: "Review project state",
      inputHint: "[scope]",
      category: "Prompts",
    },
    {
      name: "compact",
      description: "Compact session context",
      inputHint: null,
      category: "Commands",
    },
    {
      name: "skill:pdf",
      description: "Work with PDF files",
      inputHint: null,
      category: "Skills",
    },
  ]);

  const firstTurn = randomUUID();
  const secondTurn = randomUUID();
  const [firstPrompt, secondPrompt] = await Promise.all([
    call(socket, `/api/sessions/${first}/prompt`, {
      id: firstTurn,
      text: "first",
      files: [],
    }),
    call(socket, `/api/sessions/${second}/prompt`, {
      id: secondTurn,
      text: "second",
      files: [],
    }),
  ]);
  assert.equal(firstPrompt.status, 202);
  assert.equal(secondPrompt.status, 202);
  const [steered, queued] = await Promise.all([
    call(socket, `/api/sessions/${first}/steer`, {
      id: randomUUID(),
      text: "use the smaller scope",
      files: [],
      queue: "steering",
    }),
    call(socket, `/api/sessions/${second}/steer`, {
      id: randomUUID(),
      text: "check this after the turn",
      files: [],
      queue: "followUp",
    }),
  ]);
  assert.equal(steered.status, 202);
  assert.equal(queued.status, 202);
  const stopped = await call(socket, `/api/sessions/${first}/stop`, {});
  assert.equal(stopped.status, 204, stopped.body);
  const stoppedSnapshot = await call(socket, `/api/sessions/${first}/session`);
  assert.equal(stoppedSnapshot.status, 200);
  assert.equal(
    sessionSnapshot.parse(JSON.parse(stoppedSnapshot.body)).status,
    "ready",
  );
  const mappings = (await readdir(state)).filter((name) =>
    name.endsWith(".session"),
  );
  assert.equal(mappings.length, 2);
  assert.ok(mappings.some((name) => name.endsWith(`${first}.session`)));
  assert.ok(mappings.some((name) => name.endsWith(`${second}.session`)));
  const deleted = await call(socket, `/api/sessions/${second}/delete`, {
    native: true,
  });
  assert.equal(deleted.status, 204, deleted.body);
  const remaining = (await readdir(state)).filter((name) =>
    name.endsWith(".session"),
  );
  assert.equal(remaining.length, 1);
  assert.ok(remaining[0]?.endsWith(`${first}.session`));
});

test("runner registers session folders and creates workspace directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-folders-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  await mkdir(join(root, "sub"));
  await mkdir(join(root, "other"));
  const runner = spawn(process.execPath, [runnerEntry], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      WH_STATE_DIR: state,
      WH_WORKSPACE: root,
      WH_OMP_BIN: agent,
      WH_FIXTURE_TOOL_DELAY_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  let output = "";
  const ready = Promise.withResolvers<void>();
  runner.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("private socket.")) ready.resolve();
  });
  runner.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  runner.once("exit", (code) =>
    ready.reject(new Error(`runner exited ${code}: ${output}`)),
  );
  await ready.promise;

  const scoped = randomUUID();
  const created = await call(socket, `/api/sessions/${scoped}/create`, {
    folder: "sub",
  });
  assert.equal(created.status, 201, created.body);
  assert.deepEqual(JSON.parse(created.body), { folder: "sub" });
  const live = await call(socket, `/api/sessions/${scoped}/session`);
  assert.equal(live.status, 200, live.body);
  assert.equal(sessionSnapshot.parse(JSON.parse(live.body)).workspace, "sub");
  const missing = await call(socket, `/api/sessions/${scoped}/create`, {
    folder: "missing",
  });
  assert.equal(missing.status, 403, missing.body);
  const repeat = await call(socket, `/api/sessions/${scoped}/create`, {
    folder: "sub",
  });
  assert.equal(repeat.status, 201, repeat.body);
  const conflict = await call(socket, `/api/sessions/${scoped}/create`, {
    folder: "other",
  });
  assert.equal(conflict.status, 409, conflict.body);
  const nested = await call(socket, "/api/mkdir", { path: "sub/nested" });
  assert.equal(nested.status, 201, nested.body);
  assert.deepEqual(JSON.parse(nested.body), { path: "sub/nested" });
  const empty = await call(socket, "/api/mkdir", { path: "" });
  assert.equal(empty.status, 400, empty.body);
});

test("runner uploads workspace files, overwriting regular files only", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-upload-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  await mkdir(join(root, "sub"));
  await writeFile(join(root, "notes.txt"), "original\n");
  await symlink(join(root, "notes.txt"), join(root, "link.txt"));
  const runner = spawn(process.execPath, [runnerEntry], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      WH_STATE_DIR: state,
      WH_WORKSPACE: root,
      WH_OMP_BIN: agent,
      WH_FIXTURE_TOOL_DELAY_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const exited = once(runner, "exit");
      runner.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  let output = "";
  const ready = Promise.withResolvers<void>();
  runner.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.includes("private socket.")) ready.resolve();
  });
  runner.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  runner.once("exit", (code) =>
    ready.reject(new Error(`runner exited ${code}: ${output}`)),
  );
  await ready.promise;

  const uploaded = await call(socket, "/api/upload", {
    path: "notes.txt",
    content: Buffer.from("first\n").toString("base64"),
  });
  assert.equal(uploaded.status, 200, uploaded.body);
  assert.deepEqual(JSON.parse(uploaded.body), { path: "notes.txt" });
  assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "first\n");
  const replaced = await call(socket, "/api/upload", {
    path: "notes.txt",
    content: Buffer.from("second\n").toString("base64"),
  });
  assert.equal(replaced.status, 200, replaced.body);
  assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "second\n");
  const nested = await call(socket, "/api/upload", {
    path: "sub/note.txt",
    content: Buffer.from("nested\n").toString("base64"),
  });
  assert.equal(nested.status, 200, nested.body);
  const missingParent = await call(socket, "/api/upload", {
    path: "missing/note.txt",
    content: Buffer.from("orphan\n").toString("base64"),
  });
  assert.equal(missingParent.status, 403, missingParent.body);
  const escaped = await call(socket, "/api/upload", {
    path: "../escape.txt",
    content: Buffer.from("escape\n").toString("base64"),
  });
  assert.equal(escaped.status, 400, escaped.body);
  const ontoFolder = await call(socket, "/api/upload", {
    path: "sub",
    content: Buffer.from("folder\n").toString("base64"),
  });
  assert.equal(ontoFolder.status, 409, ontoFolder.body);
  assert.match(ontoFolder.body, /A folder exists at that path\./);
  const ontoSymlink = await call(socket, "/api/upload", {
    path: "link.txt",
    content: Buffer.from("through\n").toString("base64"),
  });
  assert.equal(ontoSymlink.status, 409, ontoSymlink.body);
  assert.match(ontoSymlink.body, /A symlink already exists at that path\./);
  const chunkStart = await call(socket, "/api/upload", {
    path: "big.txt",
    content: Buffer.from("alpha").toString("base64"),
    offset: 0,
    eof: false,
  });
  assert.equal(chunkStart.status, 200, chunkStart.body);
  const chunkNext = await call(socket, "/api/upload", {
    path: "big.txt",
    content: Buffer.from("-bravo").toString("base64"),
    offset: 5,
    eof: true,
  });
  assert.equal(chunkNext.status, 200, chunkNext.body);
  assert.equal(await readFile(join(root, "big.txt"), "utf8"), "alpha-bravo");
  const badOffset = await call(socket, "/api/upload", {
    path: "big.txt",
    content: Buffer.from("-x").toString("base64"),
    offset: 99,
    eof: true,
  });
  assert.equal(badOffset.status, 409, badOffset.body);
});

test("runner resubmits steering when the agent reports an expired turn", async (t) => {
  const runner = await startRunner(t);
  const prompt = await call(
    runner.socket,
    `/api/sessions/${runner.session}/prompt`,
    {
      id: randomUUID(),
      text: "steer-expired",
      files: [],
    },
  );
  assert.equal(prompt.status, 202);
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await runner.snapshot()).turnId) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const steered = await call(
    runner.socket,
    `/api/sessions/${runner.session}/steer`,
    {
      id: randomUUID(),
      text: "after the turn",
      files: [],
      queue: "steering",
    },
  );
  assert.equal(steered.status, 202, steered.body);
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await runner.snapshot();
    if (
      state.status === "ready" &&
      state.entries.some(
        (entry) => entry.kind === "user" && entry.text === "after the turn",
      )
    ) {
      // The first prompt answers late; it must not settle the new turn.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const settled = await runner.snapshot();
      assert.equal(settled.status, "ready");
      assert.equal(
        settled.entries.filter(
          (entry) => entry.kind === "user" && entry.text === "after the turn",
        ).length,
        1,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("the steering message was not resubmitted as a prompt");
});

test("runner closes a stalled turn instead of waiting forever", async (t) => {
  const runner = await startRunner(t, { turnStallMs: 300 });
  const prompt = await call(
    runner.socket,
    `/api/sessions/${runner.session}/prompt`,
    {
      id: randomUUID(),
      text: "stall",
      files: [],
    },
  );
  assert.equal(prompt.status, 202);
  let state = await runner.snapshot();
  for (
    let attempt = 0;
    attempt < 100 && state.status === "running";
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = await runner.snapshot();
  }
  assert.notEqual(state.status, "running");
  assert.match(state.notice ?? "", /stopped responding/);
  assert.ok(
    state.entries.some(
      (entry) => entry.kind === "assistant" && entry.text === "still working",
    ),
    "the streamed chunk must survive the watchdog",
  );
  const next = await call(
    runner.socket,
    `/api/sessions/${runner.session}/prompt`,
    {
      id: randomUUID(),
      text: "ping",
      files: [],
    },
  );
  assert.equal(next.status, 202);
});
