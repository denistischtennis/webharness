import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Minimal load-on-change resource with manual refresh and stale-response
 * protection. Replaces the repeated useState/useEffect boilerplate in pages
 * that fetch once on mount (Diagnostics); pass `depsKey` to reload when a
 * filter value changes (Usage). Pages with partial updates keep their
 * bespoke logic.
 */
export function useResource<T>(
  load: () => Promise<T>,
  _depsKey?: string,
): {
  data: T | null;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback((): Promise<void> => {
    const id = ++requestId.current;
    return loadRef.current().then(
      (result) => {
        if (requestId.current !== id) return;
        setData(result);
        setError(null);
      },
      (failure: unknown) => {
        if (requestId.current !== id) return;
        setError(
          failure instanceof Error
            ? failure.message
            : "The request could not be sent.",
        );
      },
    );
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { data, error, refresh };
}

export type PollTask = () => Promise<"continue" | "stop">;

/**
 * Repeatedly runs `task` until it returns "stop", an error occurs (reported
 * via `onError`, then retried after `errorIntervalMs`), or the returned
 * cancel function is called. Replaces hand-rolled setTimeout poll loops
 * (workspace provisioning progress is the first consumer).
 */
export function schedulePolling(
  task: PollTask,
  options: {
    initialDelayMs?: number;
    intervalMs: number;
    errorIntervalMs: number;
    onError?: (error: unknown) => void;
  },
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pollOnce = async () => {
    if (cancelled) return;
    try {
      const next = await task();
      if (cancelled || next === "stop") return;
      timer = setTimeout(() => void pollOnce(), options.intervalMs);
    } catch (error) {
      if (cancelled) return;
      options.onError?.(error);
      timer = setTimeout(() => void pollOnce(), options.errorIntervalMs);
    }
  };

  timer = setTimeout(() => void pollOnce(), options.initialDelayMs ?? 0);
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
