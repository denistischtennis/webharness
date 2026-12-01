import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sessionSnapshot } from "../src/shared/session.ts";

const agent = fileURLToPath(
  new URL("./fixtures/acp-agent.ts", import.meta.url),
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

test("runner keeps independent persisted sessions active in one workspace", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-sessions-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  const runner = spawn(process.execPath, ["src/runner/main.ts"], {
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
