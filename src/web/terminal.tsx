import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Plus, RotateCw, SquareTerminal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type TerminalEvent,
  terminalEvent,
  terminalOpenResponse,
} from "../shared/terminal.ts";

async function post(
  base: string,
  path: string,
  body: object,
): Promise<unknown> {
  const response = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "Terminal request failed.",
    );
  return payload;
}

export function WorkspaceTerminal({
  base,
  active,
}: {
  base: string;
  active: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const baseRef = useRef(base);
  const idRef = useRef<string | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const events = useRef<EventSource | null>(null);
  const input = useRef<{ dispose(): void } | null>(null);
  const resizeTimer = useRef(0);
  const [id, setId] = useState<string | null>(null);
  const [status, setStatus] = useState<
    "idle" | "connecting" | "running" | "exited"
  >("idle");
  const [error, setError] = useState<string | null>(null);

  const sendSize = useCallback(() => {
    if (!idRef.current || !fit.current || !terminal.current) return;
    fit.current.fit();
    clearTimeout(resizeTimer.current);
    resizeTimer.current = window.setTimeout(() => {
      const terminalId = idRef.current;
      const { cols, rows } = terminal.current ?? {};
      if (!terminalId || !cols || !rows) return;
      void post(baseRef.current, `terminals/${terminalId}/resize`, {
        cols,
        rows,
      });
    }, 80);
  }, []);

  const sendSizeRef = useRef(sendSize);
  useEffect(() => {
    sendSizeRef.current = sendSize;
  }, [sendSize]);

  const connect = useCallback(
    (terminalId: string) => {
      events.current?.close();
      const stream = new EventSource(`${base}/terminals/${terminalId}/events`);
      events.current = stream;
      stream.onmessage = (message) => {
        let payload: unknown;
        try {
          payload = JSON.parse(message.data);
        } catch {
          return;
        }
        const parsed = terminalEvent.safeParse(payload);
        if (!parsed.success) return;
        setError(null);
        const event: TerminalEvent = parsed.data;
        if (event.type === "reset") terminal.current?.clear();
        if (event.type === "data") terminal.current?.write(event.data);
        if (event.type === "exit") {
          setStatus("exited");
          stream.close();
        }
      };
      stream.onerror = () => setError("Terminal connection interrupted.");
    },
    [base],
  );

  const open = useCallback(async () => {
    if (status === "connecting") return;
    setStatus("connecting");
    setError(null);
    try {
      const opened = terminalOpenResponse.parse(
        await post(base, "terminals", {}),
      );
      idRef.current = opened.id;
      setId(opened.id);
      setStatus(opened.status);
      connect(opened.id);
      sendSize();
    } catch (failure) {
      setStatus("idle");
      setError(
        failure instanceof Error ? failure.message : "Terminal failed to open.",
      );
    }
  }, [base, connect, sendSize, status]);

  useEffect(() => {
    baseRef.current = base;
  }, [base]);

  useEffect(() => {
    if (!host.current) return;
    const instance = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
      fontSize: 12,
      scrollback: 5_000,
      theme: {
        background: "#000000",
        foreground: "#d7d7dc",
        cursor: "#ec5bab",
        selectionBackground: "#ec5bab55",
      },
    });
    const addon = new FitAddon();
    instance.loadAddon(addon);
    instance.open(host.current);
    terminal.current = instance;
    fit.current = addon;
    input.current = instance.onData((data) => {
      const terminalId = idRef.current;
      if (terminalId)
        void post(baseRef.current, `terminals/${terminalId}/input`, { data });
    });
    const observer = new ResizeObserver(() => sendSizeRef.current());
    observer.observe(host.current);
    return () => {
      observer.disconnect();
      input.current?.dispose();
      instance.dispose();
      terminal.current = null;
      fit.current = null;
    };
  }, []);

  useEffect(() => {
    if (active) sendSize();
  }, [active, sendSize]);
  useEffect(
    () => () => {
      clearTimeout(resizeTimer.current);
      events.current?.close();
    },
    [],
  );

  async function close() {
    if (!id) return;
    await post(base, `terminals/${id}/close`, {}).catch(() => undefined);
    events.current?.close();
    terminal.current?.clear();
    idRef.current = null;
    setId(null);
    setStatus("idle");
  }

  return (
    <section
      className="workspace-terminal"
      hidden={!active}
      aria-label="Terminal"
    >
      <header className="terminal-toolbar">
        <span className="terminal-status" data-terminal-status={status}>
          <SquareTerminal size={13} /> {status}
        </span>
        {id ? (
          <button
            type="button"
            className="file-viewer-icon-button"
            aria-label="Close terminal"
            onClick={() => void close()}
          >
            <X size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="secondary"
            disabled={status === "connecting"}
            onClick={() => void open()}
          >
            {status === "exited" ? <RotateCw size={13} /> : <Plus size={13} />}
            New terminal
          </button>
        )}
      </header>
      {error && (
        <div className="terminal-error" role="alert">
          {error}
        </div>
      )}
      <div className="terminal-surface" ref={host} />
    </section>
  );
}
