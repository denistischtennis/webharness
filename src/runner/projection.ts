import { randomUUID } from "node:crypto";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type {
  PromptFileMeta,
  SessionEntry,
  SubagentItem,
  TaskItem,
} from "../shared/session.ts";
import { workspaceFileLocation } from "./file-location.ts";

type Message = Extract<
  SessionEntry,
  { kind: "user" | "assistant" | "thinking" }
>;
const MAX_TEXT = 48_000;
const MAX_ENTRIES = 150;

function appendText(previous: string, next: string) {
  if (previous.length >= MAX_TEXT) return previous;
  if (previous.length + next.length <= MAX_TEXT) return previous + next;
  return `${previous}${next.slice(0, MAX_TEXT - previous.length)}\n[Display limit reached]`;
}

export class Projection {
  readonly entries: SessionEntry[] = [];
  #active: { entry: Message; messageId: string | null } | null = null;
  #tools = new Map<string, Extract<SessionEntry, { kind: "tool" }>>();
  #pendingUser: Message | null = null;
  readonly tasks: TaskItem[] = [];
  readonly subagents: SubagentItem[] = [];
  clipped = false;

  readonly #workspace: string;

  constructor(workspace = process.cwd()) {
    this.#workspace = workspace;
  }

  reset() {
    this.entries.length = 0;
    this.#tools.clear();
    this.clipped = false;
    this.tasks.length = 0;
    this.subagents.length = 0;
    this.boundary();
  }

  boundary(preservePendingUser = false) {
    this.#active = null;
    if (!preservePendingUser) this.#pendingUser = null;
  }

  recordUser(
    text: string,
    files?: PromptFileMeta[],
    clientId?: string,
  ): SessionEntry {
    const entry: Message = {
      id: randomUUID(),
      kind: "user",
      text,
      ...(files?.length ? { files } : {}),
      ...(clientId ? { clientId } : {}),
    };
    this.#pendingUser = entry;
    this.#push(entry);
    return entry;
  }
  rejectUser(entry: SessionEntry) {
    if (this.#pendingUser === entry) this.#pendingUser = null;
    const index = this.entries.indexOf(entry);
    if (index !== -1) this.entries.splice(index, 1);
  }

  #push(entry: SessionEntry) {
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      const removed = this.entries.shift();
      if (removed?.kind === "tool") this.#tools.delete(removed.id);
      this.clipped = true;
    }
  }

  #updateSubagents(rawOutput: unknown) {
    if (
      !rawOutput ||
      typeof rawOutput !== "object" ||
      !("details" in rawOutput)
    )
      return;
    const details = rawOutput.details;
    if (!details || typeof details !== "object") return;
    const progress = "progress" in details ? details.progress : undefined;
    const results = "results" in details ? details.results : undefined;
    if (!Array.isArray(progress) && !Array.isArray(results)) return;
    const agents = new Map(this.subagents.map((agent) => [agent.id, agent]));
    for (const candidate of [
      ...(Array.isArray(progress) ? progress : []),
      ...(Array.isArray(results) ? results : []),
    ]) {
      if (!candidate || typeof candidate !== "object") continue;
      const id = "id" in candidate ? candidate.id : undefined;
      const agent = "agent" in candidate ? candidate.agent : undefined;
      const task = "task" in candidate ? candidate.task : undefined;
      if (
        typeof id !== "string" ||
        typeof agent !== "string" ||
        typeof task !== "string"
      )
        continue;
      const rawStatus = "status" in candidate ? candidate.status : undefined;
      const exitCode = "exitCode" in candidate ? candidate.exitCode : undefined;
      const aborted = "aborted" in candidate && candidate.aborted === true;
      const currentTool =
        "currentTool" in candidate && typeof candidate.currentTool === "string"
          ? candidate.currentTool.slice(0, 200)
          : null;
      const status: SubagentItem["status"] =
        aborted || rawStatus === "aborted"
          ? "aborted"
          : rawStatus === "completed" || exitCode === 0
            ? "completed"
            : rawStatus === "failed" ||
                (typeof exitCode === "number" && exitCode !== 0)
              ? "failed"
              : rawStatus === "running"
                ? "running"
                : "pending";
      const recentTools =
        "recentTools" in candidate && Array.isArray(candidate.recentTools)
          ? candidate.recentTools
              .flatMap((value: unknown) =>
                value &&
                typeof value === "object" &&
                "tool" in value &&
                typeof value.tool === "string"
                  ? [value.tool.slice(0, 200)]
                  : [],
              )
              .slice(-20)
          : [];
      const rawNumber = (key: string): number | null => {
        const value =
          key in candidate ? candidate[key as keyof typeof candidate] : null;
        return typeof value === "number" && Number.isFinite(value) && value >= 0
          ? value
          : null;
      };
      const rawInteger = (key: string): number | null => {
        const value = rawNumber(key);
        return value !== null && Number.isSafeInteger(value) ? value : null;
      };
      const rawString = (key: string, limit: number): string | null => {
        const value =
          key in candidate ? candidate[key as keyof typeof candidate] : null;
        return typeof value === "string" ? value.slice(0, limit) : null;
      };
      const parentId = rawString("parentId", 256);
      const currentStep =
        rawString("currentStep", 500) ?? rawString("lastIntent", 500);
      const completionPercent = rawNumber("completionPercent");
      const contextWindow = rawInteger("contextWindow");
      agents.delete(id);
      agents.set(id, {
        id: id.slice(0, 256),
        agent: agent.slice(0, 200),
        task: task.slice(0, 2_000),
        status,
        parentId,
        currentTool,
        currentStep,
        completionPercent:
          completionPercent !== null && completionPercent <= 100
            ? completionPercent
            : null,
        recentTools,
        output: rawString("output", 48_000),
        error: rawString("error", 2_000),
        model: rawString("resolvedModel", 300),
        tokens: rawInteger("tokens"),
        contextTokens: rawInteger("contextTokens"),
        contextWindow:
          contextWindow !== null && contextWindow > 0 ? contextWindow : null,
        cost: rawNumber("cost"),
        durationMs: rawInteger("durationMs"),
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
      ...[...agents.values()].slice(-100),
    );
  }

  update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return false;
        const kind =
          update.sessionUpdate === "user_message_chunk"
            ? "user"
            : update.sessionUpdate === "agent_thought_chunk"
              ? "thinking"
              : "assistant";
        const messageId = update.messageId ?? null;
        if (
          kind === "user" &&
          this.#pendingUser?.text === update.content.text
        ) {
          const pending = this.#pendingUser;
          this.#pendingUser = null;
          this.#active = { entry: pending, messageId };
          return false;
        }
        if (
          this.#active?.entry.kind !== kind ||
          this.#active.messageId !== messageId
        ) {
          const entry: Message = { id: randomUUID(), kind, text: "" };
          this.#active = { entry, messageId };
          this.#push(entry);
        }
        this.#active.entry.text = appendText(
          this.#active.entry.text,
          update.content.text,
        );
        return true;
      }
      case "plan": {
        this.tasks.splice(
          0,
          this.tasks.length,
          ...update.entries.slice(0, 100).map((entry, index) => ({
            id: `task-${index}`,
            content: entry.content.slice(0, 2_000),
            status: entry.status,
            priority: entry.priority ?? null,
            phase: null,
            agentId: null,
            dependsOn: [],
            blockedBy: null,
          })),
        );
        return true;
      }
      case "tool_call":
      case "tool_call_update": {
        this.#updateSubagents(update.rawOutput);
        let tool = this.#tools.get(update.toolCallId);
        if (!tool) {
          this.boundary(true);
          tool = {
            id: update.toolCallId,
            kind: "tool",
            title: "Tool call",
            name: "tool",
            status: "pending",
            input: "",
            text: "",
            locations: [],
          };
          this.#tools.set(update.toolCallId, tool);
          this.#push(tool);
        }
        if (update.title) tool.title = update.title.slice(0, 400);
        if (update.status) tool.status = update.status;
        if (update.name) tool.name = update.name.slice(0, 200);
        if (update.rawInput !== undefined)
          tool.input = appendText("", JSON.stringify(update.rawInput, null, 2));
        if (update.locations) {
          const locations = update.locations.slice(0, 32);
          tool.locations = locations.map(({ path, line }) =>
            line ? `${path}:${line}` : path,
          );
          tool.fileLocations = locations.map(({ path, line }) =>
            workspaceFileLocation(this.#workspace, path, line),
          );
        }
        if (update.content) {
          let text = "";
          for (const item of update.content) {
            if (item.type === "content" && item.content.type === "text")
              text = appendText(text, `${item.content.text}\n`);
            if (item.type === "diff")
              text = appendText(text, `Changed: ${item.path}\n`);
          }
          if (update.rawOutput !== undefined)
            text = appendText(text, JSON.stringify(update.rawOutput, null, 2));
          tool.text = text.trimEnd();
        }
        return true;
      }
      default:
        return false;
    }
  }
}
