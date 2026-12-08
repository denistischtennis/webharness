import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  deleteOmpSession,
  parseOmpSession,
  parseOmpSessionDetails,
  readOmpSessionPage,
} from "../src/runner/native-session.ts";
import { nativeHistoryResponse } from "../src/shared/session-lifecycle.ts";

const sessionId = randomUUID();
const sample = [
  JSON.stringify({
    type: "title",
    v: 1,
    title: "",
    updatedAt: "2026-11-27T10:17:52.806Z",
  }),
  `{"type":"session","version":3,"id":"${sessionId}","timestamp":"2026-11-27T10:17:52.806Z","cwd":"/srv/project"}`,
  JSON.stringify({
    type: "message",
    id: "u1",
    parentId: null,
    message: {
      role: "user",
      content: [{ type: "text", text: "First prompt" }],
    },
  }),
  JSON.stringify({
    type: "message",
    id: "a1",
    parentId: "u1",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "pondering" },
        { type: "text", text: "Hello back" },
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { path: "notes.txt" },
        },
      ],
    },
  }),
  JSON.stringify({
    type: "message",
    id: "t1",
    parentId: "a1",
    message: {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "file body" }],
    },
  }),
  JSON.stringify({
    type: "message",
    id: "a2",
    parentId: "t1",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Done" }],
      usage: {
        totalTokens: 12_345,
        cost: { input: 0, output: 0, cacheRead: 0, total: 0.25 },
      },
    },
  }),
].join("\n");

async function workspaceAgentDir(t: {
  after: (fn: () => Promise<void>) => void;
}) {
  const agentDir = await mkdtemp(join(tmpdir(), "wh-native-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const bucket = join(agentDir, "sessions", "-srv-project");
  await mkdir(bucket, { recursive: true });
  return { agentDir, bucket };
}

test("parseOmpSession maps native messages onto the shared transcript contract", () => {
  const entries = parseOmpSession(sample, sessionId);
  assert.ok(entries);
  assert.deepEqual(
    entries.map(({ kind }) => kind),
    ["user", "thinking", "assistant", "tool", "assistant"],
  );
  const tool = entries[3];
  assert.ok(tool?.kind === "tool");
  assert.equal(tool.status, "completed");
  assert.equal(tool.text, "file body");
  assert.deepEqual(parseOmpSessionDetails(sample, sessionId)?.usage, {
    used: 12_345,
    cost: 0.25,
  });
  assert.equal(parseOmpSession(sample, randomUUID()), null);
  // omp appends one line at a time; a partial trailing line must not discard
  // the transcript that was already complete when the browser reloaded.
  const partial = `${sample}\n{"type":"message","id":"a3"`;
  assert.equal(parseOmpSession(partial, sessionId)?.length, 5);
});

test("restores image attachment metadata from native history", () => {
  const content = [
    JSON.stringify({ type: "session", version: 3, id: sessionId }),
    JSON.stringify({
      type: "message",
      id: "u1",
      message: {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "blob:sha256:x", mimeType: "image/webp" },
        ],
      },
    }),
  ].join("\n");
  const entry = parseOmpSession(content, sessionId)?.[0];
  assert.ok(entry?.kind === "user");
  assert.deepEqual(entry.files, [{ name: "image-2.webp", mime: "image/webp" }]);
});

test("readOmpSessionPage serves pages and query matches from the agent dir", async (t) => {
  const { agentDir, bucket } = await workspaceAgentDir(t);
  await writeFile(
    join(bucket, `2026-11-27T10-17-52-806Z_${sessionId}.jsonl`),
    `${sample}\n`,
  );
  const first = await readOmpSessionPage(agentDir, sessionId, {
    cursor: 0,
    limit: 2,
  });
  assert.ok(first && nativeHistoryResponse.safeParse(first).success);
  assert.equal(first.total, 5);
  assert.equal(first.entries.length, 2);
  assert.equal(first.nextCursor, 2);
  assert.deepEqual(first.usage, { used: 12_345, cost: 0.25 });
  const rest = await readOmpSessionPage(agentDir, sessionId, {
    cursor: 2,
    limit: 10,
  });
  assert.ok(rest);
  assert.equal(rest.entries.length, 3);
  assert.equal(rest.nextCursor, null);
  const latest = await readOmpSessionPage(agentDir, sessionId, {
    direction: "backward",
    limit: 3,
  });
  assert.ok(latest);
  assert.deepEqual(latest.entries, rest.entries);
  assert.equal(latest.nextCursor, 2);
  const older = await readOmpSessionPage(agentDir, sessionId, {
    direction: "backward",
    cursor: latest.nextCursor,
    limit: 3,
  });
  assert.deepEqual(older?.entries, first.entries);
  assert.equal(older.nextCursor, null);
  const search = await readOmpSessionPage(agentDir, sessionId, {
    cursor: 0,
    limit: 10,
    query: "hello",
  });
  assert.ok(search);
  assert.equal(search.total, 1);
  assert.equal(search.entries[0]?.kind, "assistant");
  const byToolOutput = await readOmpSessionPage(agentDir, sessionId, {
    cursor: 0,
    limit: 10,
    query: "file body",
  });
  assert.ok(byToolOutput);
  assert.equal(byToolOutput.entries[0]?.kind, "tool");
  const byToolInput = await readOmpSessionPage(agentDir, sessionId, {
    cursor: 0,
    limit: 10,
    query: "notes.txt",
  });
  assert.ok(byToolInput);
  assert.equal(byToolInput.entries[0]?.kind, "tool");
});

test("deleteOmpSession refuses files outside the sessions root", async (t) => {
  const { agentDir, bucket } = await workspaceAgentDir(t);
  const foreign = join(agentDir, "foreign.jsonl");
  await writeFile(foreign, sample);
  const target = join(bucket, `2026-11-27T10-17-52-806Z_${sessionId}.jsonl`);
  await symlink(foreign, target);
  assert.equal(await deleteOmpSession(agentDir, sessionId), false);
  assert.equal(
    await readOmpSessionPage(agentDir, sessionId, { cursor: 0, limit: 1 }),
    null,
  );
  await rm(target);
  await writeFile(target, `${sample}\n`);
  assert.equal(await deleteOmpSession(agentDir, sessionId), true);
  assert.equal(
    await readOmpSessionPage(agentDir, sessionId, { cursor: 0, limit: 1 }),
    null,
  );
});

test("deleteOmpSession treats a missing transcript as already deleted", async (t) => {
  const { agentDir } = await workspaceAgentDir(t);
  assert.equal(await deleteOmpSession(agentDir, randomUUID()), true);
});
