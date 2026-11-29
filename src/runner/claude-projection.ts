import { randomUUID } from "node:crypto";
import type { PromptFileMeta, SessionEntry } from "../shared/session.ts";
import { workspaceFileLocation } from "./file-location.ts";

const maxEntries = 150;
const maxText = 48_000;
const clip = (text: string) =>
  text.length <= maxText
    ? text
    : `${text.slice(0, maxText)}\n[Display limit reached]`;

type ContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  thinking?: string;
  input?: unknown;
  content?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
};

/** Projects Claude Agent SDK message blocks onto the public transcript. */
export class ClaudeProjection {
  readonly entries: SessionEntry[] = [];
  readonly #byId = new Map<string, SessionEntry>();
  #pendingUser: SessionEntry | null = null;
  clipped = false;
  readonly workspace: string;
  readonly limit: number;

  constructor(workspace: string, limit = maxEntries) {
    this.workspace = workspace;
    this.limit = limit;
  }

  reset(): void {
    this.entries.length = 0;
    this.#byId.clear();
    this.#pendingUser = null;
    this.clipped = false;
  }

  hydrate(entries: readonly SessionEntry[]): void {
    this.reset();
    for (const source of entries) {
      const entry = structuredClone(source);
      this.#byId.set(entry.id, entry);
      this.#push(entry);
    }
  }

  recordUser(
    text: string,
    files: PromptFileMeta[],
    clientId?: string,
  ): SessionEntry {
    const entry: SessionEntry = {
      id: randomUUID(),
      kind: "user",
      text,
      ...(files.length ? { files } : {}),
      ...(clientId ? { clientId } : {}),
    };
    this.#pendingUser = entry;
    this.#push(entry);
    return entry;
  }

  rejectUser(entry: SessionEntry): void {
    if (this.#pendingUser === entry) this.#pendingUser = null;
    const index = this.entries.indexOf(entry);
    if (index !== -1) this.entries.splice(index, 1);
  }

  append(kind: "assistant" | "thinking", id: string, delta: string): void {
    const current = this.#byId.get(id);
    if (current?.kind === kind) current.text = clip(`${current.text}${delta}`);
    else {
      const entry: SessionEntry = { id, kind, text: clip(delta) };
      this.#byId.set(id, entry);
      this.#push(entry);
    }
  }

  user(id: string, content: unknown, timestamp?: string): void {
    const text = contentText(content, true);
    if (!text) return;
    if (this.#pendingUser) {
      const pending = this.#pendingUser;
      this.#pendingUser = null;
      pending.id = id;
      pending.text = clip(text);
      if (timestamp) pending.timestamp = timestamp;
      this.#byId.set(id, pending);
      return;
    }
    if (this.#byId.has(id)) return;
    const entry: SessionEntry = {
      id,
      kind: "user",
      text: clip(text),
      ...(timestamp ? { timestamp } : {}),
    };
    this.#byId.set(id, entry);
    this.#push(entry);
  }

  assistant(
    messageId: string,
    content: unknown,
    timestamp?: string,
    includeText = true,
  ): void {
    if (!Array.isArray(content)) return;
    for (const [index, raw] of content.entries()) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as ContentBlock;
      const id = block.id ?? `${messageId}:${index}:${block.type ?? "block"}`;
      if (includeText && block.type === "text" && block.text)
        this.#message(id, "assistant", block.text, timestamp);
      else if (
        includeText &&
        (block.type === "thinking" || block.type === "redacted_thinking") &&
        (block.thinking || block.text)
      )
        this.#message(
          id,
          "thinking",
          block.thinking ?? block.text ?? "",
          timestamp,
        );
      else if (block.type === "tool_use")
        this.#tool({
          id,
          kind: "tool",
          title: block.name ?? "Tool call",
          name: block.name ?? "tool",
          status: "in_progress",
          input: printable(block.input),
          text: "",
          locations: locations(block.input),
          fileLocations: locations(block.input)
            .slice(0, 32)
            .map((path) => workspaceFileLocation(this.workspace, path)),
          ...(timestamp ? { timestamp } : {}),
        });
    }
  }

  toolResults(content: unknown, timestamp?: string): void {
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as ContentBlock;
      if (block.type !== "tool_result" || !block.tool_use_id) continue;
      const current = this.#byId.get(block.tool_use_id);
      if (current?.kind !== "tool") continue;
      current.status = block.is_error ? "failed" : "completed";
      current.text = clip(contentText(block.content));
      if (timestamp) current.timestamp = timestamp;
    }
  }

  #message(
    id: string,
    kind: "assistant" | "thinking",
    text: string,
    timestamp?: string,
  ): void {
    const current = this.#byId.get(id);
    if (current?.kind === kind) current.text = clip(text);
    else {
      const entry: SessionEntry = {
        id,
        kind,
        text: clip(text),
        ...(timestamp ? { timestamp } : {}),
      };
      this.#byId.set(id, entry);
      this.#push(entry);
    }
  }

  #tool(entry: Extract<SessionEntry, { kind: "tool" }>): void {
    const current = this.#byId.get(entry.id);
    if (current?.kind === "tool") Object.assign(current, entry);
    else {
      this.#byId.set(entry.id, entry);
      this.#push(entry);
    }
  }

  #push(entry: SessionEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.limit) {
      const removed = this.entries.shift();
      if (removed) this.#byId.delete(removed.id);
      this.clipped = true;
    }
  }
}

function contentText(content: unknown, skipToolResults = false): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return printable(content);
  return content
    .flatMap((raw) => {
      if (typeof raw === "string") return [raw];
      if (!raw || typeof raw !== "object") return [];
      const block = raw as ContentBlock;
      if (skipToolResults && block.type === "tool_result") return [];
      if (block.type === "text" && block.text) return [block.text];
      if (block.type === "tool_result") return [contentText(block.content)];
      return [];
    })
    .filter(Boolean)
    .join("\n");
}

function printable(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function locations(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  return [record.file_path, record.path, record.notebook_path]
    .filter((path): path is string => typeof path === "string")
    .slice(0, 32);
}
