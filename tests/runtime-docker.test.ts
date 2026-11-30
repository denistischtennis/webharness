import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runtimeWorkspace } from "../src/shared/portal.ts";
import { sessionSnapshot } from "../src/shared/session.ts";

const run = promisify(execFile);
const docker = (...args: string[]) =>
  run("docker", args, { timeout: 600_000, maxBuffer: 4 * 1024 * 1024 });

test("Docker runtime streams through omp and preserves a workspace across replacement", {
  skip: process.env.WH_DOCKER_TEST !== "1",
  timeout: 900_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-docker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const accountId = randomUUID();
  const network = `wh-test-${id}`;
  const provider = `${network}-provider`;
  const container = `wh-${id}`;
  const volume = `${container}-data`;
  const base = `workspace-harness:test-${id}`;
  const derivative = `${base}-fixture`;
  const socket = join(root, "runtime.sock");
  const route = `/api/workspaces/${id}`;
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  const sessionRoute = (sessionId: string) => `/sessions/${sessionId}`;
  t.after(async () => {
    for (const args of [
      ["rm", "-f", container, provider],
      ["volume", "rm", volume],
      ["network", "rm", network],
      ["image", "rm", derivative, base],
    ])
      await docker(...args).catch(() => undefined);
  });
  await docker("build", "-t", base, ".");
  await copyFile("tests/fixtures/provider.ts", join(root, "provider.ts"));
  await writeFile(
    join(root, "models.yml"),
    "providers:\n  fixture:\n    baseUrl: http://fixture-provider:8731/v1\n    api: openai-completions\n    auth: none\n    models:\n      - id: test\n",
  );
  await writeFile(
    join(root, "config.yml"),
    "modelRoles:\n  default: fixture/test\n",
  );
  await writeFile(
    join(root, "Dockerfile"),
    `FROM ${base}\nCOPY --chown=node:node models.yml config.yml /home/node/.omp/agent/\nCOPY provider.ts /opt/workspace-harness/provider.ts\n`,
  );
  await docker("build", "-t", derivative, root);
  const image = (
    await docker("image", "inspect", "--format", "{{.Id}}", derivative)
  ).stdout.trim();
  await docker("network", "create", "--internal", network);
  await docker(
    "run",
    "-d",
    "--name",
    provider,
    "--network",
    network,
    "--network-alias",
    "fixture-provider",
    "--entrypoint",
    "node",
    image,
    "--input-type=module",
    "-e",
    'import { testProvider } from "file:///opt/workspace-harness/provider.ts"; await testProvider({ host: "0.0.0.0", port: 8731 });',
  );

  const runtime = spawn(process.execPath, ["src/runtime/main.ts"], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      WH_RUNTIME_SOCKET: socket,
      WH_WORKSPACE_IMAGE: image,
      WH_NETWORK: network,
      WH_IDLE_STOP_MINUTES: "0.05",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  runtime.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    errors += chunk;
  });
  t.after(async () => {
    if (runtime.exitCode !== null || runtime.signalCode !== null) return;
    const exited = once(runtime, "exit");
    runtime.kill();
    await exited;
  });

  function open(path: string, body?: object) {
    const open = Promise.withResolvers<IncomingMessage>();
    const data = body === undefined ? undefined : JSON.stringify(body);
    const upstream = request(
      {
        socketPath: socket,
        path: path.startsWith("/api/") ? path : `${route}${path}`,
        method: data === undefined ? "GET" : "POST",
        ...(data === undefined
          ? {}
          : {
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(data),
              },
            }),
        signal: AbortSignal.timeout(45_000),
      },
      open.resolve,
    );
    upstream.once("error", open.reject);
    upstream.end(data);
    return open.promise;
  }
  async function call(path: string, body?: object) {
    const res = await open(path, body);
    let output = "";
    for await (const chunk of res) output += String(chunk);
    return { status: res.statusCode, output };
  }
  async function until<T>(
    read: () => Promise<T | undefined>,
    description: string,
  ): Promise<T> {
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== undefined) return value;
      if (runtime.exitCode !== null) break;
      await delay(200);
    }
    throw new Error(`Timed out waiting for ${description}. ${errors}`);
  }
  async function ready(sessionId: string) {
    return until(async () => {
      const result = await call(`${sessionRoute(sessionId)}/session`);
      if (result.status !== 200) return;
      const snapshot = sessionSnapshot.parse(JSON.parse(result.output));
      if (snapshot.status === "ready") return snapshot;
    }, `omp session ${sessionId}`);
  }

  await until(async () => {
    const response = await call("").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
    });
    if (response) {
      assert.equal(response.status, 200, response.output);
      assert.equal(
        runtimeWorkspace.parse(JSON.parse(response.output)).status,
        "stopped",
      );
      return true;
    }
  }, "runtime socket");
  assert.equal(
    (
      await call("/api/workspaces/register", {
        id,
        harness: "omp",
        autoStop: true,
        accountId,
        imageId: null,
      })
    ).status,
    204,
  );
  const stoppedSession = randomUUID();
  const stoppedRead = await call(`${sessionRoute(stoppedSession)}/session`);
  assert.equal(stoppedRead.status, 200, stoppedRead.output);
  assert.equal(
    sessionSnapshot.parse(JSON.parse(stoppedRead.output)).status,
    "ready",
  );
  await call("/stop", {});
  const stoppedStream = await call(`${sessionRoute(firstSession)}/events`);
  assert.equal(stoppedStream.status, 409, stoppedStream.output);
  assert.equal(
    (
      await call(`${sessionRoute(firstSession)}/prompt`, {
        id: randomUUID(),
        text: "start check",
      })
    ).status,
    202,
  );
  await ready(firstSession);
  const stream = await open(`${sessionRoute(firstSession)}/events`);
  t.after(() => {
    stream.destroy();
  });
  assert.equal(stream.statusCode, 200);
  assert.match(stream.headers["content-type"] ?? "", /^text\/event-stream/);
  const secondStream = await open(`${sessionRoute(secondSession)}/events`);
  t.after(() => secondStream.destroy());
  assert.equal(secondStream.statusCode, 200);
  assert.equal(
    (
      await call(`${sessionRoute(secondSession)}/prompt`, {
        id: randomUUID(),
        text: "parallel check",
      })
    ).status,
    202,
  );
  const secondReady = await ready(secondSession);
  assert.ok(
    secondReady.entries.some(
      (entry) =>
        entry.kind === "assistant" && entry.text.includes("Hello from "),
    ),
  );
  // Opening the event stream starts the stopped workspace before the first prompt.
  assert.equal(
    (
      await call(`${sessionRoute(firstSession)}/prompt`, {
        id: randomUUID(),
        text: "approval check",
      })
    ).status,
    202,
  );
  let frames = "";
  let foundApproval = false;
  for await (const chunk of stream) {
    frames += String(chunk);
    for (
      let boundary = frames.indexOf("\n\n");
      boundary !== -1;
      boundary = frames.indexOf("\n\n")
    ) {
      const frame = frames.slice(0, boundary);
      frames = frames.slice(boundary + 2);
      if (!frame.startsWith("data: ")) continue;
      const snapshot = sessionSnapshot.parse(JSON.parse(frame.slice(6)));
      const approval = snapshot.permission;
      if (!approval) continue;
      const option = approval.options.find(
        (entry) => entry.kind === "allow_once",
      );
      assert.ok(option);
      assert.equal(
        (
          await call(`${sessionRoute(firstSession)}/permission`, {
            id: approval.id,
            optionId: option.id,
          })
        ).status,
        204,
      );
      foundApproval = true;
      break;
    }
    if (foundApproval) break;
  }
  assert.ok(foundApproval);
  assert.ok(
    (await ready(firstSession)).entries.some(
      (entry) =>
        entry.kind === "assistant" &&
        entry.text.includes("approval decision was received"),
    ),
  );
  stream.destroy();
  await docker("stop", container);
  await docker("rm", container);
  assert.equal(
    (
      await call(`${sessionRoute(firstSession)}/prompt`, {
        id: randomUUID(),
        text: "restore check",
      })
    ).status,
    202,
  );
  const restored = await ready(firstSession);
  assert.ok(
    restored.entries.some(
      (entry) =>
        entry.kind === "assistant" &&
        entry.text.includes("approval decision was received"),
    ),
  );
  assert.equal(
    (
      await docker(
        "exec",
        container,
        "node",
        "-p",
        'require("node:fs").readFileSync("approval.txt", "utf8")',
      )
    ).stdout.trim(),
    "approved",
  );
  await until(async () => {
    const status = runtimeWorkspace.parse(JSON.parse((await call("")).output));
    if (status.status === "stopped") return true;
  }, "idle shutdown with a passive event stream open");
});
