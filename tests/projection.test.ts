import assert from "node:assert/strict";
import { test } from "node:test";
import { Projection } from "../src/runner/projection.ts";

const text = (value: string) => ({ type: "text" as const, text: value });

test("streams split text without joining distinct messages or losing a late tool update", () => {
  const projection = new Projection("/workspace");
  projection.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "first",
    content: text("Hello "),
  });
  projection.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "first",
    content: text("world"),
  });
  projection.update({
    sessionUpdate: "tool_call",
    toolCallId: "tool",
    title: "Read note",
    name: "read",
    rawInput: { path: "note.txt" },
    locations: [
      { path: "/workspace/note.txt", line: 6 },
      { path: "/other/private.txt" },
    ],
  });
  projection.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "second",
    content: text("Done"),
  });
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "tool",
    status: "completed",
    content: [{ type: "content", content: text("Result") }],
  });
  assert.deepEqual(
    projection.entries.map(({ id: _id, ...entry }) => entry),
    [
      { kind: "assistant", text: "Hello world" },
      {
        kind: "tool",
        title: "Read note",
        name: "read",
        status: "completed",
        input: '{\n  "path": "note.txt"\n}',
        text: "Result",
        locations: ["/workspace/note.txt:6", "/other/private.txt"],
        fileLocations: [{ path: "note.txt", line: 6 }, null],
      },
      { kind: "assistant", text: "Done" },
    ],
  );
});

test("preserves streamed Markdown line breaks verbatim", () => {
  const projection = new Projection();
  for (const chunk of [
    "Im Workspace liegen 2 Dateien:\n\n",
    "| Datei | Bytes |\n| --- | ---: |\n",
    "| AGENTS.md | 6 124 |\n| bild.jpg | 43 436 |",
  ])
    projection.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "table",
      content: text(chunk),
    });
  assert.equal(
    projection.entries[0]?.text,
    "Im Workspace liegen 2 Dateien:\n\n| Datei | Bytes |\n| --- | ---: |\n| AGENTS.md | 6 124 |\n| bild.jpg | 43 436 |",
  );
});

test("bounds long or busy transcripts while retaining bounded thinking", () => {
  const projection = new Projection();
  projection.update({
    sessionUpdate: "agent_thought_chunk",
    content: text("Visible reasoning"),
  });
  projection.update({
    sessionUpdate: "agent_message_chunk",
    content: text("a".repeat(60_000)),
  });
  assert.equal(projection.entries[0]?.kind, "thinking");
  assert.equal(projection.entries[0]?.text, "Visible reasoning");
  assert.match(projection.entries[1]?.text ?? "", /Display limit reached/);
  for (let i = 0; i < 160; i++) {
    projection.update({
      sessionUpdate: "agent_message_chunk",
      messageId: `${i}`,
      content: text(`message ${i}`),
    });
  }
  assert.equal(
    projection.entries.some((entry) => entry.text === "message 0"),
    false,
  );
  assert.equal(projection.entries.at(-1)?.text, "message 159");
});

test("shows an optimistic user entry and ignores the exact agent echo", () => {
  const projection = new Projection();
  projection.recordUser("approval check");
  projection.update({
    sessionUpdate: "user_message_chunk",
    content: text("approval check"),
  });
  assert.equal(projection.entries.length, 1);
  assert.equal(projection.entries[0]?.text, "approval check");
  projection.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: text("working"),
  });
  assert.deepEqual(
    projection.entries.map(({ id: _id, ...entry }) => ({
      kind: entry.kind,
      text: "text" in entry ? entry.text : undefined,
    })),
    [
      { kind: "user", text: "approval check" },
      { kind: "assistant", text: "working" },
    ],
  );
});

test("keeps attachment metadata on the optimistic user entry", () => {
  const projection = new Projection();
  projection.recordUser(
    "Review these",
    [
      { name: "notes.txt", mime: "text/plain" },
      { name: "diagram.png", mime: "image/png" },
    ],
    "82a3a57c-2695-4aab-8f44-7c72ec0f1644",
  );
  assert.deepEqual(
    projection.entries.map(({ id: _id, ...entry }) => entry),
    [
      {
        kind: "user",
        text: "Review these",
        files: [
          { name: "notes.txt", mime: "text/plain" },
          { name: "diagram.png", mime: "image/png" },
        ],
        clientId: "82a3a57c-2695-4aab-8f44-7c72ec0f1644",
      },
    ],
  );
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "task",
    status: "in_progress",
  });
  projection.update({
    sessionUpdate: "user_message_chunk",
    content: text("Review these"),
  });
  projection.update({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: text("working"),
  });
  assert.equal(projection.entries[0]?.kind, "user");
  assert.equal(projection.entries[0]?.files?.length, 2);
  assert.equal(projection.entries[2]?.kind, "assistant");
});

test("removes an optimistic steering message when native admission fails", () => {
  const projection = new Projection();
  const entry = projection.recordUser("change direction");
  assert.equal(projection.entries.length, 1);
  projection.rejectUser(entry);
  assert.equal(projection.entries.length, 0);
});

test("projects task plans and live subagent progress", () => {
  const projection = new Projection();
  projection.update({
    sessionUpdate: "plan",
    entries: [
      {
        content: "Inspect the implementation",
        priority: "medium",
        status: "completed",
      },
      {
        content: "Add the activity panel",
        priority: "medium",
        status: "in_progress",
      },
    ],
  });
  projection.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "task-call",
    status: "in_progress",
    rawOutput: {
      details: {
        progress: [
          {
            id: "agent-1",
            agent: "scout",
            task: "Inspect ACP updates",
            status: "running",
            currentTool: "read",
            parentId: null,
            currentStep: "Reading ACP updates",
            completionPercent: 50,
            recentTools: [{ tool: "grep" }],
            resolvedModel: "fixture/model",
            tokens: 1200,
            contextTokens: 800,
            contextWindow: 4000,
            cost: 0.12,
            durationMs: 2500,
          },
        ],
      },
    },
  });
  assert.deepEqual(projection.tasks, [
    {
      id: "task-0",
      content: "Inspect the implementation",
      status: "completed",
      priority: "medium",
      phase: null,
      agentId: null,
      dependsOn: [],
      blockedBy: null,
    },
    {
      id: "task-1",
      content: "Add the activity panel",
      status: "in_progress",
      priority: "medium",
      phase: null,
      agentId: null,
      dependsOn: [],
      blockedBy: null,
    },
  ]);
  assert.deepEqual(projection.subagents, [
    {
      id: "agent-1",
      agent: "scout",
      task: "Inspect ACP updates",
      status: "running",
      parentId: null,
      currentTool: "read",
      currentStep: "Reading ACP updates",
      completionPercent: 50,
      recentTools: ["grep"],
      output: null,
      error: null,
      model: "fixture/model",
      tokens: 1200,
      contextTokens: 800,
      contextWindow: 4000,
      cost: 0.12,
      durationMs: 2500,
      controls: {
        cancel: false,
        steer: false,
        retry: false,
        priority: false,
      },
    },
  ]);
});
