import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { taskDashboard } from "../src/shared/session.ts";

const runnerEntry = fileURLToPath(
  new URL("../src/runner/main.ts", import.meta.url),
);
const fixtureAgent = fileURLToPath(
  new URL("./fixtures/acp-agent.ts", import.meta.url),
);

type Response = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};

function call(
  socketPath: string,
  path: string,
  body?: object,
): Promise<Response> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const incoming = request(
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
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response)
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      },
    );
    incoming.once("error", reject);
    incoming.end(payload);
  });
}

function waitForStream(
  socketPath: string,
  path: string,
  needle: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    let timer: NodeJS.Timeout | undefined;
    const incoming = request({ socketPath, path }, (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        text += chunk;
        if (text.includes(needle)) {
          clearTimeout(timer);
          incoming.destroy();
          resolve(text);
        }
      });
      response.once("end", () => {
        if (!text.includes(needle)) reject(new Error(`stream ended: ${text}`));
      });
    });
    incoming.once("error", reject);
    timer = setTimeout(() => {
      incoming.destroy();
      reject(new Error(`stream did not contain ${needle}: ${text}`));
    }, 5_000);
    timer.unref();
    incoming.end();
  });
}

async function startFixture() {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-routes-"));
  const state = join(root, "state");
  const socket = join(state, "runner.sock");
  const bin = join(root, "bin");
  const buildStarted = join(bin, "build-started");
  const buildRelease = join(bin, "build-release");
  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      scripts: { test: "true", typecheck: "true", build: "true" },
    }),
  );
  await writeFile(join(root, "text.txt"), "hello workspace\n");
  await writeFile(join(root, "binary.dat"), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(root, "image.png"), Buffer.from("not-a-real-png"));
  await writeFile(join(root, "large.txt"), "x".repeat(300 * 1024));
  const corepack = join(bin, "corepack");
  await writeFile(
    corepack,
    `#!/usr/bin/env node
const command = process.argv.at(-1);
if (command === "test") {
  process.stdout.write(Buffer.from([0xe2]));
  setTimeout(() => {
    process.stdout.write(Buffer.from([0x9c, 0x93]));
    process.stdout.write(" pass 3\\nfail 1\\nskipped 2\\nsrc/foo.ts:12:3\\n");
  }, 25);
} else if (command === "typecheck") {
  process.stdout.write("fail 1\\nsrc/foo.ts:9:2\\n");
  process.exitCode = 1;
} else if (command === "build") {
  setTimeout(() => process.exit(0), 700);
  process.stdout.write("building\\n");
} else process.exit(2);
`,
  );
  await chmod(corepack, 0o755);
  const runner = spawn(process.execPath, [runnerEntry], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: root,
      WH_STATE_DIR: state,
      WH_WORKSPACE: root,
      WH_OMP_BIN: fixtureAgent,
      WH_FIXTURE_TOOL_DELAY_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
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
  return {
    root,
    socket,
    runner,
    buildStarted,
    buildRelease,
    output: () => output,
  };
}

test("runner file, task, and terminal routes stay bounded and ordered", async (t) => {
  const fixture = await startFixture();
  t.after(async () => {
    if (
      fixture.runner.exitCode === null &&
      fixture.runner.signalCode === null
    ) {
      const exited = once(fixture.runner, "exit");
      fixture.runner.kill();
      await exited;
    }
    await rm(fixture.root, { recursive: true, force: true });
  });

  const tree = await call(fixture.socket, "/api/tree", { path: "" });
  assert.equal(tree.status, 200, tree.body.toString());
  const entries = (
    JSON.parse(tree.body.toString()) as {
      entries: { name: string; kind: string }[];
    }
  ).entries;
  assert.ok(entries.some(({ name }) => name === "text.txt"));
  assert.ok(!entries.some(({ name }) => name === ".git"));
  assert.equal(
    (await call(fixture.socket, "/api/tree", { path: "../" })).status,
    400,
  );

  const search = await call(
    fixture.socket,
    `/api/sessions/${randomUUID()}/search-files`,
    { query: "text" },
  );
  assert.equal(search.status, 200, search.body.toString());
  assert.ok(
    (JSON.parse(search.body.toString()) as { paths: string[] }).paths.includes(
      "text.txt",
    ),
  );

  const text = await call(fixture.socket, "/api/file", { path: "text.txt" });
  const textBody = JSON.parse(text.body.toString()) as {
    content: string;
    previewKind: string;
    truncated: boolean;
  };
  assert.equal(text.status, 200, text.body.toString());
  assert.equal(textBody.content, "hello workspace\n");
  assert.equal(textBody.previewKind, "text");
  assert.equal(textBody.truncated, false);

  const binary = await call(fixture.socket, "/api/file", {
    path: "binary.dat",
  });
  const binaryBody = JSON.parse(binary.body.toString()) as {
    content: string;
    previewKind: string;
  };
  assert.equal(binaryBody.previewKind, "binary");
  assert.equal(binaryBody.content, "");

  const image = await call(fixture.socket, "/api/file", {
    path: "image.png",
  });
  const imageBody: { previewKind: string } = JSON.parse(image.body.toString());
  assert.equal(imageBody.previewKind, "image");

  const large = await call(fixture.socket, "/api/file", {
    path: "large.txt",
  });
  const largeBody: { truncated: boolean } = JSON.parse(large.body.toString());
  assert.equal(largeBody.truncated, true);

  const download = await call(fixture.socket, "/api/download", {
    path: "text.txt",
    disposition: "inline",
  });
  assert.equal(download.status, 200);
  assert.equal(download.body.toString(), "hello workspace\n");
  assert.equal(download.headers["content-type"], "text/plain; charset=utf-8");
  assert.match(
    String(download.headers["content-disposition"]),
    /^inline; filename\*=UTF-8''text\.txt$/,
  );
  assert.equal(
    (await call(fixture.socket, "/api/file", { path: "missing.txt" })).status,
    403,
  );

  const tasks = await call(fixture.socket, "/api/tasks");
  assert.equal(tasks.status, 200, tasks.body.toString());
  const dashboard = taskDashboard.parse(JSON.parse(tasks.body.toString()));
  assert.ok(dashboard.commands.every(({ available }) => available));
  assert.deepEqual(dashboard.latest, []);

  const passed = await call(fixture.socket, "/api/tasks-run", {
    command: "test",
  });
  assert.equal(passed.status, 200, passed.body.toString());
  const passedBody: {
    status: string;
    passed: number;
    failed: number;
    skipped: number;
    output: string;
    locations: { path: string; line: number }[];
  } = JSON.parse(passed.body.toString());
  assert.equal(passedBody.status, "passed", passed.body.toString());
  assert.equal(passedBody.passed, 3, passed.body.toString());
  assert.equal(passedBody.failed, 1);
  assert.equal(passedBody.skipped, 2);
  assert.match(passedBody.output, /✓ pass 3/);
  assert.ok(
    passedBody.locations.some(
      ({ path, line }) => path === "src/foo.ts" && line === 12,
    ),
  );

  const failed = await call(fixture.socket, "/api/tasks-run", {
    command: "typecheck",
  });
  assert.equal(failed.status, 200, failed.body.toString());
  const failedBody: { status: string } = JSON.parse(failed.body.toString());
  assert.equal(failedBody.status, "failed");

  const running = call(fixture.socket, "/api/tasks-run", { command: "build" });
  for (let attempt = 0; attempt < 1_000; attempt++) {
    if (
      await access(fixture.buildStarted).then(
        () => true,
        () => false,
      )
    )
      break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const concurrent = await call(fixture.socket, "/api/tasks-run", {
    command: "lint",
  });
  assert.equal(concurrent.status, 409);
  await writeFile(fixture.buildRelease, "release");
  assert.equal((await running).status, 200);

  const after = taskDashboard.parse(
    JSON.parse((await call(fixture.socket, "/api/tasks")).body.toString()),
  );
  assert.equal(after.latest[0]?.command, "build");
  assert.ok(
    after.latest.findIndex(({ command }) => command === "typecheck") <
      after.latest.findIndex(({ command }) => command === "test"),
  );

  const opened = await call(fixture.socket, "/api/terminals", {});
  assert.equal(opened.status, 201, opened.body.toString());
  const terminal = JSON.parse(opened.body.toString()) as { id: string };
  assert.equal(
    (
      await call(fixture.socket, `/api/terminals/${terminal.id}/resize`, {
        cols: 100,
        rows: 30,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await call(fixture.socket, `/api/terminals/${terminal.id}/input`, {
        data: "echo TERMINAL_MARKER\n",
      })
    ).status,
    204,
  );
  const events = await waitForStream(
    fixture.socket,
    `/api/terminals/${terminal.id}/events`,
    "TERMINAL_MARKER",
  );
  assert.match(events, /"type":"reset"/);
  assert.equal(
    (await call(fixture.socket, `/api/terminals/${terminal.id}/close`, {}))
      .status,
    204,
  );
  assert.equal(
    (
      await call(fixture.socket, `/api/terminals/${terminal.id}/input`, {
        data: "x",
      })
    ).status,
    404,
  );
});
