import { type RefObject, useState } from "react";
import type { SessionEntry } from "../shared/session.ts";
import {
  type NativeHistoryInput,
  nativeHistoryInput,
  nativeHistoryResponse,
} from "../shared/session-lifecycle.ts";

export async function fetchHistory(
  base: string,
  input: NativeHistoryInput,
  signal: AbortSignal,
) {
  const response = await fetch(`${base}/history`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(nativeHistoryInput.parse(input)),
    signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(
      typeof result?.error === "string"
        ? result.error
        : "The stored history could not be read.",
    );
  }
  return nativeHistoryResponse.parse(await response.json());
}

export function useChatSearch({
  base,
  scroller,
  searchRequest,
  setError,
}: {
  base: string;
  scroller: RefObject<HTMLDivElement | null>;
  /** In-flight search abort ref, owned by the component so cleanup effects
   * can abort it without a reactive dependency. */
  searchRequest: RefObject<AbortController | null>;
  setError: (error: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{
    entries: SessionEntry[];
    nextCursor: number | null;
  } | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);

  async function runSearch(append = false) {
    const trimmed = query.trim();
    const cursor = append ? results?.nextCursor : undefined;
    if (!trimmed || searchRequest.current || (append && cursor == null)) return;
    const abort = new AbortController();
    searchRequest.current = abort;
    setSearchBusy(true);
    setError(null);
    try {
      const page = await fetchHistory(
        base,
        { query: trimmed, limit: 50, cursor: cursor ?? undefined },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      const entries = page?.entries ?? [];
      setResults({
        entries: append && results ? [...results.entries, ...entries] : entries,
        nextCursor: page?.nextCursor ?? null,
      });
      if (!append && scroller.current) scroller.current.scrollTop = 0;
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : "The stored history could not be searched.",
        );
    } finally {
      if (searchRequest.current === abort) {
        searchRequest.current = null;
        setSearchBusy(false);
      }
    }
  }

  return {
    query,
    setQuery,
    results,
    setResults,
    searchBusy,
    setSearchBusy,
    runSearch,
  };
}
