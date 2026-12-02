import assert from "node:assert/strict";
import { test } from "node:test";
import { promptBlocks } from "../src/runner/session.ts";
import type { PromptInput } from "../src/shared/session.ts";

test("converts browser attachments to ACP content blocks without persisting payloads", () => {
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

  assert.deepEqual(promptBlocks(input), [
    { type: "text", text: "Review these files" },
    {
      type: "resource",
      resource: {
        uri: "file:///notes.txt",
        mimeType: "text/plain",
        text: "fixture note",
      },
    },
    { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    {
      type: "resource",
      resource: {
        uri: "file:///archive.bin",
        mimeType: "application/octet-stream",
        blob: "YmluYXJ5",
      },
    },
    {
      type: "resource",
      resource: {
        uri: "file:///se-448.protonvpn.udp.ovpn",
        mimeType: "text/plain",
        text: "client\nproto udp\n",
      },
    },
  ]);
});
