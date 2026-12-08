import { randomUUID } from "node:crypto";
import type {
  PromptFileMeta,
  SessionEntry,
  SubagentItem,
} from "../shared/session.ts";
import { workspaceFileLocation } from "./file-location.ts";

const maxEntries = 150;
const maxText = 48_000;
const clip = (text: string) =>
  text.length <= maxText
    ? text
    : `${text.slice(0, maxText)}\n[Display limit reached]`;

export type CodexItem = {
  id?: string;
  type?: string;
  text?: string;
  summary?: string[];
  content?: unknown[];
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: { path?: string; kind?: string }[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  senderThreadId?: string;
  receiverThreadIds?: string[];
  prompt?: string | null;
  agentsStates?: Record<string, { status?: string; message?: string | null }>;
};

/** Projects Codex app-server items into the public harness-neutral transcript. */
export class CodexProjection {
  readonly entries: SessionEntry[] = [];
  readonly #byItem = new Map<string, SessionEntry>();
  #pendingUser: SessionEntry | null = null;
  readonly subagents: SubagentItem[] = [];
  clipped = false;
  readonly #limit: number;

  readonly #workspace: string;

  constructor(workspace: string, limit = maxEntries) {
    this.#workspace = workspace;
    this.#limit = limit;
  }

  reset(): void {
    this.entries.length = 0;
    this.subagents.length = 0;
    this.#byItem.clear();
    this.#pendingUser = null;
    this.clipped = false;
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

  append(
    kind: "assistant" | "thinking",
    itemId: string,
    delta: string,
  ): boolean {
    const current = this.#byItem.get(itemId);
    if (current?.kind === kind) {
      current.text = clip(`${current.text}${delta}`);
      return true;
    }
    const entry: SessionEntry = { id: itemId, kind, text: clip(delta) };
    this.#byItem.set(itemId, entry);
    this.#push(entry);
    return true;
  }

  item(item: CodexItem): boolean {
    const id = item.id ?? randomUUID();
    switch (item.type) {
      case "userMessage": {
        const content = (item.content ?? []).flatMap((part) =>
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        );
        const text = content.join("\n");
        if (this.#pendingUser) {
          const pending = this.#pendingUser;
          this.#pendingUser = null;
          this.#byItem.set(id, pending);
          pending.id = id;
          pending.text = clip(text);
          return true;
        }
        return this.#message(id, "user", text);
      }
      case "agentMessage":
        return this.#message(id, "assistant", item.text ?? "");
      case "reasoning":
        return this.#message(
          id,
          "thinking",
          [...(item.summary ?? []), ...strings(item.content)].join("\n"),
        );
      case "commandExecution":
        return this.#tool({
          id,
          kind: "tool",
          title: item.command ?? "Command",
          name: "bash",
          status: status(item.status),
          input: item.command ?? "",
          text: item.aggregatedOutput ?? "",
          locations: item.cwd ? [item.cwd] : [],
        });
      case "fileChange": {
        const locations = (item.changes ?? [])
          .flatMap(({ path }) => (path ? [path] : []))
          .slice(0, 32);
        return this.#tool({
          id,
          kind: "tool",
          title: "Apply file changes",
          name: "apply_patch",
          status: status(item.status),
          input: JSON.stringify(item.changes ?? [], null, 2),
          text: (item.changes ?? [])
            .map(({ path, kind }) => `${kind ?? "update"}: ${path ?? ""}`)
            .join("\n"),
          locations,
          fileLocations: locations.map((path) =>
            workspaceFileLocation(this.#workspace, path),
          ),
        });
      }
      case "collabAgentToolCall": {
        const known = new Map(this.subagents.map((agent) => [agent.id, agent]));
        for (const threadId of item.receiverThreadIds ?? []) {
          const state = item.agentsStates?.[threadId];
          const value = state?.status;
          const agentStatus: SubagentItem["status"] =
            value === "completed" || value === "shutdown"
              ? "completed"
              : value === "errored" || value === "notFound"
                ? "failed"
                : value === "interrupted"
                  ? "aborted"
                  : value === "running"
                    ? "running"
                    : "pending";
          const current = known.get(threadId);
          known.delete(threadId);
          known.set(threadId, {
            id: threadId.slice(0, 256),
            agent: "Codex agent",
            task: (
              item.prompt ??
              current?.task ??
              state?.message ??
              "Subagent"
            ).slice(0, 2_000),
            status: agentStatus,
            parentId:
              item.senderThreadId && item.senderThreadId !== threadId
                ? item.senderThreadId.slice(0, 256)
                : null,
            currentTool: item.tool?.slice(0, 200) ?? null,
            currentStep: state?.message?.slice(0, 500) ?? null,
            completionPercent: null,
            recentTools: item.tool ? [item.tool.slice(0, 200)] : [],
            output: state?.message?.slice(0, 48_000) ?? null,
            error:
              agentStatus === "failed"
                ? (state?.message?.slice(0, 2_000) ?? null)
                : null,
            model: null,
            tokens: null,
            contextTokens: null,
            contextWindow: null,
            cost: null,
            durationMs: null,
            controls: {
              cancel: false,
              steer: false,
              retry: false,
              priority: false,
            },
          });
        }
        this.subagents.splice(
          0,
          this.subagents.length,
          ...[...known.values()].slice(-100),
        );
        return this.#tool({
          id,
          kind: "tool",
          title: item.tool ?? "Agent collaboration",
          name: item.tool ?? "collab_agent",
          status: status(item.status),
          input: item.prompt ?? "",
          text: Object.entries(item.agentsStates ?? {})
            .map(
              ([threadId, state]) =>
                `${threadId}: ${state.status ?? "pending"}${state.message ? ` — ${state.message}` : ""}`,
            )
            .join("\n"),
          locations: [],
        });
      }
      case "mcpToolCall":
      case "dynamicToolCall":
        return this.#tool({
          id,
          kind: "tool",
          title: item.tool ?? "Tool call",
          name: item.tool ?? "tool",
          status: status(item.status),
          input:
            item.arguments === undefined
              ? ""
              : JSON.stringify(item.arguments, null, 2),
          text:
            item.error === undefined && item.result === undefined
              ? ""
              : JSON.stringify(item.error ?? item.result, null, 2),
          locations: [],
        });
      default:
        return false;
    }
  }

  hydrate(turns: { items?: CodexItem[]; startedAt?: number | null }[]): void {
    this.reset();
    for (const turn of turns)
      for (const item of turn.items ?? []) this.item(item);
  }

  #message(
    id: string,
    kind: "user" | "assistant" | "thinking",
    text: string,
  ): boolean {
    const current = this.#byItem.get(id);
    if (current?.kind === kind) current.text = clip(text);
    else {
      const entry: SessionEntry = { id, kind, text: clip(text) };
      this.#byItem.set(id, entry);
      this.#push(entry);
    }
    return true;
  }

  #tool(entry: Extract<SessionEntry, { kind: "tool" }>): boolean {
    const current = this.#byItem.get(entry.id);
    if (current?.kind === "tool") Object.assign(current, entry);
    else {
      this.#byItem.set(entry.id, entry);
      this.#push(entry);
    }
    return true;
  }

  #push(entry: SessionEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.#limit) {
      const removed = this.entries.shift();
      if (removed) this.#byItem.delete(removed.id);
      this.clipped = true;
    }
  }
}
function strings(values: unknown[] | undefined): string[] {
  return (values ?? []).filter(
    (value): value is string => typeof value === "string",
  );
}

function status(
  value: string | undefined,
): Extract<SessionEntry, { kind: "tool" }>["status"] {
  if (value === "completed") return "completed";
  if (value === "failed" || value === "declined") return "failed";
  if (value === "inProgress" || value === "in_progress") return "in_progress";
  return "pending";
}
