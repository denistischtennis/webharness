import type { PromptFileInput, SessionEntry } from "../shared/session.ts";

/**
 * Compare entries without serializing their payloads: tool inputs are already
 * strings, so identity used to re-stringify up to 64 KiB per comparison.
 */
function compatible(history: SessionEntry, live: SessionEntry): boolean {
  if (history.kind === "user" || live.kind === "user")
    return (
      history.kind === "user" &&
      live.kind === "user" &&
      (history.text === live.text || history.text.startsWith(`${live.text}\n`))
    );
  if (history.kind !== live.kind) return false;
  if (history.kind === "tool" && live.kind === "tool")
    return (
      history.title === live.title &&
      history.name === live.name &&
      history.input === live.input
    );
  if (history.kind === "tool" || live.kind === "tool") return false;
  return history.text === live.text;
}

function preferLive(history: SessionEntry, live: SessionEntry): SessionEntry {
  if (history.kind === "tool" && live.kind === "tool")
    return { ...history, ...live, id: history.id };
  if (history.kind === "user" && live.kind === "user")
    return {
      ...history,
      ...(live.files?.length ? { files: live.files } : {}),
      ...(live.clientId ? { clientId: live.clientId } : {}),
      id: history.id,
    };
  return history;
}

/**
 * Show a submitted prompt immediately, before the runner echoes it back in a
 * snapshot. The provisional entry keeps the request id so the echo, whose
 * entry id is server-generated, matches through either identity.
 */
export function pendingTranscriptEntries(
  visible: readonly SessionEntry[],
  pending: { id: string; text: string; files: PromptFileInput[] } | null,
): SessionEntry[] {
  if (!pending) return visible as SessionEntry[];
  const echoed = visible.some(
    (entry) =>
      entry.kind === "user" &&
      (entry.id === pending.id || entry.clientId === pending.id),
  );
  if (echoed) return visible as SessionEntry[];
  const files = pending.files.map(({ id, name, mime }) =>
    id ? { id, name, mime } : { name, mime },
  );
  return [
    ...visible,
    {
      id: pending.id,
      kind: "user",
      text: pending.text,
      ...(files.length ? { files } : {}),
      clientId: pending.id,
    },
  ];
}

/** Merge a complete native transcript with the runner's overlapping live tail. */
export function mergeTranscript(
  history: readonly SessionEntry[],
  live: readonly SessionEntry[],
): SessionEntry[] {
  // Find the longest contiguous prefix of live matching a run in history,
  // preferring the latest start on ties. Worst case this scans
  // O(history.length × live.length) pairs; the bounds below always index
  // inside both arrays.
  let overlap = 0;
  let historyStart = history.length;
  for (let start = 0; start < history.length; start++) {
    const maximum = Math.min(history.length - start, live.length);
    let size = 0;
    while (size < maximum) {
      // maximum bounds both indexes, so both entries are always present.
      const candidate = history[start + size] as SessionEntry;
      const entry = live[size] as SessionEntry;
      if (!compatible(candidate, entry)) break;
      size++;
    }
    if (size > overlap || (size === overlap && size > 0)) {
      overlap = size;
      historyStart = start;
    }
  }
  const mergedHistory = history.map((entry, index) => {
    const liveIndex = index - historyStart;
    const candidate = liveIndex >= 0 ? live[liveIndex] : undefined;
    return candidate ? preferLive(entry, candidate) : entry;
  });
  const ids = new Set(mergedHistory.map(({ id }) => id));
  // Entries beyond the matched run can still duplicate a history entry whose
  // projection id differs; drop every live entry whose content already
  // renders in mergedHistory instead of appending a second bubble.
  return [
    ...mergedHistory,
    ...live
      .slice(overlap)
      .filter(
        (entry) =>
          !ids.has(entry.id) &&
          !mergedHistory.some((candidate) => compatible(candidate, entry)),
      ),
  ];
}
