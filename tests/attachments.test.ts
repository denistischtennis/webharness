import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promptRequestKey } from "../src/runner/attachment-key.ts";
import { promptBlocks } from "../src/runner/session-prompt.ts";
import { materializeAttachments } from "../src/shared/files.ts";
import type { PromptInput } from "../src/shared/session.ts";

test("builds ACP content blocks from materialized attachment paths", () => {
  const input: PromptInput = {
    id: "384bb352-8df2-4d7b-92a9-cc690547d68f",
    text: "Review these files",
    files: [
      {
        name: "notes.txt",
        mime: "text/plain",
        data: Buffer.from("fixture note").toString("base64"),
      },
      {
        name: "diagram.png",
        mime: "image/png",
        data: "aW1hZ2U=",
      },
      {
        name: "archive.bin",
        mime: "application/octet-stream",
        data: "YmluYXJ5",
      },
      {
        name: "se-448.protonvpn.udp.ovpn",
        mime: "",
        data: Buffer.from("client\nproto udp\n").toString("base64"),
      },
    ],
  };

  assert.deepEqual(
    promptBlocks(input, [
      "/w/.uploads/notes.txt",
      "/w/.uploads/diagram.png",
      "/w/.uploads/archive.bin",
      "/w/.uploads/se-448.protonvpn.udp.ovpn",
    ]),
    [
      { type: "text", text: "Review these files" },
      {
        type: "resource",
        resource: {
          uri: "file:///w/.uploads/notes.txt",
          mimeType: "text/plain",
          text: "fixture note",
        },
      },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      {
        type: "resource_link",
        name: "archive.bin",
        uri: "file:///w/.uploads/archive.bin",
        mimeType: "application/octet-stream",
      },
      {
        type: "resource",
        resource: {
          uri: "file:///w/.uploads/se-448.protonvpn.udp.ovpn",
          mimeType: "text/plain",
          text: "client\nproto udp\n",
        },
      },
    ],
  );
});

test("writes attachments once per content and suffixes name collisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "wh-attachments-"));
  const one = Buffer.from("one").toString("base64");
  const two = Buffer.from("two").toString("base64");
  const attachments = await materializeAttachments(root, [
    { name: "a.txt", mime: "text/plain", data: one },
    { name: "a.txt", mime: "text/plain", data: one },
    { name: "a.txt", mime: "text/plain", data: two },
    { name: "we/ird?.md", mime: "", data: two },
  ]);
  assert.deepEqual(
    attachments.map(({ path }) => path),
    [
      join(root, "a.txt"),
      join(root, "a.txt"),
      join(root, "a-1.txt"),
      join(root, "ird_.md"),
    ],
  );
  assert.deepEqual(
    attachments.map(({ created }) => created),
    [true, false, true, true],
  );
  assert.equal(await readFile(join(root, "a-1.txt"), "utf8"), "two");
});

test("reports an attachment that cannot be written", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    materializeAttachments(root, [
      { name: `${"a".repeat(300)}.txt`, mime: "text/plain", data: "eA==" },
    ]),
    /ENAMETOOLONG/,
  );
});

test("prompt idempotency keys do not collide on field boundaries", () => {
  const withFile = promptRequestKey({
    text: "a",
    files: [{ name: "b", mime: "c", data: "d" }],
  });
  const withoutFile = promptRequestKey({ text: "a\0b\0c\0d", files: [] });
  assert.notEqual(withFile, withoutFile);
  assert.equal(
    withFile,
    promptRequestKey({
      text: "a",
      files: [{ name: "b", mime: "c", data: "d" }],
    }),
  );
});
