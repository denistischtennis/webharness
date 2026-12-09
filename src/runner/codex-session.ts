import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
import type { CodexItem } from "./codex-projection.ts";
import { CodexProjection } from "./codex-projection.ts";
import { CodexRpc } from "./codex-rpc.ts";
import { logAdapterFailure } from "./diagnostics.ts";
import type {
  HarnessSession,
  PromptAdmission,
  SteerAdmission,
} from "./harness-session.ts";

type Options = {
  cwd: string;
  command: string;
  stateFile: string;
  codexHome: string;
  model: string;
  models: string[];
  efforts?: Record<string, string[]>;
  environment?: NodeJS.ProcessEnv;
};
type Pending = {
  rpcId: number | string;
  view: NonNullable<SessionSnapshot["permission"]>;
};
type ThreadResponse = {
  thread: {
    id: string;
    turns?: { id?: string; status?: string; items?: CodexItem[] }[];
  };
  model?: string;
  reasoningEffort?: string | null;
};
type TurnResponse = {
  turn: { id: string; items?: CodexItem[]; status?: string };
};
type ReviewResponse = TurnResponse & { reviewThreadId: string };

const codexCommands: SessionSnapshot["commands"] = [
  {
    name: "compact",
    description: "Summarize the conversation to free context space.",
    inputHint: null,
    category: "Codex",
  },
  {
    name: "review",
    description: "Review staged, unstaged, and untracked changes.",
    inputHint: null,
    category: "Codex",
  },
];

type Notification = {
  threadId?: string;
  turnId?: string;
  itemId?: string;
  delta?: string;
  message?: string;
  item?: CodexItem;
  turn?: {
    id?: string;
    status?: string;
    items?: CodexItem[];
    error?: { message?: string } | null;
  };
  error?: { message?: string };
  willRetry?: boolean;
  explanation?: string | null;
  plan?: { step?: string; status?: string }[];
};

/** Native `codex app-server` adapter projected onto the public session contract. */
export class CodexSession implements HarnessSession {
  readonly #options: Options;
  readonly #projection: CodexProjection;
  readonly #listeners = new Set<(frame: string) => void>();
  readonly #requests = new Map<string, string>();
  readonly #permissions = new Map<string, Pending>();
  readonly #imagePaths = new Set<string>();
  readonly #pendingDecisions = new Map<
    number | string,
    (value: unknown) => void
  >();
  #process: ChildProcessWithoutNullStreams | null = null;
  #rpc: CodexRpc | null = null;
  #threadId: string | null = null;
  #turnId: string | null = null;
  #starting = false;
  #ready = false;
  #generation = 0;
  #notice: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #configOptions: SessionSnapshot["configOptions"] = [];
  #history: CodexProjection | undefined;
  #tasks: SessionSnapshot["tasks"] = [];

  #commandPending = false;
  #promptPending = false;
  #turnStartedAt: number | null = null;
  #lastTurn: SessionSnapshot["turn"] = null;
  readonly #usageTurns: SessionSnapshot["usageTurns"] = [];
  constructor(options: Options) {
    this.#options = options;
    this.#projection = new CodexProjection(options.cwd);
  }

  get nativeSessionId(): string | null {
    return this.#threadId;
  }

  get busy(): boolean {
    return (
      this.#starting ||
      this.#commandPending ||
      this.#promptPending ||
      this.#turnId !== null ||
      this.#permissions.size > 0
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
        : this.#turnId || this.#commandPending || this.#promptPending
          ? "running"
          : this.#ready
            ? "ready"
            : "interrupted",
      turnId: this.#turnId && isUuid(this.#turnId) ? this.#turnId : null,
      entries: this.#projection.entries,
      permission: this.#permissions.values().next().value?.view ?? null,
      notice: this.#starting
        ? "Connecting to Codex…"
        : (this.#notice ??
          (this.#projection.clipped
            ? "Showing recent entries. The full history is stored by Codex."
            : null)),
      capabilities: { steer: false },
      configOptions: this.#configOptions,
      commands: codexCommands,
      tasks: this.#tasks,
      subagents: this.#projection.subagents,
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
    const generation = ++this.#generation;
    this.#starting = true;
    this.#notice = null;
    this.#projection.reset();
    this.#history = undefined;
    this.#publish();
    let saved = "";
    try {
      saved = await readFile(this.#options.stateFile, "utf8");
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#notice =
          "The stored Codex session could not be read. Starting a new session.";
        this.#publish();
      }
    }
    if (generation !== this.#generation) return false;
    try {
      const child = spawn(this.#options.command, ["app-server"], {
        cwd: this.#options.cwd,
        env: {
          ...(this.#options.environment ?? process.env),
          CODEX_HOME: this.#options.codexHome,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stderr.resume();
      this.#process = child;
      const rpc = new CodexRpc(
        child,
        (method, params) => this.#notification(generation, method, params),
        (rpcId, method, params) =>
          this.#serverRequest(generation, rpcId, method, params),
        (reason) => {
          if (generation === this.#generation && this.#rpc === rpc)
            this.#disconnect(generation, reason.message);
        },
      );
      this.#rpc = rpc;
      await withTimeout(
        rpc.request("initialize", {
          clientInfo: {
            name: "workspace-harness",
            title: "Workspace Harness",
            version: "0.1.0",
          },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        }),
        30_000,
      );
      rpc.notify("initialized", {});
      const response = saved.trim()
        ? await rpc.request<ThreadResponse>("thread/resume", {
            threadId: saved.trim(),
            cwd: this.#options.cwd,
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
            excludeTurns: false,
          })
        : await rpc.request<ThreadResponse>("thread/start", {
            cwd: this.#options.cwd,
            ...(this.#options.model ? { model: this.#options.model } : {}),
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
            ephemeral: false,
          });
      if (generation !== this.#generation) return false;
      this.#threadId = response.thread.id;
      this.#projection.hydrate(response.thread.turns ?? []);
      const model = response.model ?? this.#options.model;
      let effort = response.reasoningEffort ?? null;
      if (!effort) {
        const preferred = this.#defaultEffort(model);
        if (preferred) {
          try {
            await rpc.request("thread/settings/update", {
              threadId: this.#threadId,
              effort: preferred,
            });
            effort = preferred;
          } catch (failure) {
            logAdapterFailure("codex.start.effort", failure);
          }
        }
      }
      this.#setConfig(model, effort);
      if (!saved.trim()) await this.#writeState(response.thread.id);
      this.#ready = true;
      return true;
    } catch (failure) {
      logAdapterFailure("codex.start", failure);
      this.#disconnect(
        generation,
        "Could not open the Codex session. Check the configured model and provider.",
      );
      return false;
    } finally {
      if (generation === this.#generation) {
        this.#starting = false;
        this.#publish();
      }
    }
  }

  async restart(): Promise<boolean> {
    if (this.busy) return false;
    this.#disconnect(
      this.#generation,
      "Codex configuration changed. Reconnecting…",
    );
    return this.start();
  }

  async prompt(input: PromptInput): Promise<PromptAdmission> {
    const key = promptRequestKey(input);
    const previous = this.#requests.get(input.id);
    if (previous !== undefined)
      return previous === key ? "accepted" : "conflict";
    if (!this.#ready || !this.#rpc || !this.#threadId) return "unavailable";
    const command = input.files.length ? null : codexCommand(input.text);
    if (command) return this.#runCommand(input, key, command);
    if (this.busy) return "busy";
    const generation = this.#generation;
    const attachments = await materializeAttachments(
      join(this.#options.cwd, ".uploads"),
      input.files,
    );
    const paths = attachments.map(({ path }) => path);
    if (
      generation !== this.#generation ||
      !this.#ready ||
      !this.#rpc ||
      !this.#threadId
    ) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "unavailable";
    }
    if (this.busy) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "busy";
    }
    this.#promptPending = true;
    const entry = this.#projection.recordUser(
      input.text,
      input.files.map(({ id, name, mime }) => ({ id, name, mime })),
      input.id,
    );
    const imagePaths = input.files.flatMap((file, index) => {
      const path = paths[index];
      return file.mime.startsWith("image/") && path !== undefined ? [path] : [];
    });
    const textInputs = input.files.flatMap((file, index) =>
      file.mime.startsWith("image/")
        ? []
        : isTextFile(file)
          ? [
              {
                type: "text",
                text: `[Attached file: ${file.name}]\n${Buffer.from(file.data, "base64").toString("utf8")}`,
                text_elements: [],
              },
            ]
          : [
              {
                type: "text",
                text: `[Attached file: ${file.name}] (${paths[index]})`,
                text_elements: [],
              },
            ],
    );
    try {
      const response = await this.#rpc.request<TurnResponse>("turn/start", {
        threadId: this.#threadId,
        clientUserMessageId: input.id,
        input: [
          ...(input.text
            ? [{ type: "text", text: input.text, text_elements: [] }]
            : []),
          ...textInputs,
          ...imagePaths.map((path) => ({ type: "localImage", path })),
        ],
      });
      if (generation !== this.#generation) {
        this.#promptPending = false;
        this.#projection.rejectUser(entry);
        for (const { path, created } of attachments)
          if (created) void unlink(path).catch(() => undefined);
        this.#publish();
        return "unavailable";
      }
      for (const path of imagePaths) this.#imagePaths.add(path);
      this.#turnId = response.turn.id;
      this.#turnStartedAt = Date.now();
      this.#lastTurn = null;
      rememberRequest(this.#requests, input.id, key);
      this.#promptPending = false;
      this.#publish();
      return "accepted";
    } catch (failure) {
      logAdapterFailure("codex.prompt", failure);
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      if (generation !== this.#generation) return "unavailable";
      this.#promptPending = false;
      this.#projection.rejectUser(entry);
      this.#notice = "Codex rejected the turn.";
      this.#publish();
      return "unavailable";
    }
  }
  async #runCommand(
    input: PromptInput,
    key: string,
    command: "compact" | "review",
  ): Promise<PromptAdmission> {
    if (!this.#rpc || !this.#threadId || this.busy) return "busy";
    const generation = this.#generation;
    this.#commandPending = true;
    const entry = this.#projection.recordUser(input.text, [], input.id);
    this.#notice = null;
    this.#publish();
    try {
      if (command === "compact") {
        await withTimeout(
          this.#rpc.request("thread/compact/start", {
            threadId: this.#threadId,
          }),
          30_000,
          "Codex command timed out.",
        );
      } else {
        const response = await withTimeout(
          this.#rpc.request<ReviewResponse>("review/start", {
            threadId: this.#threadId,
            delivery: "inline",
            target: { type: "uncommittedChanges" },
          }),
          30_000,
          "Codex command timed out.",
        );
        if (generation !== this.#generation) {
          this.#projection.rejectUser(entry);
          return "unavailable";
        }
        if (!this.#turnId && response.turn.id) {
          this.#turnId = response.turn.id;
          this.#turnStartedAt = Date.now();
          this.#lastTurn = null;
        }
      }
      if (generation !== this.#generation) {
        this.#projection.rejectUser(entry);
        return "unavailable";
      }
      rememberRequest(this.#requests, input.id, key);
      this.#publish();
      return "accepted";
    } catch (failure) {
      logAdapterFailure(`codex.command.${command}`, failure);
      this.#projection.rejectUser(entry);
      if (generation !== this.#generation) return "unavailable";
      this.#commandPending = false;
      this.#notice = `Codex could not run /${command}.`;
      this.#publish();
      return "unavailable";
    }
  }

  async steer(_input: SteerInput): Promise<SteerAdmission> {
    return "unavailable";
  }

  async configure(input: SessionConfigInput): Promise<boolean> {
    if (
      typeof input.value !== "string" ||
      !this.#ready ||
      !this.#rpc ||
      !this.#threadId ||
      this.busy
    )
      return false;
    try {
      if (input.id === "model") {
        if (!this.#options.models.includes(input.value)) return false;
        const current = this.#effort();
        const next = this.#supportedEfforts(input.value).includes(current ?? "")
          ? current
          : this.#defaultEffort(input.value);
        await this.#rpc.request("thread/settings/update", {
          threadId: this.#threadId,
          model: input.value,
          ...(next ? { effort: next } : current ? { effort: null } : {}),
        });
        this.#setConfig(input.value, next);
      } else if (input.id === "effort") {
        const model = this.#currentModel();
        if (!model || !this.#supportedEfforts(model).includes(input.value))
          return false;
        await this.#rpc.request("thread/settings/update", {
          threadId: this.#threadId,
          effort: input.value,
        });
        this.#setConfig(model, input.value);
      } else {
        return false;
      }
      this.#notice = null;
      this.#publish();
      return true;
    } catch (failure) {
      logAdapterFailure("codex.configure", failure);
      this.#notice = "Codex could not change the session settings.";
      this.#publish();
      return false;
    }
  }

  async cancel(id: string): Promise<boolean> {
    if (id !== this.#turnId || !this.#rpc || !this.#threadId) return false;
    try {
      await this.#rpc.request("turn/interrupt", {
        threadId: this.#threadId,
        turnId: id,
      });
      return true;
    } catch (failure) {
      logAdapterFailure("codex.cancel", failure);
      return false;
    }
  }

  async stop(): Promise<boolean> {
    for (const pending of this.#permissions.values())
      this.#pendingDecisions.get(pending.rpcId)?.({ decision: "cancel" });
    const turnId = this.#turnId;
    if (!turnId)
      return !this.#starting && !this.#commandPending && !this.#promptPending;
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
    if (!pending || !this.#rpc) return false;
    const option = pending.view.options.find(({ id }) => id === input.optionId);
    if (!option) return false;
    this.#permissions.delete(input.id);
    const decision =
      option.id === "accept"
        ? "accept"
        : option.id === "acceptForSession"
          ? "acceptForSession"
          : "decline";
    this.#pendingDecisions.get(pending.rpcId)?.({ decision });
    this.#publish();
    return true;
  }

  async #waitUntilStarted(): Promise<void> {
    if (this.#ready) return;
    const deadline = Date.now() + 30_000;
    while (this.#starting && Date.now() < deadline)
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }

  async history(
    input: NativeHistoryInput,
  ): Promise<NativeHistoryResponse | null> {
    await this.#waitUntilStarted();
    if (!this.#rpc || !this.#threadId) return null;
    try {
      let projection = this.#history;
      if (!projection || this.busy) {
        const rpc = this.#rpc;
        const busy = this.busy;
        const response = await rpc.request<ThreadResponse>("thread/read", {
          threadId: this.#threadId,
          includeTurns: true,
        });
        projection = new CodexProjection(this.#options.cwd, Infinity);
        projection.hydrate(response.thread.turns ?? []);
        if (this.#rpc === rpc && !busy && !this.busy)
          this.#history = projection;
      }
      const query = input.query?.toLowerCase();
      const filtered = query
        ? projection.entries.filter((entry) =>
            entryText(entry).toLowerCase().includes(query),
          )
        : projection.entries;
      return historyPage(filtered, input);
    } catch (failure) {
      logAdapterFailure("codex.history", failure);
      return null;
    }
  }

  async deleteNative(removeNative: boolean): Promise<boolean> {
    await this.#waitUntilStarted();
    if (this.busy) return false;
    if (removeNative && this.#rpc && this.#threadId) {
      try {
        await this.#rpc.request("thread/delete", { threadId: this.#threadId });
      } catch (failure) {
        logAdapterFailure("codex.delete", failure);
        return false;
      }
    }
    this.#disconnect(this.#generation, "The session was deleted.");
    await unlink(this.#options.stateFile).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    this.#threadId = null;
    return true;
  }

  close(): void {
    this.#disconnect(this.#generation, "The runner stopped.");
  }

  async #serverRequest(
    generation: number,
    rpcId: number | string,
    method: string,
    raw: unknown,
  ): Promise<unknown> {
    if (generation !== this.#generation) return { decision: "cancel" };
    if (
      method !== "item/commandExecution/requestApproval" &&
      method !== "item/fileChange/requestApproval"
    )
      throw new Error("Unsupported Codex request.");
    const params = raw as {
      threadId?: string;
      turnId?: string;
      command?: string | null;
      reason?: string | null;
      grantRoot?: string | null;
    };
    if (params.threadId !== this.#threadId || params.turnId !== this.#turnId)
      return { decision: "cancel" };
    const id = randomUUID();
    const view: Pending["view"] = {
      id,
      title:
        params.command ??
        params.reason ??
        params.grantRoot ??
        "Codex requests approval",
      options: [
        { id: "accept", label: "Allow once", kind: "allow_once" },
        {
          id: "acceptForSession",
          label: "Allow for session",
          kind: "allow_always",
        },
        { id: "decline", label: "Reject", kind: "reject_once" },
      ],
    };
    this.#permissions.set(id, { rpcId, view });
    const deferred = Promise.withResolvers<unknown>();
    this.#pendingDecisions.set(rpcId, deferred.resolve);
    this.#publish();
    try {
      return await deferred.promise;
    } finally {
      this.#pendingDecisions.delete(rpcId);
      this.#permissions.delete(id);
      this.#publish();
    }
  }

  #notification(generation: number, method: string, raw: unknown): void {
    if (generation !== this.#generation) return;
    const params = raw as Notification;
    if (params.threadId && params.threadId !== this.#threadId) return;
    if (params.turnId && this.#turnId && params.turnId !== this.#turnId) return;
    let changed = false;
    if (method === "turn/started" || method === "turn/completed")
      this.#history = undefined;
    if (method === "turn/started" && params.turn?.id) {
      this.#turnId = params.turn.id;
      this.#turnStartedAt ??= Date.now();
      this.#commandPending = false;
      this.#lastTurn = null;
      changed = true;
    } else if (method === "item/agentMessage/delta" && params.itemId) {
      changed = this.#projection.append(
        "assistant",
        params.itemId,
        params.delta ?? "",
      );
    } else if (method === "item/reasoning/summaryTextDelta" && params.itemId) {
      changed = this.#projection.append(
        "thinking",
        params.itemId,
        params.delta ?? "",
      );
    } else if (method === "turn/plan/updated") {
      this.#tasks = (params.plan ?? []).slice(0, 100).flatMap((item, index) => {
        if (typeof item.step !== "string") return [];
        return [
          {
            id: `task-${index}`,
            content: item.step.slice(0, 2_000),
            status:
              item.status === "completed"
                ? ("completed" as const)
                : item.status === "inProgress"
                  ? ("in_progress" as const)
                  : ("pending" as const),
            priority: null,
            phase: null,
            agentId: null,
            dependsOn: [],
            blockedBy: null,
          },
        ];
      });
      changed = true;
    } else if (
      method === "item/started" ||
      method === "item/completed" ||
      method === "item/commandExecution/outputDelta"
    ) {
      if (params.item) changed = this.#projection.item(params.item);
      else if (params.itemId && params.delta)
        changed = this.#projection.item({
          id: params.itemId,
          type: "commandExecution",
          aggregatedOutput: params.delta,
          status: "inProgress",
        });
    } else if (method === "turn/completed") {
      if (!params.turn?.id || params.turn.id !== this.#turnId) return;
      if (params.turn?.items)
        for (const item of params.turn.items)
          changed = this.#projection.item(item) || changed;
      for (const path of this.#imagePaths)
        void unlink(path).catch(() => undefined);
      this.#imagePaths.clear();
      if (this.#turnStartedAt) {
        this.#lastTurn = {
          startedAt: new Date(this.#turnStartedAt).toISOString(),
          durationMs: Date.now() - this.#turnStartedAt,
          running: false,
        };
        this.#usageTurns.push({
          id: this.#turnId ?? randomUUID(),
          startedAt: this.#lastTurn.startedAt,
          durationMs: this.#lastTurn.durationMs,
          tokens: null,
          contextTokens: null,
          contextWindow: null,
          cost: null,
        });
        if (this.#usageTurns.length > 100) this.#usageTurns.shift();
        this.#turnStartedAt = null;
      }
      this.#turnId = null;
      this.#commandPending = false;
      this.#notice =
        params.turn?.status === "failed"
          ? (params.turn.error?.message ?? "The Codex turn failed.")
          : params.turn?.status === "interrupted"
            ? "The Codex turn was stopped."
            : null;
      changed = true;
    } else if (method === "warning") {
      this.#notice = params.message ?? "Codex reported a warning.";
      changed = true;
    } else if (method === "error") {
      const message = params.error?.message ?? "The Codex turn failed.";
      this.#notice = params.willRetry ? `${message} Retrying…` : message;
      changed = true;
    }
    if (changed) this.#publish();
  }

  async #writeState(threadId: string): Promise<void> {
    await mkdir(dirname(this.#options.stateFile), {
      recursive: true,
      mode: 0o700,
    });
    const pending = join(
      dirname(this.#options.stateFile),
      `${randomUUID()}.tmp`,
    );
    await writeFile(pending, `${threadId}\n`, { mode: 0o600, flag: "wx" });
    await rename(pending, this.#options.stateFile);
  }

  #effort(): string | null {
    const effort = this.#configOptions.find(({ id }) => id === "effort");
    return effort?.type === "select" ? effort.currentValue : null;
  }

  #currentModel(): string | null {
    const model = this.#configOptions.find(({ id }) => id === "model");
    return model?.type === "select" ? model.currentValue : null;
  }

  #supportedEfforts(model: string): string[] {
    return this.#options.efforts?.[model] ?? [];
  }

  #defaultEffort(model: string): string | null {
    const efforts = this.#supportedEfforts(model);
    return efforts.includes("medium") ? "medium" : (efforts[0] ?? null);
  }

  #setConfig(model: string, effort: string | null | undefined): void {
    const supported = this.#supportedEfforts(model);
    const efforts =
      effort && !supported.includes(effort)
        ? [effort, ...supported]
        : supported;
    const current = effort ?? efforts[0] ?? null;
    this.#configOptions = [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: model,
        options: this.#options.models.map((value) => ({ value, name: value })),
      },
      ...(current
        ? [
            {
              type: "select" as const,
              id: "effort",
              name: "Effort",
              category: "thought_level",
              currentValue: current,
              options: efforts.map((value) => ({
                value,
                name: `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`,
              })),
            },
          ]
        : []),
    ];
  }

  #disconnect(generation: number, notice: string): void {
    if (generation !== this.#generation) return;
    ++this.#generation;
    for (const pending of this.#permissions.values())
      this.#pendingDecisions.get(pending.rpcId)?.({ decision: "cancel" });
    this.#pendingDecisions.clear();
    this.#permissions.clear();
    this.#commandPending = false;
    this.#promptPending = false;
    this.#turnId = null;
    if (this.#turnStartedAt) {
      this.#lastTurn = {
        startedAt: new Date(this.#turnStartedAt).toISOString(),
        durationMs: Date.now() - this.#turnStartedAt,
        running: false,
      };
      this.#turnStartedAt = null;
    }
    this.#ready = false;
    this.#starting = false;
    this.#rpc?.close();
    this.#history = undefined;
    this.#rpc = null;
    if (this.#process?.exitCode === null) this.#process.kill("SIGTERM");
    for (const path of this.#imagePaths)
      void unlink(path).catch(() => undefined);
    this.#imagePaths.clear();
    this.#process = null;
    this.#notice = notice;
    this.#publish();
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

function entryText(entry: SessionSnapshot["entries"][number]): string {
  return entry.kind === "tool"
    ? `${entry.title}\n${entry.input}\n${entry.text}`
    : entry.text;
}

function codexCommand(text: string): "compact" | "review" | null {
  const match = /^\/(compact|review)\s*$/.exec(text);
  return (match?.[1] as "compact" | "review" | undefined) ?? null;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message = "Codex startup timed out.",
): Promise<T> {
  const { promise: deadline, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => reject(new Error(message)), ms);
  timer.unref();
  // Clear the timer when the work settles without delaying the race result.
  promise.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer),
  );
  return Promise.race([promise, deadline]);
}
