import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  CanUseTool,
  Options as ClaudeQueryOptions,
  EffortLevel,
  PermissionResult,
  PermissionUpdate,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { materializeAttachments } from "../shared/files.ts";
import {
  isTextFile,
  type PermissionInput,
  type PromptInput,
  type SessionConfigInput,
  type SessionSnapshot,
  type SteerInput,
  type SubagentActionInput,
} from "../shared/session.ts";
import {
  historyPage,
  type NativeHistoryInput,
  type NativeHistoryResponse,
} from "../shared/session-lifecycle.ts";
import { promptRequestKey, rememberRequest } from "./attachment-key.ts";
import {
  type ClaudeNative,
  type ClaudeQuery,
  claudeNative,
} from "./claude-native.ts";
import { ClaudeProjection } from "./claude-projection.ts";
import { logAdapterFailure } from "./diagnostics.ts";
import type {
  HarnessSession,
  PromptAdmission,
  SteerAdmission,
} from "./harness-session.ts";

export type ClaudeSessionOptions = {
  cwd: string;
  stateFile: string;
  configDir: string;
  executable?: string;
  model: string;
  models: string[];
  efforts?: Record<string, string[]>;
  environment: NodeJS.ProcessEnv;
  mcpServers: {
    type?: "http" | "sse";
    name: string;
    url?: string;
    headers?: { name: string; value: string }[];
    command?: string;
    args?: string[];
    env?: { name: string; value: string }[];
  }[];
  native?: ClaudeNative;
};

type Pending = {
  resolve: (value: PermissionResult) => void;
  suggestions?: PermissionUpdate[];
  view: NonNullable<SessionSnapshot["permission"]>;
};

type SavedState = {
  sessionId: string;
  model: string;
  effort?: string | null;
};

/** Native Claude Code adapter using the official Agent SDK and transcript store. */
export class ClaudeSession implements HarnessSession {
  readonly #options: ClaudeSessionOptions;
  readonly #projection: ClaudeProjection;
  readonly #native: ClaudeNative;
  readonly #listeners = new Set<(frame: string) => void>();
  readonly #requests = new Map<string, string>();
  readonly #permissions = new Map<string, Pending>();
  #sessionId: string | null = null;
  #model: string;
  #effort: string | null = null;
  #query: ClaudeQuery | null = null;
  #turnId: string | null = null;
  #ready = false;
  #starting = false;
  #notice: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #turnStartedAt: number | null = null;
  #lastTurn: SessionSnapshot["turn"] = null;
  #commands: SessionSnapshot["commands"] = [];
  readonly #usageTurns: SessionSnapshot["usageTurns"] = [];

  constructor(options: ClaudeSessionOptions) {
    this.#options = options;
    this.#native = options.native ?? claudeNative;
    this.#model = options.model;
    this.#projection = new ClaudeProjection(options.cwd);
  }

  get nativeSessionId(): string | null {
    return this.#sessionId;
  }

  get busy(): boolean {
    return (
      this.#starting || this.#turnId !== null || this.#permissions.size > 0
    );
  }

  get ready(): boolean {
    return this.#ready;
  }

  get starting(): boolean {
    return this.#starting;
  }

  snapshot(): SessionSnapshot {
    return {
      workspace: basename(this.#options.cwd) || this.#options.cwd,
      status: this.#permissions.size
        ? "awaiting_permission"
        : this.#turnId
          ? "running"
          : this.#ready
            ? "ready"
            : "interrupted",
      turnId: this.#turnId,
      entries: this.#projection.entries,
      permission: this.#permissions.values().next().value?.view ?? null,
      notice: this.#starting
        ? "Connecting to Claude Code…"
        : (this.#notice ??
          (this.#projection.clipped
            ? "Showing recent entries. The full history is stored by Claude Code."
            : null)),
      capabilities: { steer: false },
      configOptions: [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: this.#model,
          options: this.#options.models.map((value) => ({
            value,
            name: value,
          })),
        },
        ...(this.#supportedEfforts(this.#model).length
          ? [
              {
                type: "select" as const,
                id: "effort",
                name: "Effort",
                category: "thought_level",
                currentValue:
                  this.#effort &&
                  this.#supportedEfforts(this.#model).includes(this.#effort)
                    ? this.#effort
                    : "auto",
                options: [
                  { value: "auto", name: "Auto" },
                  ...this.#supportedEfforts(this.#model).map((value) => ({
                    value,
                    name: `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`,
                  })),
                ],
              },
            ]
          : []),
      ],
      commands: this.#commands,
      tasks: [],
      subagents: [],
      usage: null,
      turn: this.#turnStartedAt
        ? {
            startedAt: new Date(this.#turnStartedAt).toISOString(),
            durationMs: Date.now() - this.#turnStartedAt,
            running: true,
          }
        : this.#lastTurn,
      usageTurns: this.#usageTurns,
    };
  }

  subscribe(listener: (frame: string) => void): () => void {
    this.#listeners.add(listener);
    listener(this.#frame());
    return () => this.#listeners.delete(listener);
  }

  async start(): Promise<boolean> {
    if (this.#starting || this.#ready) return false;
    this.#starting = true;
    this.#notice = null;
    try {
      await mkdir(this.#options.configDir, { recursive: true, mode: 0o700 });
      const saved = await readFile(this.#options.stateFile, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        },
      );
      if (saved.trim()) {
        let state: SavedState | undefined;
        try {
          const parsed = JSON.parse(saved) as unknown;
          if (
            !parsed ||
            typeof parsed !== "object" ||
            typeof (parsed as SavedState).sessionId !== "string" ||
            typeof (parsed as SavedState).model !== "string"
          )
            throw new Error("Invalid saved Claude state.");
          state = parsed as SavedState;
        } catch {
          // A corrupt state file used to wedge the chat forever; quarantine
          // it and start a fresh native session instead.
          await rename(
            this.#options.stateFile,
            `${this.#options.stateFile}.corrupt`,
          ).catch(() => undefined);
          this.#notice =
            "The stored Claude Code session was corrupt and has been reset.";
        }
        if (state) {
          this.#sessionId = state.sessionId;
          if (this.#options.models.includes(state.model))
            this.#model = state.model;
          if (
            typeof state.effort === "string" &&
            this.#supportedEfforts(this.#model).includes(state.effort)
          )
            this.#effort = state.effort;
          await this.#hydrate();
        }
      }
      this.#ready = true;
      return true;
    } catch (failure) {
      logAdapterFailure("claude.start", failure);
      this.#ready = false;
      this.#notice =
        "Could not open the Claude Code session. Check the configured Anthropic Messages provider.";
      return false;
    } finally {
      this.#starting = false;
      this.#publish();
    }
  }

  async restart(): Promise<boolean> {
    if (this.busy) return false;
    this.#ready = false;
    this.#notice = "Claude Code configuration changed. Reconnecting…";
    return this.start();
  }

  async prompt(input: PromptInput): Promise<PromptAdmission> {
    const key = promptRequestKey(input);
    const previous = this.#requests.get(input.id);
    if (previous !== undefined)
      return previous === key ? "accepted" : "conflict";
    if (!this.#ready) return "unavailable";
    if (this.busy) return "busy";
    const attachments = await materializeAttachments(
      join(this.#options.cwd, ".uploads"),
      input.files,
    );
    const paths = attachments.map(({ path }) => path);
    if (!this.#ready) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "unavailable";
    }
    if (this.busy) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "busy";
    }
    const entry = this.#projection.recordUser(
      input.text,
      input.files.map(({ id, name, mime }) => ({ id, name, mime })),
      input.id,
    );
    const abortController = new AbortController();
    const canUseTool: CanUseTool = async (toolName, toolInput, details) => {
      const id = randomUUID();
      const deferred = Promise.withResolvers<PermissionResult>();
      this.#permissions.set(id, {
        resolve: deferred.resolve,
        suggestions: details.suggestions,
        view: {
          id,
          title:
            details.title ??
            details.description ??
            `${toolName}: ${printable(toolInput)}`,
          options: [
            { id: "allow", label: "Allow once", kind: "allow_once" },
            ...(!details.suppressAlwaysAllowRule && details.suggestions?.length
              ? [
                  {
                    id: "always",
                    label: "Allow for session",
                    kind: "allow_always" as const,
                  },
                ]
              : []),
            { id: "deny", label: "Reject", kind: "reject_once" },
          ],
        },
      });
      this.#publish();
      try {
        return await deferred.promise;
      } finally {
        this.#permissions.delete(id);
        this.#publish();
      }
    };
    const turnId = randomUUID();
    const prompt = promptMessage(input, this.#sessionId, paths);
    const options: ClaudeQueryOptions = {
      abortController,
      canUseTool,
      cwd: this.#options.cwd,
      env: this.#options.environment,
      includePartialMessages: true,
      forwardSubagentText: true,
      mcpServers: Object.fromEntries(
        this.#options.mcpServers.map((server) => [
          server.name,
          server.url
            ? {
                type: server.type ?? "http",
                url: server.url,
                headers: Object.fromEntries(
                  (server.headers ?? []).map(({ name, value }) => [
                    name,
                    value,
                  ]),
                ),
              }
            : {
                command: server.command ?? "",
                args: server.args ?? [],
                env: Object.fromEntries(
                  (server.env ?? []).map(({ name, value }) => [name, value]),
                ),
              },
        ]),
      ),
      mcpServersDelivery: "initialize",
      model: this.#model,
      ...(this.#effort ? { effort: this.#effort as EffortLevel } : {}),
      pathToClaudeCodeExecutable: this.#options.executable,
      permissionMode: "default",
      permissionPrompts: "host",
      resume: this.#sessionId ?? undefined,
      settingSources: ["user", "project", "local"],
    };
    let current: ClaudeQuery;
    try {
      current = this.#native.query(prompt, options);
    } catch (failure) {
      logAdapterFailure("claude.prompt", failure);
      this.#projection.rejectUser(entry);
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      this.#notice = "Claude Code could not start the turn.";
      this.#publish();
      return "unavailable";
    }
    this.#query = current;
    this.#turnId = turnId;
    this.#turnStartedAt = Date.now();
    this.#lastTurn = null;
    rememberRequest(this.#requests, input.id, key);
    this.#publish();
    void this.#consume(current, turnId).catch((error) => {
      if (this.#query !== current) return;
      this.#notice =
        error instanceof Error ? error.message : "Claude Code failed.";
      this.#finishTurn(turnId, null);
    });
    return "accepted";
  }

  async steer(_input: SteerInput): Promise<SteerAdmission> {
    return "unavailable";
  }

  async configure(input: SessionConfigInput): Promise<boolean> {
    if (typeof input.value !== "string" || this.busy) return false;
    if (input.id === "model") {
      if (!this.#options.models.includes(input.value)) return false;
      this.#model = input.value;
      if (
        this.#effort &&
        !this.#supportedEfforts(this.#model).includes(this.#effort)
      )
        this.#effort = null;
    } else if (input.id === "effort") {
      const efforts = this.#supportedEfforts(this.#model);
      if (input.value !== "auto" && !efforts.includes(input.value))
        return false;
      this.#effort = input.value === "auto" ? null : input.value;
    } else {
      return false;
    }
    if (this.#sessionId) await this.#writeState(this.#sessionId);
    this.#publish();
    return true;
  }

  async cancel(id: string): Promise<boolean> {
    if (id !== this.#turnId || !this.#query) return false;
    try {
      await this.#query.interrupt();
      return true;
    } catch (failure) {
      logAdapterFailure("claude.cancel", failure);
      return false;
    }
  }

  async stop(): Promise<boolean> {
    for (const pending of this.#permissions.values())
      pending.resolve({
        behavior: "deny",
        message: "The session was stopped.",
      });
    const turnId = this.#turnId;
    if (!turnId) return !this.#starting;
    if (!(await this.cancel(turnId))) return false;
    const deadline = Date.now() + 5_000;
    while (this.busy && Date.now() < deadline)
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    return !this.busy;
  }

  async subagentAction(_input: SubagentActionInput): Promise<boolean> {
    return false;
  }

  reply(input: PermissionInput): boolean {
    const pending = this.#permissions.get(input.id);
    if (!pending) return false;
    if (!pending.view.options.some(({ id }) => id === input.optionId))
      return false;
    this.#permissions.delete(input.id);
    pending.resolve(
      input.optionId === "deny"
        ? { behavior: "deny", message: "The user rejected this tool call." }
        : {
            behavior: "allow",
            ...(input.optionId === "always" && pending.suggestions
              ? { updatedPermissions: pending.suggestions }
              : {}),
          },
    );
    this.#publish();
    return true;
  }

  async history(
    input: NativeHistoryInput,
  ): Promise<NativeHistoryResponse | null> {
    if (!this.#sessionId) return historyPage(this.#projection.entries, input);
    try {
      const projection = new ClaudeProjection(this.#options.cwd, Infinity);
      for (const message of await this.#native.history(
        this.#sessionId,
        this.#options.cwd,
      )) {
        const value = message.message as {
          id?: string;
          role?: string;
          content?: unknown;
        };
        if (message.parent_tool_use_id) continue;
        if (message.type === "assistant")
          projection.assistant(
            value.id ?? message.uuid,
            value.content,
            undefined,
            true,
          );
        else if (message.type === "user") {
          projection.toolResults(value.content);
          projection.user(message.uuid, value.content);
        }
      }
      const queryText = input.query?.toLowerCase();
      const entries = queryText
        ? projection.entries.filter((entry) =>
            entryText(entry).toLowerCase().includes(queryText),
          )
        : projection.entries;
      return historyPage(entries, input);
    } catch (failure) {
      logAdapterFailure("claude.history", failure);
      return null;
    }
  }

  async deleteNative(removeNative: boolean): Promise<boolean> {
    if (this.busy) return false;
    if (removeNative && this.#sessionId)
      await this.#native.delete(this.#sessionId, this.#options.cwd);
    await unlink(this.#options.stateFile).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    this.#sessionId = null;
    this.#projection.reset();
    this.#ready = false;
    this.#notice = "The session was deleted.";
    this.#publish();
    return true;
  }

  close(): void {
    for (const pending of this.#permissions.values())
      pending.resolve({ behavior: "deny", message: "The runner stopped." });
    this.#permissions.clear();
    this.#query?.close();
    this.#query = null;
    this.#ready = false;
    this.#turnId = null;
    this.#turnStartedAt = null;
    this.#notice = "The runner stopped.";
    this.#publish();
  }

  async #consume(current: ClaudeQuery, turnId: string): Promise<void> {
    const streamed = new Map<
      number,
      { id: string; kind: "assistant" | "thinking" }
    >();
    let usage: { input_tokens?: number; output_tokens?: number } | null = null;
    let cost: number | null = null;
    for await (const message of current) {
      if (this.#query !== current) return;
      if (message.type === "system" && message.subtype === "init") {
        this.#sessionId = message.session_id;
        this.#model = message.model;
        this.#commands = message.slash_commands
          .filter((name) => !message.terminal_slash_commands?.includes(name))
          .slice(0, 200)
          .map((name) => ({
            name: name.replace(/^\//, ""),
            description: "Claude Code command",
            inputHint: null,
            category: message.skills.includes(name.replace(/^\//, ""))
              ? "Skills"
              : "Commands",
          }));
        await this.#writeState(message.session_id);
      } else if (message.type === "stream_event") {
        const event = message.event as unknown as {
          type?: string;
          index?: number;
          content_block?: { id?: string; type?: string };
          delta?: { type?: string; text?: string; thinking?: string };
        };
        if (event.type === "message_start") {
          streamed.clear();
        } else if (
          event.type === "content_block_start" &&
          event.index !== undefined
        ) {
          const kind =
            event.content_block?.type === "thinking" ? "thinking" : "assistant";
          streamed.set(event.index, {
            id: event.content_block?.id ?? `${turnId}:${event.index}:${kind}`,
            kind,
          });
        } else if (
          event.type === "content_block_delta" &&
          event.index !== undefined
        ) {
          const target = streamed.get(event.index);
          const delta = event.delta?.text ?? event.delta?.thinking ?? "";
          if (target && delta)
            this.#projection.append(target.kind, target.id, delta);
        }
      } else if (message.type === "assistant") {
        this.#projection.assistant(
          message.message.id,
          message.message.content,
          message.timestamp,
          false,
        );
      } else if (message.type === "user") {
        this.#projection.toolResults(
          message.message.content,
          message.timestamp,
        );
      } else if (message.type === "result") {
        cost = message.total_cost_usd;
        usage = message.usage;
        if (message.is_error)
          this.#notice =
            "errors" in message && message.errors.length
              ? message.errors.join("\n")
              : "Claude Code ended the turn with an error.";
      } else if (message.type === "system" && message.subtype === "api_retry") {
        this.#notice = `Claude Code is retrying the model request (${message.attempt}/${message.max_retries})…`;
      }
      this.#publish();
    }
    this.#finishTurn(turnId, { usage, cost });
  }

  #finishTurn(
    turnId: string,
    result: {
      usage: { input_tokens?: number; output_tokens?: number } | null;
      cost: number | null;
    } | null,
  ): void {
    if (this.#turnId !== turnId) return;
    for (const pending of this.#permissions.values())
      pending.resolve({
        behavior: "deny",
        message: "The turn ended.",
      });
    this.#permissions.clear();
    const startedAt = this.#turnStartedAt ?? Date.now();
    const durationMs = Date.now() - startedAt;
    this.#lastTurn = {
      startedAt: new Date(startedAt).toISOString(),
      durationMs,
      running: false,
    };
    this.#usageTurns.push({
      id: turnId,
      startedAt: this.#lastTurn.startedAt,
      durationMs,
      tokens: result?.usage
        ? (result.usage.input_tokens ?? 0) + (result.usage.output_tokens ?? 0)
        : null,
      contextTokens: result?.usage?.input_tokens ?? null,
      contextWindow: null,
      cost: result?.cost ?? null,
    });
    if (this.#usageTurns.length > 100) this.#usageTurns.shift();
    this.#turnStartedAt = null;
    this.#turnId = null;
    this.#query = null;
    this.#publish();
  }

  #supportedEfforts(model: string): string[] {
    return this.#options.efforts?.[model] ?? [];
  }

  async #hydrate(): Promise<void> {
    const history = await this.history({ direction: "backward", limit: 150 });
    this.#projection.reset();
    if (history) this.#projection.hydrate(history.entries);
  }

  async #writeState(sessionId: string): Promise<void> {
    await mkdir(dirname(this.#options.stateFile), {
      recursive: true,
      mode: 0o700,
    });
    const pending = `${this.#options.stateFile}.${randomUUID()}.tmp`;
    await writeFile(
      pending,
      `${JSON.stringify({
        sessionId,
        model: this.#model,
        effort: this.#effort,
      } satisfies SavedState)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    await rename(pending, this.#options.stateFile);
  }

  #frame(): string {
    return `data: ${JSON.stringify(this.snapshot())}\n\n`;
  }

  #publish(): void {
    if (this.#timer || !this.#listeners.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const frame = this.#frame();
      for (const listener of this.#listeners) listener(frame);
    }, 40);
  }
}

function promptMessage(
  input: PromptInput,
  sessionId: string | null,
  paths: readonly string[],
): AsyncIterable<SDKUserMessage> {
  const content: ContentBlockParam[] = [];
  if (input.text) content.push({ type: "text", text: input.text });
  input.files.forEach((file, index) => {
    if (file.mime.startsWith("image/"))
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: file.mime as
            | "image/jpeg"
            | "image/png"
            | "image/gif"
            | "image/webp",
          data: file.data,
        },
      });
    else if (file.mime === "application/pdf")
      content.push({
        type: "document",
        source: { type: "base64", media_type: file.mime, data: file.data },
        title: file.name,
      });
    else if (isTextFile(file))
      content.push({
        type: "text",
        text: `[Attached file: ${file.name}]\n${Buffer.from(file.data, "base64").toString("utf8")}`,
      });
    else
      content.push({
        type: "text",
        text: `[Attached file: ${file.name}] (${paths[index]})`,
      });
  });
  return {
    async *[Symbol.asyncIterator]() {
      const message: SDKUserMessage = {
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        ...(sessionId ? { session_id: sessionId } : {}),
        uuid: input.id as SDKUserMessage["uuid"],
      };
      yield message;
    },
  };
}

function printable(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function entryText(entry: SessionSnapshot["entries"][number]): string {
  return entry.kind === "tool"
    ? `${entry.title}\n${entry.input}\n${entry.text}`
    : entry.text;
}
