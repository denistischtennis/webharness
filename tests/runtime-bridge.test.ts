import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const bridge = new URL("../src/runtime/bridge.ts", import.meta.url).href;

test("the workspace bridge relays decoded SSE and closes the runner stream on disconnect", {
  timeout: 5000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-bridge-"));
  const socket = join(root, "runner.sock");
  const disconnected = Promise.withResolvers<void>();
  const runner = createServer((request, response) => {
    assert.equal(request.url, `/api/sessions/${sessionId}/events`);
    response.once("close", () => disconnected.resolve());
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write('data: {"ready":true}\n\n');
  });
  t.after(async () => {
    runner.close();
    runner.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(runner.listen(socket), "listening");
  const id = randomUUID();
  const sessionId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBridge } from ${JSON.stringify(bridge)}; await runBridge(${JSON.stringify(socket)});`,
      "--",
      "bridge",
      "GET",
      "events",
      id,
      sessionId,
    ],
    {
      env: { ...process.env, WH_WORKSPACE_ID: id },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  t.after(() => {
    child.kill();
  });
  const closed = once(child, "close");
  child.stdin.write("{}\n");
  const lines = createInterface({ input: child.stdout });
  const values = lines[Symbol.asyncIterator]();
  assert.deepEqual(JSON.parse((await values.next()).value ?? ""), {
    status: 200,
    streamed: true,
    contentType: "text/event-stream",
  });
  assert.equal((await values.next()).value ?? "", 'data: {"ready":true}');
  assert.equal((await values.next()).value, "");
  child.stdin.end();
  await disconnected.promise;
  const [code] = await closed;
  assert.equal(code, 0);
});

test("the workspace bridge completes a request after runtime input closes", {
  timeout: 5000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-bridge-"));
  const socket = join(root, "runner.sock");
  const runner = createServer((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/tree");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.equal(body, '{"path":""}');
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"path":"","entries":[]}');
    });
  });
  t.after(async () => {
    runner.close();
    runner.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(runner.listen(socket), "listening");
  const id = randomUUID();
  const sessionId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBridge } from ${JSON.stringify(bridge)}; await runBridge(${JSON.stringify(socket)});`,
      "--",
      "bridge",
      "POST",
      "tree",
      id,
      sessionId,
    ],
    {
      env: { ...process.env, WH_WORKSPACE_ID: id },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  child.stdin.end('{"path":""}\n');
  let output = "";
  for await (const chunk of child.stdout) output += String(chunk);
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const newline = output.indexOf("\n");
  assert.deepEqual(JSON.parse(output.slice(0, newline)), {
    status: 200,
    streamed: false,
    contentType: "application/json",
  });
  assert.deepEqual(JSON.parse(output.slice(newline + 1)), {
    path: "",
    entries: [],
  });
});
test("the workspace bridge routes extension upgrade previews outside sessions", {
  timeout: 5000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-bridge-"));
  const socket = join(root, "runner.sock");
  const runner = createServer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/api/extensions-upgrade-preview");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        currentVersion: "v1",
        availableVersion: "v2",
        changes: [],
        backupAvailable: false,
        rollbackVersion: null,
      }),
    );
  });
  t.after(async () => {
    runner.close();
    runner.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(runner.listen(socket), "listening");
  const id = randomUUID();
  const sessionId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBridge } from ${JSON.stringify(bridge)}; await runBridge(${JSON.stringify(socket)});`,
      "--",
      "bridge",
      "GET",
      "extensions-upgrade-preview",
      id,
      sessionId,
    ],
    {
      env: { ...process.env, WH_WORKSPACE_ID: id },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  child.stdin.end("{}\n");
  let output = "";
  for await (const chunk of child.stdout) output += String(chunk);
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const newline = output.indexOf("\n");
  assert.equal(JSON.parse(output.slice(0, newline)).status, 200);
  assert.equal(JSON.parse(output.slice(newline + 1)).availableVersion, "v2");
});

test("the workspace bridge preserves download response metadata and bytes", {
  timeout: 5000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-bridge-"));
  const socket = join(root, "runner.sock");
  const runner = createServer((request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/download");
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": "7",
      "Content-Disposition": "attachment; filename*=UTF-8''log.bin",
    });
    response.end("payload");
  });
  t.after(async () => {
    runner.close();
    runner.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(runner.listen(socket), "listening");
  const id = randomUUID();
  const sessionId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBridge } from ${JSON.stringify(bridge)}; await runBridge(${JSON.stringify(socket)});`,
      "--",
      "bridge",
      "POST",
      "download",
      id,
      sessionId,
    ],
    {
      env: { ...process.env, WH_WORKSPACE_ID: id },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  child.stdin.end('{"path":"log.bin","disposition":"attachment"}\n');
  let output = "";
  for await (const chunk of child.stdout) output += String(chunk);
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  const newline = output.indexOf("\n");
  assert.deepEqual(JSON.parse(output.slice(0, newline)), {
    status: 200,
    streamed: false,
    contentType: "application/octet-stream",
    contentLength: "7",
    contentDisposition: "attachment; filename*=UTF-8''log.bin",
  });
  assert.equal(output.slice(newline + 1), "payload");
});

test("the workspace bridge streams file change events", {
  timeout: 5000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-bridge-"));
  const socket = join(root, "runner.sock");
  const disconnected = Promise.withResolvers<void>();
  const runner = createServer((request, response) => {
    assert.equal(request.url, "/api/file-events");
    response.once("close", () => disconnected.resolve());
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write('data: {"event":"rename","path":"new.md"}\n\n');
  });
  t.after(async () => {
    runner.close();
    runner.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  await once(runner.listen(socket), "listening");
  const id = randomUUID();
  const sessionId = randomUUID();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { runBridge } from ${JSON.stringify(bridge)}; await runBridge(${JSON.stringify(socket)});`,
      "--",
      "bridge",
      "GET",
      "file-events",
      id,
      sessionId,
    ],
    {
      env: { ...process.env, WH_WORKSPACE_ID: id },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  t.after(() => child.kill());
  const closed = once(child, "close");
  child.stdin.write("{}\n");
  const lines = createInterface({ input: child.stdout });
  const values = lines[Symbol.asyncIterator]();
  assert.deepEqual(JSON.parse((await values.next()).value ?? ""), {
    status: 200,
    streamed: true,
    contentType: "text/event-stream",
  });
  assert.equal(
    (await values.next()).value,
    'data: {"event":"rename","path":"new.md"}',
  );
  child.stdin.end();
  await disconnected.promise;
  const [code] = await closed;
  assert.equal(code, 0);
});
