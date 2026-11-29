import type { SessionEntry } from "../shared/session.ts";
import type { InterfacePreferences } from "./preferences.ts";

export type TranscriptRow =
  | { kind: "entry"; entry: SessionEntry }
  | { kind: "process"; id: string; entries: SessionEntry[]; open: boolean };

const activity = (entry: SessionEntry) =>
  entry.kind === "thinking" || entry.kind === "tool";
const activeTool = (entry: SessionEntry) =>
  entry.kind === "tool" &&
  (entry.status === "pending" || entry.status === "in_progress");

/** Pure display projection; stored and live transcripts keep their original entries. */
export function transcriptRows(
  entries: readonly SessionEntry[],
  running: boolean,
  preferences: InterfacePreferences,
): TranscriptRow[] {
  if (preferences.neverFoldToolActivity)
    return entries.map((entry) => ({ kind: "entry", entry }));
  const shouldFold = !running || preferences.hideToolActivityWhileWorking;
  if (!shouldFold) return entries.map((entry) => ({ kind: "entry", entry }));

  const rows: TranscriptRow[] = [];
  let pending: SessionEntry[] = [];
  const flush = () => {
    if (!pending.length) return;
    rows.push({
      kind: "process",
      id: `process:${pending[0]?.id ?? rows.length}`,
      entries: pending,
      open: false,
    });
    pending = [];
  };
  for (const entry of entries) {
    const fold =
      activity(entry) &&
      !activeTool(entry) &&
      !(preferences.expandThinking && entry.kind === "thinking") &&
      !(preferences.showToolCallsOutsideProcess && entry.kind === "tool");
    if (fold) pending.push(entry);
    else {
      flush();
      rows.push({ kind: "entry", entry });
    }
  }
  flush();
  return rows;
}
