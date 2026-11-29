import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeProjection } from "../src/runner/claude-projection.ts";

test("projects Claude messages and tool results onto the shared transcript", () => {
  const projection = new ClaudeProjection("/workspace");
  projection.recordUser(
    "Inspect the file",
    [],
    "82a3a57c-2695-4aab-8f44-7c72ec0f1644",
  );
  projection.user("user-1", [{ type: "text", text: "Inspect the file" }]);
  projection.append("thinking", "thinking-1", "Checking ");
  projection.append("thinking", "thinking-1", "the source");
  projection.assistant("message-1", [
    {
      type: "tool_use",
      id: "tool-1",
      name: "Read",
      input: { file_path: "/workspace/src/main.ts" },
    },
  ]);
  projection.toolResults([
    {
      type: "tool_result",
      tool_use_id: "tool-1",
      content: [{ type: "text", text: "file body" }],
    },
  ]);
  projection.append("assistant", "text-1", "Done");

  assert.deepEqual(
    projection.entries.map(({ id: _id, ...entry }) => entry),
    [
      {
        kind: "user",
        text: "Inspect the file",
        clientId: "82a3a57c-2695-4aab-8f44-7c72ec0f1644",
      },
      { kind: "thinking", text: "Checking the source" },
      {
        kind: "tool",
        title: "Read",
        name: "Read",
        status: "completed",
        input: '{\n  "file_path": "/workspace/src/main.ts"\n}',
        text: "file body",
        locations: ["/workspace/src/main.ts"],
        fileLocations: [{ path: "src/main.ts" }],
      },
      { kind: "assistant", text: "Done" },
    ],
  );
});
