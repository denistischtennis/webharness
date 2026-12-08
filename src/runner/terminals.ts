import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IPty } from "node-pty";
import { spawn } from "node-pty";
import type { TerminalEvent } from "../shared/terminal.ts";

const maxTerminals = 4;
const maxRememberedExits = 64;
const maxScrollbackBytes = 256 * 1024;

interface TerminalRecord {
  id: string;
  pty: IPty;
  events: EventEmitter;
  chunks: string[];
  bytes: number;
  exit: Extract<TerminalEvent, { type: "exit" }> | null;
}

export class TerminalManager {
  readonly #cwd: string;
  readonly #terminals = new Map<string, TerminalRecord>();
  /** Exits whose scrollback was pruned; reconnecting clients still learn the truth. */
  readonly #exited = new Map<
    string,
    Extract<TerminalEvent, { type: "exit" }>
  >();

  constructor(cwd: string) {
    this.#cwd = cwd;
  }

  open(): { id: string; status: "running" } | undefined {
    if (
      [...this.#terminals.values()].filter(({ exit }) => exit === null)
        .length >= maxTerminals
    )
      return;
    const id = randomUUID();
    const shell = process.env.SHELL || "/bin/bash";
    const terminal = spawn(shell, [], {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: this.#cwd,
      env: {
        ...process.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const record: TerminalRecord = {
      id,
      pty: terminal,
      events: new EventEmitter(),
      chunks: [],
      bytes: 0,
      exit: null,
    };
    terminal.onData((data) => {
      record.chunks.push(data);
      record.bytes += Buffer.byteLength(data);
      while (record.bytes > maxScrollbackBytes && record.chunks.length > 1) {
        const removed = record.chunks.shift();
        if (removed) record.bytes -= Buffer.byteLength(removed);
      }
      record.events.emit("event", {
        type: "data",
        data,
      } satisfies TerminalEvent);
    });
    terminal.onExit(({ exitCode, signal }) => {
      record.exit = { type: "exit", exitCode, signal: signal || null };
      record.events.emit("event", record.exit);
      this.#pruneExited();
    });
    this.#terminals.set(id, record);
    return { id, status: "running" };
  }

  write(id: string, data: string): boolean {
    const terminal = this.#terminals.get(id);
    if (!terminal || terminal.exit) return false;
    terminal.pty.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const terminal = this.#terminals.get(id);
    if (!terminal || terminal.exit) return false;
    terminal.pty.resize(cols, rows);
    return true;
  }

  close(id: string): boolean {
    const terminal = this.#terminals.get(id);
    if (!terminal) return this.#exited.delete(id);
    if (!terminal.exit) terminal.pty.kill();
    this.#terminals.delete(id);
    this.#exited.delete(id);
    return true;
  }

  subscribe(
    id: string,
    send: (event: TerminalEvent) => void,
  ): (() => void) | undefined {
    const terminal = this.#terminals.get(id);
    if (!terminal) {
      const exit = this.#exited.get(id);
      if (!exit) return;
      send({ type: "reset" });
      send(exit);
      return () => undefined;
    }
    send({ type: "reset" });
    if (terminal.chunks.length)
      send({ type: "data", data: terminal.chunks.join("") });
    if (terminal.exit) send(terminal.exit);
    const listener = (event: TerminalEvent) => send(event);
    terminal.events.on("event", listener);
    return () => terminal.events.off("event", listener);
  }

  closeAll(): void {
    for (const id of this.#terminals.keys()) this.close(id);
    this.#exited.clear();
  }

  #pruneExited(): void {
    let exited = 0;
    for (const record of this.#terminals.values()) if (record.exit) exited++;
    for (const [id, record] of this.#terminals) {
      if (exited <= maxTerminals) break;
      if (!record.exit) continue;
      this.#exited.set(id, record.exit);
      while (this.#exited.size > maxRememberedExits)
        this.#exited.delete(this.#exited.keys().next().value ?? "");
      this.#terminals.delete(id);
      exited--;
    }
  }
}
