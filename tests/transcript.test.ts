import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "../src/shared/session.ts";
import { mergeTranscript } from "../src/web/transcript.ts";

const assistant = (id: string, text: string): SessionEntry => ({
  id,
  kind: "assistant",
  text,
});

test("merges the overlapping live tail into complete native history", () => {
  const first = assistant("native-1", "first");
  const second = assistant("native-2", "second");
  const liveSecond = assistant("projection-2", "second");
  const third = assistant("projection-3", "third");
  assert.deepEqual(mergeTranscript([first, second], [liveSecond, third]), [
    first,
    second,
    third,
  ]);
});
test("matches an overlapping message by content when projection ids differ", () => {
  const first = assistant("native-1", "first");
  const second = assistant("native-2", "second");
  const liveSecond = assistant("projection-2", "second");
  assert.deepEqual(mergeTranscript([first, second], [liveSecond]), [
    first,
    second,
  ]);
});

test("preserves live user attachment metadata over native text history", () => {
  const history: SessionEntry = {
    id: "native-user",
    kind: "user",
    text: "review\nattachment contents",
  };
  const live: SessionEntry = {
    id: "live-user",
    kind: "user",
    text: "review",
    files: [{ id: "file", name: "notes.txt", mime: "text/plain" }],
    clientId: "request",
  };
  assert.deepEqual(mergeTranscript([history], [live]), [
    {
      ...history,
      files: live.files,
      clientId: "request",
    },
  ]);
});

test("overlays live tool completion without duplicating the shared turn", () => {
  const user = {
    id: "native-user",
    kind: "user" as const,
    text: "approval check",
  };
  const response = assistant("native-assistant", "I will request approval.");
  const pending: SessionEntry = {
    id: "native-tool",
    kind: "tool",
    title: "bash",
    name: "bash",
    status: "pending",
    input: "printf approved",
    text: "",
    locations: [],
  };
  const failed: SessionEntry = {
    ...pending,
    id: "live-tool",
    status: "failed",
    text: "Rejected",
  };
  assert.deepEqual(
    mergeTranscript(
      [user, response, pending],
      [
        { ...user, id: "live-user" },
        { ...response, id: "live-assistant" },
        failed,
      ],
    ),
    [user, response, { ...failed, id: "native-tool" }],
  );
});

test("does not duplicate a live prefix when native history has a pending tool tail", () => {
  const user = {
    id: "native-user",
    kind: "user" as const,
    text: "approval check",
  };
  const response = assistant("native-assistant", "I will request approval.");
  const pending: SessionEntry = {
    id: "native-tool",
    kind: "tool",
    title: "bash",
    name: "bash",
    status: "pending",
    input: "printf approved",
    text: "",
    locations: [],
  };
  assert.deepEqual(
    mergeTranscript(
      [user, response, pending],
      [
        { ...user, id: "live-user" },
        { ...response, id: "live-assistant" },
      ],
    ),
    [user, response, pending],
  );
});

test("drops exact duplicate ids outside the overlap", () => {
  const first = assistant("one", "first");
  const second = assistant("two", "second");
  assert.deepEqual(mergeTranscript([first], [second, first]), [first, second]);
});
