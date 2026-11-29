import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry } from "../src/shared/session.ts";
import {
  defaultInterfacePreferences,
  readInterfacePreferences,
  writeInterfacePreferences,
} from "../src/web/preferences.ts";
import { transcriptRows } from "../src/web/process.ts";

const thinking: SessionEntry = {
  id: "thinking",
  kind: "thinking",
  text: "reason",
};
const tool: SessionEntry = {
  id: "tool",
  kind: "tool",
  title: "Read",
  name: "read",
  status: "completed",
  input: "file.ts",
  text: "body",
  locations: [],
};
const runningTool: SessionEntry = {
  ...tool,
  id: "running-tool",
  status: "in_progress",
};
const answer: SessionEntry = { id: "answer", kind: "assistant", text: "done" };

test("process folding honors explicit transcript preferences", () => {
  assert.deepEqual(
    transcriptRows(
      [thinking, tool, answer],
      false,
      defaultInterfacePreferences,
    ).map(({ kind }) => kind),
    ["process", "entry", "entry"],
  );
  assert.deepEqual(
    transcriptRows([thinking, tool, answer], false, {
      ...defaultInterfacePreferences,
      showToolCallsOutsideProcess: false,
    }).map(({ kind }) => kind),
    ["process", "entry"],
  );
  assert.deepEqual(
    transcriptRows([thinking, tool, answer], false, {
      ...defaultInterfacePreferences,
      neverFoldToolActivity: true,
      hideToolActivityWhileWorking: true,
    }).map(({ kind }) => kind),
    ["entry", "entry", "entry"],
  );
  assert.deepEqual(
    transcriptRows([thinking, tool, answer], true, {
      ...defaultInterfacePreferences,
      hideToolActivityWhileWorking: true,
      showToolCallsOutsideProcess: false,
    }).map(({ kind }) => kind),
    ["process", "entry"],
  );
  const runningRows = transcriptRows([thinking, runningTool, answer], true, {
    ...defaultInterfacePreferences,
    hideToolActivityWhileWorking: true,
    showToolCallsOutsideProcess: false,
  });
  assert.deepEqual(
    runningRows.map(({ kind }) => kind),
    ["process", "entry", "entry"],
  );
  assert.equal(
    runningRows[1]?.kind === "entry" ? runningRows[1].entry.id : null,
    "running-tool",
  );
});

test("interface preferences persist with backward-compatible defaults", () => {
  let stored = "";
  writeInterfacePreferences(
    { ...defaultInterfacePreferences, completionSound: true },
    { setItem: (_key, value) => (stored = value) },
  );
  assert.equal(
    readInterfacePreferences({ getItem: () => stored }).completionSound,
    true,
  );
  assert.deepEqual(
    readInterfacePreferences({ getItem: () => '{"expandThinking":true}' }),
    { ...defaultInterfacePreferences, expandThinking: true },
  );
  assert.deepEqual(
    readInterfacePreferences({ getItem: () => "invalid" }),
    defaultInterfacePreferences,
  );
});
