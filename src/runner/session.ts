import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  type ClientConnection,
  type ContentBlock,
  client,
  type McpServer,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { fileUri, materializeAttachments } from "../shared/files.ts";
import {
  isTextFile,
  type PermissionInput,
  type PromptInput,
  type SessionConfigInput,
  type SessionSnapshot,
  type SteerInput,
  type SubagentActionInput,
} from "../shared/session.ts";
import type {
  NativeHistoryInput,
  NativeHistoryResponse,
} from "../shared/session-lifecycle.ts";
import { promptRequestKey, rememberRequest } from "./attachment-key.ts";
import type { HarnessSession, PromptAdmission } from "./harness-session.ts";
import { deleteOmpSession, readOmpSessionPage } from "./native-session.ts";
import { Projection } from "./projection.ts";

const DEFAULT_TURN_STALL_MS = 10 * 60_000;
type Options = {
  cwd: string;
  command: string;
  stateFile: string;
  mcpServers: McpServer[];
  agentDir?: string;
  environment?: NodeJS.ProcessEnv;
  agentName?: string;
  commandArgs?: readonly string[];
  deleteMethod?: string;
  deleteFallback?: (sessionId: string) => Promise<boolean>;
  turnStallMs?: number;
  commandCategories: (
    names: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
};
type Permission = NonNullable<SessionSnapshot["permission"]>;
type Pending = {
  view: Permission;
  resolve: (decision: RequestPermissionResponse) => void;
};
type SteeringResponse =
  | { outcome: "injected"; queue: "steering" | "followUp" }
  | { outcome: "promptRequired"; queue: "steering" | "followUp" }
  | { outcome: "failed"; reason: string };

function configOptions(
  options: SessionConfigOption[] | null | undefined,
): SessionSnapshot["configOptions"] {
  return (options ?? []).map((option) =>
    option.type === "boolean"
      ? {
          type: "boolean" as const,
          id: option.id,
          name: option.name,
          category: option.category ?? null,
          currentValue: option.currentValue,
        }
      : {
          type: "select" as const,
          id: option.id,
          name: option.name,
          category: option.category ?? null,
          currentValue: option.currentValue,
          options: option.options.flatMap((entry) =>
            "options" in entry ? entry.options : [entry],
          ),
        },
  );
}

function commands(
  available: {
    name: string;
    description: string;
    input?: { hint: string } | null;
    _meta?: Record<string, unknown> | null;
  }[],
  categories: ReadonlyMap<string, string>,
): SessionSnapshot["commands"] {
  return available.map(({ name, description, input, _meta }) => {
    const candidate = _meta?.category ?? _meta?.source ?? _meta?.kind;
    return {
      name,
      description,
      inputHint: input?.hint ?? null,
      category:
        (typeof candidate === "string" && candidate.trim()
          ? candidate.trim()
          : categories.get(name)) ?? "Commands",
    };
  });
}

/**
 * Builds ACP content for a prompt whose attachments were already written to
 * disk (one path per file, same order). Images stay inline for vision, text
 * files embed their content plus the real URI, other files become links.
 */
export function promptBlocks(
  input: PromptInput,
  paths: readonly string[],
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (input.text) blocks.push({ type: "text", text: input.text });
  input.files.forEach((file, index) => {
    const uri = fileUri(paths[index] ?? file.name);
    if (file.mime.startsWith("image/")) {
      blocks.push({ type: "image", data: file.data, mimeType: file.mime });
    } else if (isTextFile(file)) {
      blocks.push({
        type: "resource",
        resource: {
          uri,
          mimeType: file.mime || "text/plain",
          text: Buffer.from(file.data, "base64").toString("utf8"),
        },
      });
    } else {
      blocks.push({
        type: "resource_link",
        name: basename(file.name),
        uri,
        mimeType: file.mime || "application/octet-stream",
      });
    }
  });
  return blocks;
}
export class Session implements HarnessSession {
  readonly #options: Options;
  readonly #projection: Projection;
  readonly #listeners = new Set<(frame: string) => void>();
  readonly #requests = new Map<string, string>();
  readonly #permissions = new Map<string, Pending>();
  #connection: ClientConnection | null = null;
  #kill: (() => void) | null = null;
  #sessionId: string | null = null;
  #deleteSupported = false;
  #steerSupported = false;
  #generation = 0;
  #starting = false;
  #ready = false;
  #turnId: string | null = null;
  #notice: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #turnStallToken = 0;
  #turnStallTimer: ReturnType<typeof setTimeout> | null = null;
  #configOptions: SessionSnapshot["configOptions"] = [];
  #commands: SessionSnapshot["commands"] = [];
  #usage: SessionSnapshot["usage"] = null;
  #turnUsageStart: SessionSnapshot["usage"] = null;
  #turnStartedAt: number | null = null;
  #lastTurn: SessionSnapshot["turn"] = null;
  readonly #usageTurns: SessionSnapshot["usageTurns"] = [];

  constructor(options: Options) {
    this.#options = options;
    this.#projection = new Projection(options.cwd);
  }
  #clearTurnStall() {
    this.#turnStallToken += 1;
    if (this.#turnStallTimer) {
      clearTimeout(this.#turnStallTimer);
      this.#turnStallTimer = null;
    }
  }
  #armTurnStall(generation: number) {
    this.#clearTurnStall();
    const ms = this.#options.turnStallMs ?? DEFAULT_TURN_STALL_MS;
    if (!(ms > 0)) return;
    const token = this.#turnStallToken;
    const timer = setTimeout(() => {
      if (token !== this.#turnStallToken || generation !== this.#generation)
        return;
      this.#turnStallTimer = null;
      if (this.#turnId && !this.#permissions.size)
        this.#finish(
          generation,
          "The turn stopped responding. Check the model and provider configuration.",
          this.#turnId,
        );
    }, ms);
    timer.unref?.();
    this.#turnStallTimer = timer;
  }
  #touchActivity(generation: number) {
    if (generation !== this.#generation) return;
    if (this.#turnId) this.#armTurnStall(generation);
  }

  /** The native session id once the ACP handshake completed. */
  get nativeSessionId(): string | null {
    return this.#sessionId;
  }

  snapshot(): SessionSnapshot {
    const agentName = this.#options.agentName ?? "omp";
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
        ? `Connecting to ${agentName}…`
        : (this.#notice ??
          (this.#projection.clipped
            ? `Showing recent entries. The full history is stored by ${agentName}.`
            : null)),
      capabilities: { steer: this.#steerSupported },
      configOptions: this.#configOptions,
      commands: this.#commands,
      tasks: this.#projection.tasks,
      subagents: this.#projection.subagents,
      usage: this.#usage,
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

  get busy(): boolean {
    return (
      this.#turnId !== null || this.#permissions.size > 0 || this.#starting
    );
  }

  get ready(): boolean {
    return this.#ready;
  }

  get starting(): boolean {
    return this.#starting;
  }

  async restart(): Promise<boolean> {
    if (this.busy) return false;
    this.#disconnect(
      this.#generation,
      "Harness settings changed. Reconnecting…",
    );
    return this.start();
  }

  subscribe(listener: (frame: string) => void) {
    this.#listeners.add(listener);
    listener(this.#frame());
    return () => this.#listeners.delete(listener);
  }

  #frame() {
    return `data: ${JSON.stringify(this.snapshot())}\n\n`;
  }

  #publish() {
    if (this.#timer || !this.#listeners.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#listeners.size) return;
      const frame = this.#frame();
      for (const listener of this.#listeners) listener(frame);
    }, 40);
  }

  async start() {
    if (this.#starting || this.#ready) return false;
    const generation = ++this.#generation;
    this.#starting = true;
    this.#notice = null;
    this.#projection.reset();
    this.#publish();
    const {
      cwd,
      command,
      stateFile,
      mcpServers,
      agentDir,
      environment = globalThis.process.env,
    } = this.#options;
    const agentName = this.#options.agentName ?? "omp";
    const commandArgs = this.#options.commandArgs ?? ["acp"];
    let connected = false;
    try {
      const saved = await readFile(stateFile, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        },
      );
      if (generation !== this.#generation) return false;
      const process = spawn(command, commandArgs, {
        cwd,
        env: agentDir
          ? { ...environment, PI_CODING_AGENT_DIR: agentDir }
          : environment,
        stdio: ["pipe", "pipe", "ignore"],
      });
      this.#kill = () => {
        if (
          !process.pid ||
          process.exitCode !== null ||
          process.signalCode !== null
        )
          return;
        process.kill("SIGTERM");
        const timer = setTimeout(() => process.kill("SIGKILL"), 2000);
        process.once("exit", () => clearTimeout(timer));
      };
      process.once("error", () =>
        this.#disconnect(
          generation,
          `Could not start ${agentName}. Check the runner configuration.`,
        ),
      );
      const link = client()
        .onNotification("session/update", ({ params }) => {
          if (
            generation !== this.#generation ||
            params.sessionId !== this.#sessionId
          )
            return;
          this.#touchActivity(generation);
          if (params.update.sessionUpdate === "config_option_update") {
            this.#configOptions = configOptions(params.update.configOptions);
            this.#publish();
          } else if (params.update.sessionUpdate === "usage_update") {
            this.#usage = {
              used: Math.max(0, Math.round(params.update.used)),
              size: Math.max(1, Math.round(params.update.size)),
              cost:
                params.update.cost?.currency === "USD"
                  ? Math.max(0, params.update.cost.amount)
                  : null,
            };
            this.#publish();
          } else if (
            params.update.sessionUpdate === "available_commands_update"
          ) {
            const available = params.update.availableCommands;
            void this.#options
              .commandCategories(available.map(({ name }) => name))
              .then((categories) => {
                if (generation !== this.#generation) return;
                this.#commands = commands(available, categories);
                this.#publish();
              });
          } else if (this.#projection.update(params.update)) this.#publish();
        })
        .onRequest("session/request_permission", ({ params, signal }) => {
          if (
            generation !== this.#generation ||
            params.sessionId !== this.#sessionId ||
            !this.#turnId ||
            signal.aborted
          )
            return { outcome: { outcome: "cancelled" } };
          const id = randomUUID();
          const { promise, resolve } =
            Promise.withResolvers<RequestPermissionResponse>();
          const cancel = () =>
            this.#settle(id, { outcome: { outcome: "cancelled" } });
          const view: Permission = {
            id,
            title: params.toolCall.title ?? "Tool requires approval",
            options: params.options.map((option) => ({
              id: option.optionId,
              label: option.name,
              kind: option.kind,
            })),
          };
          this.#permissions.set(id, {
            view,
            resolve: (decision) => {
              signal.removeEventListener("abort", cancel);
              resolve(decision);
            },
          });
          signal.addEventListener("abort", cancel, { once: true });
          this.#publish();
          return promise;
        })
        .connect(
          ndJsonStream(
            Writable.toWeb(process.stdin),
            Readable.toWeb(process.stdout) as ReadableStream<Uint8Array>,
          ),
        );
      this.#connection = link;
      const deadline = setTimeout(
        () =>
          this.#disconnect(
            generation,
            `${agentName} did not finish its startup handshake.`,
          ),
        30_000,
      );
      void link.closed.then(() =>
        this.#disconnect(
          generation,
          `The ${agentName} process disconnected. No prompt was replayed.`,
        ),
      );
      try {
        const init = await link.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
        });
        if (init.protocolVersion !== PROTOCOL_VERSION)
          throw new Error("Unsupported ACP version");
        this.#deleteSupported =
          init.agentCapabilities?.sessionCapabilities?.delete != null;
        const steering = init._meta?.steering;
        this.#steerSupported =
          typeof steering === "object" &&
          steering !== null &&
          "supported" in steering &&
          steering.supported === true;
        if (saved.trim()) {
          if (!init.agentCapabilities?.loadSession)
            throw new Error(`${agentName} does not support session/load`);
          this.#sessionId = saved.trim();
          const response = await link.agent.request("session/load", {
            sessionId: this.#sessionId,
            cwd,
            mcpServers,
          });
          this.#configOptions = configOptions(response.configOptions);
        } else {
          const response = await link.agent.request("session/new", {
            cwd,
            mcpServers,
          });
          this.#sessionId = response.sessionId;
          this.#configOptions = configOptions(response.configOptions);
          await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
          const pending = join(dirname(stateFile), `${randomUUID()}.tmp`);
          await writeFile(pending, `${response.sessionId}\n`, {
            mode: 0o600,
            flag: "wx",
          });
          await rename(pending, stateFile);
        }
        if (generation !== this.#generation) return false;
        this.#projection.boundary();
        this.#ready = true;
        connected = true;
      } finally {
        clearTimeout(deadline);
      }
    } catch {
      this.#disconnect(
        generation,
        `Could not open the ${agentName} session. Check the configured workspace and provider setup.`,
      );
    } finally {
      if (generation === this.#generation) {
        this.#starting = false;
        this.#publish();
      }
    }
    return connected;
  }

  #disconnect(generation: number, notice: string) {
    if (generation !== this.#generation) return;
    ++this.#generation;
    this.#ready = false;
    this.#starting = false;
    this.#turnId = null;
    this.#clearTurnStall();
    this.#settleAll();
    this.#connection?.close();
    this.#connection = null;
    this.#kill?.();
    this.#kill = null;
    if (this.#turnStartedAt) {
      this.#lastTurn = {
        startedAt: new Date(this.#turnStartedAt).toISOString(),
        durationMs: Date.now() - this.#turnStartedAt,
        running: false,
      };
      this.#turnStartedAt = null;
      this.#turnUsageStart = null;
    }
    this.#notice = notice;
    this.#publish();
  }

  async prompt(input: PromptInput): Promise<PromptAdmission> {
    const key = promptRequestKey(input);
    const previous = this.#requests.get(input.id);
    if (previous !== undefined)
      return previous === key ? "accepted" : "conflict";
    if (!this.#ready || !this.#connection || !this.#sessionId)
      return "unavailable";
    if (this.#turnId) return "busy";
    const generation = this.#generation;
    const attachments = await materializeAttachments(
      join(this.#options.cwd, ".uploads"),
      input.files,
    );
    const paths = attachments.map(({ path }) => path);
    if (
      generation !== this.#generation ||
      !this.#ready ||
      !this.#connection ||
      !this.#sessionId
    ) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "unavailable";
    }
    if (this.#turnId) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "busy";
    }
    rememberRequest(this.#requests, input.id, key);
    this.#turnId = input.id;
    this.#armTurnStall(generation);
    this.#turnStartedAt = Date.now();
    this.#turnUsageStart = this.#usage ? { ...this.#usage } : null;
    this.#lastTurn = null;
    this.#projection.recordUser(
      input.text,
      input.files.map(({ id, name, mime }) => ({ id, name, mime })),
      input.id,
    );
    this.#publish();
    void this.#connection.agent
      .request("session/prompt", {
        sessionId: this.#sessionId,
        prompt: promptBlocks(input, paths),
      })
      .then(
        ({ stopReason }) =>
          this.#finish(
            generation,
            stopReason === "cancelled" ? "Turn stopped." : null,
            input.id,
          ),
        () =>
          this.#finish(
            generation,
            "The turn failed. Check the model and provider configuration.",
            input.id,
          ),
      );
    return "accepted";
  }
  async steer(input: SteerInput) {
    const key = promptRequestKey(input);
    const previous = this.#requests.get(input.id);
    if (previous !== undefined)
      return previous === key ? "accepted" : "conflict";
    if (
      !this.#steerSupported ||
      !this.#turnId ||
      !this.#ready ||
      !this.#connection ||
      !this.#sessionId
    )
      return "unavailable";
    const generation = this.#generation;
    const turnId = this.#turnId;
    const attachments = await materializeAttachments(
      join(this.#options.cwd, ".uploads"),
      input.files,
    );
    const paths = attachments.map(({ path }) => path);
    if (
      generation !== this.#generation ||
      turnId !== this.#turnId ||
      !this.#ready ||
      !this.#connection ||
      !this.#sessionId
    ) {
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      return "unavailable";
    }
    const entry = this.#projection.recordUser(
      input.text,
      input.files.map(({ id, name, mime }) => ({ id, name, mime })),
      input.id,
    );
    this.#publish();
    try {
      const response = await this.#connection.agent.request<SteeringResponse>(
        "_session/steering",
        {
          sessionId: this.#sessionId,
          prompt: promptBlocks(input, paths),
          _meta: { steering: { queue: input.queue } },
        },
      );
      if (response.outcome === "promptRequired") {
        // The agent confirms that no turn is active. Drop the stale turn and
        // submit the same message as a normal prompt instead of losing it.
        this.#projection.rejectUser(entry);
        for (const { path, created } of attachments)
          if (created) void unlink(path).catch(() => undefined);
        const staleTurn = this.#turnId;
        if (staleTurn) this.#finish(this.#generation, null, staleTurn);
        else this.#publish();
        return (await this.prompt(input)) === "accepted"
          ? "accepted"
          : "unavailable";
      }
      if (response.outcome !== "injected") {
        this.#projection.rejectUser(entry);
        for (const { path, created } of attachments)
          if (created) void unlink(path).catch(() => undefined);
        this.#publish();
        return "unavailable";
      }
      rememberRequest(this.#requests, input.id, key);
      return "accepted";
    } catch {
      this.#projection.rejectUser(entry);
      for (const { path, created } of attachments)
        if (created) void unlink(path).catch(() => undefined);
      this.#publish();
      return "unavailable";
    }
  }

  async configure(input: SessionConfigInput): Promise<boolean> {
    // omp applies model and effort changes to the next provider request, so a
    // running turn must not block the selector.
    if (!this.#ready || !this.#connection || !this.#sessionId) return false;
    const option = this.#configOptions.find(({ id }) => id === input.id);
    if (
      !option ||
      typeof input.value !== typeof option.currentValue ||
      (option.type === "select" &&
        !option.options.some(({ value }) => value === input.value))
    )
      return false;
    try {
      const response = await this.#connection.agent.request(
        "session/set_config_option",
        typeof input.value === "boolean"
          ? {
              sessionId: this.#sessionId,
              configId: input.id,
              type: "boolean",
              value: input.value,
            }
          : {
              sessionId: this.#sessionId,
              configId: input.id,
              value: input.value,
            },
      );
      this.#configOptions = configOptions(response.configOptions);
      this.#publish();
      return true;
    } catch {
      return false;
    }
  }
  #finish(generation: number, notice: string | null, turnId: string | null) {
    if (
      generation !== this.#generation ||
      !this.#connection ||
      this.#connection.signal.aborted ||
      turnId !== this.#turnId
    )
      return;
    this.#clearTurnStall();
    this.#settleAll();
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
        tokens:
          this.#usage && this.#turnUsageStart
            ? Math.max(0, this.#usage.used - this.#turnUsageStart.used)
            : (this.#usage?.used ?? null),
        contextTokens: this.#usage?.used ?? null,
        contextWindow: this.#usage?.size ?? null,
        cost:
          this.#usage?.cost !== null &&
          this.#usage?.cost !== undefined &&
          this.#turnUsageStart?.cost !== null &&
          this.#turnUsageStart?.cost !== undefined
            ? Math.max(0, this.#usage.cost - this.#turnUsageStart.cost)
            : (this.#usage?.cost ?? null),
      });
      if (this.#usageTurns.length > 100) this.#usageTurns.shift();
      this.#turnStartedAt = null;
      this.#turnUsageStart = null;
    }
    this.#turnId = null;
    this.#notice = notice;
    this.#projection.boundary();
    this.#publish();
  }

  async cancel(id: string) {
    if (id !== this.#turnId || !this.#connection || !this.#sessionId)
      return false;
    try {
      await this.#connection.agent.notify("session/cancel", {
        sessionId: this.#sessionId,
      });
      if (id === this.#turnId) this.#settleAll();
      return true;
    } catch {
      return false;
    }
  }

  async stop(): Promise<boolean> {
    if (this.#permissions.size) this.#settleAll();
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

  reply(input: PermissionInput) {
    const pending = this.#permissions.values().next().value;
    if (
      !pending ||
      input.id !== pending.view.id ||
      !pending.view.options.some((option) => option.id === input.optionId)
    )
      return false;
    this.#settle(input.id, {
      outcome: { outcome: "selected", optionId: input.optionId },
    });
    return true;
  }

  #settle(id: string, decision: RequestPermissionResponse) {
    const pending = this.#permissions.get(id);
    if (!pending) return;
    this.#permissions.delete(id);
    pending.resolve(decision);
    this.#publish();
  }

  #settleAll() {
    for (const id of this.#permissions.keys())
      this.#settle(id, { outcome: { outcome: "cancelled" } });
  }

  async history(
    input: NativeHistoryInput,
  ): Promise<NativeHistoryResponse | null> {
    if (!this.#options.agentDir || !this.#sessionId) return null;
    const page = await readOmpSessionPage(
      this.#options.agentDir,
      this.#sessionId,
      input,
    );
    if (page?.usage && !this.#usage) {
      // ACP does not always announce usage after session/load. Recover the
      // last known context occupancy from the native transcript instead of
      // showing an empty context control after a reload.
      this.#usage = {
        used: page.usage.used,
        size: null,
        cost: page.usage.cost,
      };
      this.#publish();
    }
    return page;
  }

  async deleteNative(removeNative: boolean): Promise<boolean> {
    if (this.#turnId || this.#permissions.size) return false;
    const nativeSessionId = this.#sessionId;
    let deletedRemotely = false;
    if (removeNative && nativeSessionId !== null) {
      const method =
        this.#connection &&
        (this.#deleteSupported ? "session/delete" : this.#options.deleteMethod);
      if (method) {
        try {
          await this.#connection?.agent.request<unknown, { sessionId: string }>(
            method,
            { sessionId: nativeSessionId },
          );
          deletedRemotely = true;
        } catch {
          if (!this.#options.deleteFallback) return false;
        }
      }
      if (!deletedRemotely && this.#options.deleteFallback)
        deletedRemotely = await this.#options.deleteFallback(nativeSessionId);
    }
    this.#disconnect(this.#generation, "The session was deleted.");
    // A disconnected or older agent cannot delete through ACP; remove the
    // native transcript directly so the chat never claims a deletion it did
    // not perform. A never-started session has no transcript to remove.
    if (
      removeNative &&
      nativeSessionId !== null &&
      !deletedRemotely &&
      (!this.#options.agentDir ||
        !(await deleteOmpSession(this.#options.agentDir, nativeSessionId)))
    ) {
      return false;
    }
    await unlink(this.#options.stateFile).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    this.#sessionId = null;
    this.#steerSupported = false;
    return true;
  }

  close() {
    this.#disconnect(this.#generation, "The runner stopped.");
  }
}
