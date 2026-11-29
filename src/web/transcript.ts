import type { SessionEntry } from "../shared/session.ts";

function identity(entry: SessionEntry): string {
  if (entry.kind === "tool")
    return JSON.stringify([entry.kind, entry.title, entry.name, entry.input]);
  return JSON.stringify([entry.kind, entry.text]);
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

function userText(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}

function compatible(history: SessionEntry, live: SessionEntry): boolean {
  return history.kind === "user" && live.kind === "user"
    ? userText(history.text) === userText(live.text)
    : identity(history) === identity(live);
}

/** Merge a complete native transcript with the runner's overlapping live tail. */
export function mergeTranscript(
  history: readonly SessionEntry[],
  live: readonly SessionEntry[],
): SessionEntry[] {
  const maximum = Math.min(history.length, live.length);
  let overlap = 0;
  let historyStart = history.length;
  for (let size = maximum; size > 0 && overlap === 0; size--) {
    for (let start = history.length - size; start >= 0; start--) {
      if (
        live.slice(0, size).every((entry, index) => {
          const candidate = history[start + index];
          return candidate !== undefined && compatible(candidate, entry);
        })
      ) {
        overlap = size;
        historyStart = start;
        break;
      }
    }
  }
  const mergedHistory = history.map((entry, index) => {
    const liveIndex = index - historyStart;
    const candidate = liveIndex >= 0 ? live[liveIndex] : undefined;
    return candidate ? preferLive(entry, candidate) : entry;
  });
  const ids = new Set(mergedHistory.map(({ id }) => id));
  return [
    ...mergedHistory,
    ...live.slice(overlap).filter(({ id }) => !ids.has(id)),
  ];
}
