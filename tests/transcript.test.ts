import assert from "node:assert/strict";
import { test } from "node:test";
import type { PromptFileInput, SessionEntry } from "../src/shared/session.ts";
import {
  mergeTranscript,
  pendingTranscriptEntries,
} from "../src/web/transcript.ts";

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

test("merges a native attachment footer into shorter live user text", () => {
  const history: SessionEntry = {
    id: "native-user",
    kind: "user",
    text: "review\nattachment contents",
  };
  const live: SessionEntry = {
    id: "live-user",
    kind: "user",
    text: "review",
    clientId: "request",
  };
  assert.deepEqual(mergeTranscript([history], [live]), [
    { ...history, clientId: "request" },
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

test("does not merge user messages that share only their first line", () => {
  const first: SessionEntry = {
    id: "native-user",
    kind: "user",
    text: "Fix the bug\nin parser.ts",
  };
  const second: SessionEntry = {
    id: "live-user",
    kind: "user",
    text: "Fix the bug\nin lexer.ts",
  };
  assert.deepEqual(mergeTranscript([first], [second]), [first, second]);
});

test("drops exact duplicate ids outside the overlap", () => {
  const first = assistant("one", "first");
  const second = assistant("two", "second");
  assert.deepEqual(mergeTranscript([first], [second, first]), [first, second]);
});

const promptFile = (
  id: string,
  name: string,
  mime: string,
): PromptFileInput => ({ id, name, mime, data: "payload" });

test("appends a provisional user entry for a submitted prompt", () => {
  const history = assistant("assistant-1", "hello");
  assert.deepEqual(
    pendingTranscriptEntries([history], {
      id: "request-1",
      text: "review this",
      files: [promptFile("file-1", "notes.txt", "text/plain")],
    }),
    [
      history,
      {
        id: "request-1",
        kind: "user",
        text: "review this",
        files: [{ id: "file-1", name: "notes.txt", mime: "text/plain" }],
        clientId: "request-1",
      },
    ],
  );
});

test("does not duplicate a provisional entry once the echo arrives", () => {
  const echoed: SessionEntry = {
    id: "server-1",
    kind: "user",
    text: "review this",
    clientId: "request-1",
  };
  assert.deepEqual(
    pendingTranscriptEntries([echoed], {
      id: "request-1",
      text: "review this",
      files: [],
    }),
    [echoed],
  );
});

test("matches the echo by entry id as well as client id", () => {
  const echoed: SessionEntry = {
    id: "request-1",
    kind: "user",
    text: "review this",
  };
  assert.deepEqual(
    pendingTranscriptEntries([echoed], {
      id: "request-1",
      text: "review this",
      files: [],
    }),
    [echoed],
  );
});

test("returns the visible transcript unchanged without a pending prompt", () => {
  const entries: SessionEntry[] = [assistant("one", "first")];
  assert.equal(pendingTranscriptEntries(entries, null), entries);
});

test("drops a live entry whose content exists at another history position", () => {
  const first = assistant("native-1", "one");
  const second = assistant("native-2", "two");
  const liveFirst = assistant("projection-a", "two");
  const liveSecond = assistant("projection-b", "one");
  assert.deepEqual(mergeTranscript([first, second], [liveFirst, liveSecond]), [
    first,
    second,
  ]);
});
