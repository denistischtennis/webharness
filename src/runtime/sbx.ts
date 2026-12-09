import { type ChildProcess, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readdir, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import type { HarnessId } from "../shared/harness.ts";
import { workspaceId } from "../shared/portal.ts";
import type {
  RuntimeDiagnostic,
  WorkspaceRegistrationInput,
} from "../shared/runtime.ts";
import { sessionSnapshot } from "../shared/session.ts";
import {
  ConflictError,
  type WorkspaceHandle,
  type WorkspaceRuntime,
  type WorkspaceStatusValue,
} from "./backend.ts";
import { containerPaths } from "./config.ts";

/** The sbx CLI itself could not be started. */
export class SbxUnavailableError extends Error {
  override readonly name = "SbxUnavailableError";
}

/** An sbx command ran but reported a failure; never carries raw output. */
export class SbxCommandError extends Error {
  override readonly name = "SbxCommandError";
  readonly exitCode: number | null;
  constructor(exitCode: number | null) {
    super(
      `The sandbox command failed${exitCode === null ? "" : ` (exit ${exitCode})`}.`,
    );
    this.exitCode = exitCode;
  }
}

export interface SbxConfig {
  socketPath: string;
  sbxBin: string;
  template: string;
  defaultBundle: string;
  cpus: number;
  memory: string;
  vpnDns: string;
  baseDns: string;
  toolArchivesRoot?: string;
  idleStopMs: number;
  modelGatewayUrl?: string;
  modelGatewaySecret?: string;
  harnesses: Map<string, HarnessId>;
  accounts: Map<string, string>;
  workspacePorts: Map<string, string[]>;
  workspaceVpn: Map<string, { enabled: boolean; config: string; auth: string }>;
}

interface SandboxInfo {
  name: string;
  state: string;
  image?: string;
  image_digest?: string;
}

interface IdleState {
  lastActivity: number;
  connections: number;
}

/** Observed workspace state, reused for fast paths until it goes stale. */
interface WorkspaceHealth {
  checkedAt: number;
  runnerCheckedAt: number;
  status: WorkspaceStatusValue;
  runner: "ok" | "unavailable" | "stopped";
  sessions: Set<string>;
}

const maxOutput = 4 * 1024 * 1024;

/** How long an observed workspace state stays trusted for fast paths. */
const healthTtlMs = 30_000;

/** Deterministic per-workspace model-gateway credential. */
function workspaceKey(secret: string, id: string): string {
  return `wh_${id}_${createHmac("sha256", secret).update(id).digest("base64url")}`;
}

/** One archive file's identity for the copied-archive stamp. */
export interface ToolArchiveFile {
  readonly name: string;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

/**
 * Stable content stamp for tool archives. Nanosecond mtimes make same-size
 * edits visible; stringifying bigints avoids precision loss.
 */
export function toolArchiveStamp(files: readonly ToolArchiveFile[]): string {
  const parts = files.map(
    (file) => `${file.name}:${file.size.toString()}:${file.mtimeNs.toString()}`,
  );
  return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
}

/** Parse the sbx-specific runtime environment; Docker settings are ignored. */
export function parseSbxConfig(env: NodeJS.ProcessEnv): SbxConfig {
  const socketPath = env.WH_RUNTIME_SOCKET ?? "";
  if (!socketPath.startsWith("/")) {
    throw new Error("WH_RUNTIME_SOCKET must be an absolute path.");
  }
  const template = env.WH_SBX_TEMPLATE ?? "workspace-harness-sbx:local";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(template)) {
    throw new Error("WH_SBX_TEMPLATE must be an image reference.");
  }
  const defaultBundle =
    env.WH_DEFAULT_BUNDLE ?? "/opt/workspace-harness/defaults/v2";
  const memory = env.WH_SBX_MEMORY ?? "8g";
  if (!/^[1-9][0-9]*[mg]$/i.test(memory)) {
    throw new Error("WH_SBX_MEMORY must use binary units such as 8g.");
  }
  const rawCpus = env.WH_SBX_CPUS ?? "0";
  if (!/^[0-9]+$/.test(rawCpus)) {
    throw new Error("WH_SBX_CPUS must be a non-negative integer.");
  }
  const vpnDns = env.WH_SBX_VPN_DNS ?? "10.98.0.1";
  if (isIP(vpnDns) === 0)
    throw new Error("WH_SBX_VPN_DNS must be an IP address.");
  const baseDns = env.WH_SBX_BASE_DNS ?? "1.1.1.1";
  if (isIP(baseDns) === 0)
    throw new Error("WH_SBX_BASE_DNS must be an IP address.");
  const toolArchivesRoot = env.WH_GLOBAL_TOOLS_ROOT;
  if (toolArchivesRoot && !isAbsolute(toolArchivesRoot))
    throw new Error("WH_GLOBAL_TOOLS_ROOT must be an absolute path.");
  const idleMinutes = Number(env.WH_IDLE_STOP_MINUTES ?? "30");
  if (!Number.isFinite(idleMinutes) || idleMinutes < 0)
    throw new Error("WH_IDLE_STOP_MINUTES must be a non-negative number.");
  const modelGatewayUrl = env.WH_MODEL_GATEWAY_URL;
  const modelGatewaySecret = env.WH_GATEWAY_SECRET;
  if ((modelGatewayUrl === undefined) !== (modelGatewaySecret === undefined)) {
    throw new Error(
      "WH_MODEL_GATEWAY_URL and WH_GATEWAY_SECRET must be configured together.",
    );
  }
  if (modelGatewayUrl && !URL.canParse(modelGatewayUrl)) {
    throw new Error("WH_MODEL_GATEWAY_URL must be an absolute URL.");
  }
  return {
    socketPath,
    sbxBin: env.WH_SBX_BIN ?? "sbx",
    template,
    defaultBundle,
    cpus: Number(rawCpus),
    memory,
    vpnDns,
    baseDns,
    toolArchivesRoot,
    idleStopMs: idleMinutes * 60_000,
    modelGatewayUrl,
    modelGatewaySecret,
    harnesses: new Map(),
    accounts: new Map(),
    workspacePorts: new Map(),
    workspaceVpn: new Map(),
  };
}

function sandboxName(id: string): string {
  return `wh-${id}`;
}

/**
 * The provisioned shell template keeps the runner at the image paths but uses
 * the shell kit's `agent` account (uid 1000) as its in-VM user. Pin every path
 * the runner and its child processes derive from the environment, taking the
 * values from `containerPaths` so the host and the VM cannot drift apart.
 */
function sandboxEnvironment(config: SbxConfig): Record<string, string> {
  return {
    HOME: containerPaths.home,
    WH_WORKSPACE: containerPaths.workspace,
    WH_STATE_DIR: containerPaths.stateDir,
    PI_CODING_AGENT_DIR: `${containerPaths.home}/.omp/agent`,
    WH_DEFAULT_BUNDLE: config.defaultBundle,
    WH_OMP_BIN: "omp",
    NODE_PATH: "/usr/local/lib/node_modules",
    PATH: "/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
    // The sandbox proxy is for sbx's policy engine; the workspace must reach
    // the model gateway directly (and through its own VPN), so clients bypass
    // it.
    NO_PROXY: "*",
    no_proxy: "*",
  };
}

/** Run one sbx invocation and capture stdout; nonzero exits become errors. */
function runSbx(
  sbxBin: string,
  args: readonly string[],
  input?: string,
  timeoutMs = 120_000,
): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(sbxBin, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const deadline = setTimeout(() => {
    if (!fail()) return;
    child.kill("SIGKILL");
    reject(new SbxCommandError(null));
  }, timeoutMs);
  deadline.unref();
  const fail = () => {
    if (settled) return false;
    settled = true;
    return true;
  };
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (!fail()) return;
    clearTimeout(deadline);
    reject(
      error.code === "ENOENT"
        ? new SbxUnavailableError("The sbx command is not available.")
        : new SbxCommandError(null),
    );
  });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxOutput) {
      if (fail()) {
        child.kill("SIGKILL");
        reject(new SbxCommandError(null));
      }
      return;
    }
    chunks.push(chunk);
  });
  child.stderr.resume();
  child.on("close", (code) => {
    clearTimeout(deadline);
    if (!fail()) return;
    if (code === 0) resolve(Buffer.concat(chunks));
    else reject(new SbxCommandError(code));
  });
  if (input === undefined) child.stdin.end();
  else {
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return promise;
}

/** Execute inside a sandbox without turning a nonzero status into an error. */
function execRaw(
  sbxBin: string,
  name: string,
  argv: readonly string[],
  input?: string,
  user: "agent" | "root" = "root",
  timeoutMs = 120_000,
  environment: readonly string[] = [],
): Promise<{ code: number | null; stdout: Buffer }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: number | null;
    stdout: Buffer;
  }>();
  const child = spawn(
    sbxBin,
    [
      "exec",
      ...(user === "root" ? ["-u", "root"] : []),
      ...environment.flatMap((value) => ["--env", value]),
      "-i",
      name,
      "--",
      ...argv,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const deadline = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.kill("SIGKILL");
    reject(new SbxCommandError(null));
  }, timeoutMs);
  deadline.unref();
  child.on("error", (error: NodeJS.ErrnoException) => {
    settled = true;
    clearTimeout(deadline);
    reject(
      error.code === "ENOENT"
        ? new SbxUnavailableError("The sbx command is not available.")
        : new SbxCommandError(null),
    );
  });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= maxOutput) chunks.push(chunk);
  });
  child.stderr.resume();
  child.on("close", (code) => {
    clearTimeout(deadline);
    if (!settled) resolve({ code, stdout: Buffer.concat(chunks) });
  });
  if (input === undefined) child.stdin.end();
  else {
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return promise;
}

/** Probe the runner's private socket from inside the sandbox. */
async function runnerResponds(sbxBin: string, name: string): Promise<boolean> {
  const probe = await execRaw(
    sbxBin,
    name,
    [
      "node",
      "-e",
      `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/diagnostic" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); q.on("error", () => process.exit(1)); q.end();`,
    ],
    undefined,
    "agent",
  ).catch(() => null);
  return probe?.code === 0;
}

/**
 * One autonomous microVM per workspace. The sandbox owns its root filesystem,
 * Docker daemon, agent processes and session history; the host only creates,
 * starts, stops, deletes, and proxies into it.
 */
export class SbxWorkspaceManager implements WorkspaceRuntime {
  readonly #config: SbxConfig;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #idle = new Map<string, IdleState>();
  readonly #autoStop = new Map<string, boolean>();
  readonly #vpnHashes = new Map<string, string>();
  readonly #gatewayEnv = new Map<string, string>();
  readonly #health = new Map<string, WorkspaceHealth>();
  #idleTimer: NodeJS.Timeout | undefined;
  #templateDigest: string | undefined;

  constructor(config: SbxConfig) {
    this.#config = config;
    if (config.idleStopMs > 0) {
      const interval = Math.max(1_000, Math.min(config.idleStopMs, 60_000));
      this.#idleTimer = setInterval(() => {
        void this.sweepIdle().catch(() => undefined);
      }, interval);
      this.#idleTimer.unref();
    }
  }

  #state(id: string): IdleState {
    let state = this.#idle.get(id);
    if (!state) {
      state = { lastActivity: Date.now(), connections: 0 };
      this.#idle.set(id, state);
    }
    return state;
  }

  async register(input: WorkspaceRegistrationInput): Promise<void> {
    this.#config.harnesses.set(input.id, input.harness);
    this.#config.accounts.set(input.id, input.accountId);
    if (input.ports.length)
      this.#config.workspacePorts.set(input.id, input.ports);
    else this.#config.workspacePorts.delete(input.id);
    this.#config.workspaceVpn.set(input.id, {
      enabled: input.vpnEnabled,
      config: input.vpnConfig,
      auth: input.vpnAuth,
    });
    this.setAutoStop(input.id, input.autoStop);
  }

  setAutoStop(rawId: string, enabled: boolean): void {
    const id = workspaceId.parse(rawId);
    const previous = this.#autoStop.get(id);
    this.#autoStop.set(id, enabled);
    const state = this.#state(id);
    if (enabled && previous === false) state.lastActivity = Date.now();
  }

  touch(rawId: string): void {
    this.#state(workspaceId.parse(rawId)).lastActivity = Date.now();
  }

  connect(
    rawId: string,
    activity: "active" | "passive" = "active",
  ): () => void {
    const id = workspaceId.parse(rawId);
    const state = this.#state(id);
    if (activity === "passive") return () => undefined;
    state.connections++;
    state.lastActivity = Date.now();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const current = this.#state(id);
      current.connections = Math.max(0, current.connections - 1);
      current.lastActivity = Date.now();
    };
  }

  async sweepIdle(now = Date.now()): Promise<string[]> {
    if (this.#config.idleStopMs <= 0) return [];
    const stopped: string[] = [];
    for (const [id, state] of this.#idle) {
      if (this.#autoStop.get(id) === false) continue;
      if (
        state.connections > 0 ||
        now - state.lastActivity < this.#config.idleStopMs
      )
        continue;
      if (await this.runnerBusy(id)) {
        state.lastActivity = now;
        continue;
      }
      const stoppedNow = await this.#lock(id, async () => {
        const current = this.#idle.get(id);
        if (
          this.#autoStop.get(id) === false ||
          (current?.connections ?? 0) > 0 ||
          Date.now() - (current?.lastActivity ?? 0) < this.#config.idleStopMs
        )
          return false;
        // A prompt can start between the idle check and this lock. Re-probe
        // inside the lock so an active runner is never stopped underneath it.
        if (await this.runnerBusy(id)) {
          if (current) current.lastActivity = Date.now();
          return false;
        }
        await this.#stopLocked(id);
        return true;
      });
      if (stoppedNow) {
        stopped.push(id);
        this.#idle.delete(id);
      }
    }
    return stopped;
  }

  close(): void {
    clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
    this.#queues.clear();
    this.#idle.clear();
    this.#autoStop.clear();
    this.#vpnHashes.clear();
    this.#gatewayEnv.clear();
    this.#health.clear();
  }

  async verify(): Promise<void> {
    await runSbx(this.#config.sbxBin, ["--version"]);
    const templates = JSON.parse(
      (
        await runSbx(this.#config.sbxBin, ["template", "ls", "--json"])
      ).toString("utf8"),
    ) as { repository?: string; tag?: string; digest?: string }[];
    const template = this.#config.template;
    const match = templates.find((entry) => {
      const name = `${entry.repository ?? ""}:${entry.tag ?? ""}`;
      return (
        name === template ||
        (template.includes("/")
          ? name.endsWith(template)
          : name.split("/").pop() === template)
      );
    });
    if (match?.digest === undefined)
      throw new Error(
        `The sandbox template ${template} is not loaded into the sbx image store.`,
      );
    this.#templateDigest = match.digest;
    await this.#assertKillSwitch();
  }

  /** The global policy must deny by default; per-sandbox allows narrow it. */
  async #assertKillSwitch(): Promise<void> {
    if (process.env.WH_SBX_ALLOW_DEFAULT_EGRESS === "1") return;
    const output = await runSbx(this.#config.sbxBin, [
      "policy",
      "ls",
      "--json",
    ]);
    const parsed = JSON.parse(output.toString("utf8")) as {
      rules?: {
        decision?: string;
        applies_to?: string;
        resource_type?: string;
        resources?: string[];
      }[];
    };
    const denied = (parsed.rules ?? []).some(
      (rule) =>
        rule.decision === "deny" &&
        rule.applies_to === "all" &&
        rule.resource_type === "network" &&
        (rule.resources ?? []).includes("**"),
    );
    if (!denied)
      throw new Error(
        'The sandbox network policy must deny by default. Run "sbx policy init deny-all".',
      );
  }

  #lock<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const running = previous.then(task, task);
    const tail = running.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(id, tail);
    void tail.then(() => {
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    });
    return running;
  }

  /** The cached observation, only while it is still trustworthy. */
  #healthyFresh(id: string): WorkspaceHealth | undefined {
    const entry = this.#health.get(id);
    if (entry === undefined) return undefined;
    return Date.now() - entry.checkedAt < healthTtlMs ? entry : undefined;
  }

  /** A live runner was actually observed recently. */
  #runnerFresh(id: string): boolean {
    const entry = this.#health.get(id);
    return (
      entry !== undefined &&
      entry.runner === "ok" &&
      Date.now() - entry.runnerCheckedAt < healthTtlMs
    );
  }

  /** Merge an observed state into the cache, defaulting what was not probed. */
  #remember(id: string, patch: Partial<WorkspaceHealth>): void {
    const existing = this.#health.get(id);
    const now = Date.now();
    this.#health.set(id, {
      checkedAt: now,
      runnerCheckedAt:
        patch.runner === undefined ? (existing?.runnerCheckedAt ?? 0) : now,
      status: patch.status ?? existing?.status ?? "stopped",
      runner: patch.runner ?? existing?.runner ?? "stopped",
      sessions: patch.sessions ?? existing?.sessions ?? new Set(),
    });
  }

  #forgetHealth(id: string): void {
    this.#health.delete(id);
  }

  async #inspect(id: string): Promise<SandboxInfo | undefined> {
    try {
      const output = await runSbx(this.#config.sbxBin, [
        "inspect",
        sandboxName(id),
        "--json",
      ]);
      return JSON.parse(output.toString("utf8")) as SandboxInfo;
    } catch (error) {
      if (!(error instanceof SbxCommandError)) throw error;
      // A transient inspect failure does not prove the sandbox is gone, and
      // caching `stopped` from one would hide the workspace; only the listing
      // can confirm the name is absent.
      const listed = await this.#listSandboxes().catch((failure) => {
        if (failure instanceof SbxUnavailableError) throw failure;
        return undefined;
      });
      if (
        listed === undefined ||
        listed.some((entry) => entry.name === sandboxName(id))
      )
        throw error;
      return undefined;
    }
  }

  async status(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    const fresh = this.#healthyFresh(id);
    if (fresh !== undefined) return fresh.status;
    return this.#lock(id, async () => {
      const info = await this.#inspect(id);
      const status: WorkspaceStatusValue =
        info?.state === "running" ? "running" : "stopped";
      this.#remember(
        id,
        status === "running" ? { status } : { status, runner: "stopped" },
      );
      return status;
    });
  }

  async diagnostic(rawId: string): Promise<RuntimeDiagnostic> {
    const id = workspaceId.parse(rawId);
    const harness = this.#config.harnesses.get(id) ?? "omp";
    const info = await this.#inspect(id);
    const baseImage = info?.image_digest ?? this.#templateDigest;
    if (baseImage === undefined) throw new SbxCommandError(null);
    if (info === undefined)
      return {
        status: "stopped",
        runner: "stopped",
        image: null,
        harness,
        baseImage,
      };
    let runner: "ok" | "unavailable" | "stopped" = "stopped";
    if (info.state === "running")
      runner = (await runnerResponds(this.#config.sbxBin, sandboxName(id)))
        ? "ok"
        : "unavailable";
    return {
      status: info.state === "running" ? "running" : "stopped",
      runner,
      image: info.image ?? null,
      harness,
      baseImage,
    };
  }

  async start(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    this.touch(id);
    const fresh = this.#healthyFresh(id);
    if (fresh?.status === "running" && this.#runnerFresh(id)) return "running";
    return this.#lock(id, async () => {
      const current = this.#healthyFresh(id);
      if (current?.status === "running" && this.#runnerFresh(id))
        return "running";
      return this.#start(id);
    });
  }

  async #start(id: string): Promise<WorkspaceStatusValue> {
    const name = sandboxName(id);
    const gatewayEnvironment = this.#modelGatewayEnvironment(id);
    const gatewayEnv = gatewayEnvironment.join("\n");
    let info = await this.#inspect(id);
    if (info === undefined) {
      await runSbx(this.#config.sbxBin, [
        "create",
        "--name",
        name,
        "--cpus",
        String(this.#config.cpus),
        "--memory",
        this.#config.memory,
        "--template",
        this.#config.template,
        "--pull",
        "never",
        "--env",
        `WH_WORKSPACE_ID=${id}`,
        "--env",
        `WH_HARNESS=${this.#config.harnesses.get(id) ?? "omp"}`,
        ...gatewayEnvironment,
        ...Object.entries(sandboxEnvironment(this.#config)).flatMap(
          ([key, value]) => ["--env", `${key}=${value}`],
        ),
        "--no-progress",
        "shell",
      ]);
      this.#gatewayEnv.set(id, gatewayEnv);
      info = await this.#inspect(id);
      if (info === undefined) throw new SbxCommandError(null);
    } else {
      const previous = this.#gatewayEnv.get(id);
      if (previous !== undefined && previous !== gatewayEnv) {
        // The sandbox keeps the environment it was created with; warn once per
        // changed workspace instead of repeating it on every later start.
        console.warn(
          "[runtime:sbx] The model gateway configuration changed; recreate the workspace sandbox to apply it.",
        );
        this.#gatewayEnv.set(id, gatewayEnv);
      }
    }
    if (info.state !== "running" || !(await this.#isDetached(id)))
      await this.#ensureDetached(id, info.state !== "running");
    await this.#publishPorts(id);
    await this.#syncNetworkPolicy(id);
    await this.#syncVpn(id);
    await this.#syncToolArchives(id);
    // A freshly spawned runner needs seconds before it binds its socket; wait
    // for the probe before caching `ok` so queued starts land on a ready entry
    // instead of spawning a second runner. An unverified spawn stays uncached
    // and waitUntilRunnerReady polls for readiness.
    const healthy = await this.#runnerHealthy(id);
    if (!healthy) {
      await this.#startRunner(id);
      // The replacement runner has no harness sessions yet; cached readiness
      // from the previous process would skip the poll and fail the next prompt.
      this.#remember(id, { runner: "stopped", sessions: new Set() });
      const readyBy = Date.now() + 10_000;
      while (!(await this.#runnerHealthy(id)) && Date.now() < readyBy)
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    this.#remember(id, {
      status: "running",
      runner: healthy || (await this.#runnerHealthy(id)) ? "ok" : "stopped",
    });
    return "running";
  }

  /** Workspace gateway credentials; the VM never sees provider secrets. */
  #modelGatewayValues(id: string): string[] {
    const { modelGatewayUrl, modelGatewaySecret } = this.#config;
    if (!modelGatewayUrl || !modelGatewaySecret) return [];
    return [
      `WH_MODEL_GATEWAY_URL=${modelGatewayUrl}`,
      `WH_MODEL_GATEWAY_KEY=${workspaceKey(modelGatewaySecret, id)}`,
    ];
  }

  #modelGatewayEnvironment(id: string): string[] {
    return this.#modelGatewayValues(id).flatMap((value) => ["--env", value]);
  }

  /** Host of the configured model gateway URL, when there is one. */
  #modelGatewayHost(): string | undefined {
    if (!this.#config.modelGatewayUrl || !this.#config.modelGatewaySecret)
      return undefined;
    return new URL(this.#config.modelGatewayUrl).hostname.replaceAll(
      /^\[|\]$/g,
      "",
    );
  }

  async #listSandboxes(): Promise<{ name?: string; detached?: boolean }[]> {
    const output = await runSbx(this.#config.sbxBin, ["ls", "--json"]);
    return JSON.parse(output.toString("utf8")) as {
      name?: string;
      detached?: boolean;
    }[];
  }

  /** A detached session keeps the microVM alive after the host command exits. */
  async #isDetached(id: string): Promise<boolean> {
    const entries = await this.#listSandboxes();
    return (
      entries.find((entry) => entry.name === sandboxName(id))?.detached === true
    );
  }

  async #ensureDetached(id: string, retryOnce: boolean): Promise<void> {
    const name = sandboxName(id);
    await runSbx(this.#config.sbxBin, ["run", "-d", "--name", name]);
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await this.#isDetached(id)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (retryOnce) {
      // A sandbox that was not running at inspect time can need a second
      // start: the first `run -d` may exit after reporting it running but
      // before its init attaches. Starting is idempotent while it exists.
      await runSbx(this.#config.sbxBin, ["run", "-d", "--name", name]);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (await this.#isDetached(id)) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    throw new ConflictError("The workspace sandbox did not stay running.");
  }

  /**
   * Docker mounts per-account tool archives read-only into the container. A
   * mountless VM cannot, so copy them in when their contents change. The
   * stamp avoids re-copying hundreds of megabytes on every start.
   */
  async #syncToolArchives(id: string): Promise<void> {
    const root = this.#config.toolArchivesRoot;
    const account = this.#config.accounts.get(id);
    if (!root || !account) return;
    const source = join(root, account);
    let stamp: string;
    try {
      const entries = await readdir(source, { withFileTypes: true });
      const files: ToolArchiveFile[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const details = await stat(join(source, entry.name), { bigint: true });
        files.push({
          name: entry.name,
          size: details.size,
          mtimeNs: details.mtimeNs,
        });
      }
      stamp = toolArchiveStamp(files);
    } catch {
      return;
    }
    const name = sandboxName(id);
    const archives = containerPaths.toolArchives;
    const marker = `${archives}/.stamp`;
    const current = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `cat ${marker} 2>/dev/null`,
    ]).catch(() => null);
    if (current?.code === 0 && current.stdout.toString("utf8").trim() === stamp)
      return;
    const cleared = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `rm -rf ${archives}`,
    ]);
    if (cleared.code !== 0)
      throw new ConflictError("The global tool archives could not be removed.");
    await runSbx(
      this.#config.sbxBin,
      ["cp", source, `${name}:${archives}`],
      undefined,
      300_000,
    );
    const prepared = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `chown -R 1000:1000 ${archives}; chmod -R u+rwX ${archives}; printf '%s\\n' '${stamp}' > ${marker}; chown 1000:1000 ${marker}`,
    ]);
    if (prepared.code !== 0)
      throw new ConflictError("The global tool archives could not be copied.");
  }

  async #startRunner(id: string): Promise<void> {
    const command = [
      "cd",
      containerPaths.workspace,
      "&&",
      "nohup",
      "node",
      "--experimental-strip-types",
      join(containerPaths.appDir, "src/runner/main.ts"),
      ">/tmp/workspace-runner.log",
      "2>&1",
      "&",
    ].join(" ");
    const result = await execRaw(
      this.#config.sbxBin,
      sandboxName(id),
      ["sh", "-c", command],
      undefined,
      "agent",
      120_000,
      this.#modelGatewayValues(id),
    );
    if (result.code !== 0)
      throw new ConflictError("The workspace runner could not be started.");
  }

  async #runnerHealthy(id: string): Promise<boolean> {
    return runnerResponds(this.#config.sbxBin, sandboxName(id));
  }

  async #publishPorts(id: string): Promise<void> {
    const name = sandboxName(id);
    const desired = (this.#config.workspacePorts.get(id) ?? []).map(
      (mapping) => {
        const match =
          /^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:\/(tcp|udp))?$/.exec(mapping);
        if (
          match === null ||
          Number(match[1]) > 65_535 ||
          Number(match[2]) > 65_535
        )
          throw new ConflictError("Invalid workspace port.");
        return {
          hostPort: Number(match[1]),
          sandboxPort: Number(match[2]),
          protocol: match[3] ?? "tcp",
        };
      },
    );
    const raw = await runSbx(this.#config.sbxBin, [
      "port",
      "ls",
      name,
      "--json",
    ]);
    const existing = JSON.parse(raw.toString("utf8")) as {
      host_ip?: string;
      host_port?: number;
      sandbox_port?: number;
      protocol?: string;
    }[];
    const published = new Set<string>();
    for (const port of existing) {
      if (port.host_port === undefined || port.sandbox_port === undefined)
        continue;
      const protocol = port.protocol?.replace(/[46]$/, "") ?? "tcp";
      const wanted = desired.some(
        (entry) =>
          entry.hostPort === port.host_port &&
          entry.sandboxPort === port.sandbox_port &&
          entry.protocol === protocol,
      );
      if (wanted && (port.host_ip === "0.0.0.0" || port.host_ip === "")) {
        published.add(`${port.host_port}:${port.sandbox_port}/${protocol}`);
        continue;
      }
      const address = port.host_ip ?? "";
      const prefix =
        address === ""
          ? ""
          : `${isIP(address) === 6 ? `[${address}]` : address}:`;
      await runSbx(this.#config.sbxBin, [
        "port",
        "unpublish",
        name,
        `${prefix}${port.host_port}:${port.sandbox_port}/${
          port.protocol ?? "tcp"
        }`,
      ]);
    }
    for (const port of desired) {
      const mapping = `${port.hostPort}:${port.sandboxPort}/${port.protocol}`;
      if (published.has(mapping)) continue;
      published.add(mapping);
      await runSbx(this.#config.sbxBin, [
        "port",
        "publish",
        name,
        `0.0.0.0:${mapping}`,
      ]);
    }
  }

  /**
   * With a VPN profile attached, the whole address space is allowed and
   * routing decides the path: internet through the tunnel, local networks
   * direct. Without a profile the kill switch keeps only the model control
   * plane reachable, and a disabled kill switch makes the workspace an
   * ordinary internet client. The policy lives on the host, so a root agent
   * cannot widen it.
   */
  async #syncNetworkPolicy(id: string): Promise<void> {
    if (process.env.WH_SBX_ALLOW_DEFAULT_EGRESS === "1") return;
    const vpn = this.#config.workspaceVpn.get(id);
    const name = sandboxName(id);
    const enabled = vpn?.enabled === true;
    const vpnConfig = enabled ? vpn.config.trim() : "";
    const tunneled = vpnConfig.length > 0;
    const endpoints = tunneled ? vpnEndpoints(vpnConfig) : [];
    if (tunneled && endpoints.length === 0)
      throw new ConflictError("The VPN profile has no remote endpoint.");
    let targets: string[];
    if (tunneled || !enabled) {
      // Tunnel or plain client: every destination is reachable. Restricting
      // a tunneled workspace to the VPN endpoints turned every other site
      // into a per-domain approval prompt even though the route exists.
      targets = ["**"];
    } else {
      // Kill switch without a profile: keep the local model control plane
      // reachable, but block all internet egress.
      targets = await this.#vpnTargets([]);
    }
    const wanted = new Set(targets);
    const output = await runSbx(this.#config.sbxBin, [
      "policy",
      "ls",
      "--json",
    ]);
    const parsed = JSON.parse(output.toString("utf8")) as {
      rules?: {
        id?: string;
        decision?: string;
        applies_to?: string;
        resource_type?: string;
        resources?: string[];
        actions?: string[];
      }[];
    };
    const scoped = (parsed.rules ?? []).filter(
      (rule) =>
        rule.applies_to === `sandbox:${name}` &&
        rule.decision === "allow" &&
        rule.resource_type?.startsWith("network"),
    );
    const transports = ["net:connect:tcp", "net:connect:udp"];
    // A rule that predates the protocol grant covers only part of the traffic;
    // treat missing actions as stale so the rule is replaced, not duplicated.
    const current = (rule: {
      resources?: string[];
      actions?: string[];
    }): boolean => {
      const resources = rule.resources ?? [];
      const actions = rule.actions ?? [];
      return (
        resources.length === wanted.size &&
        resources.every((resource) => wanted.has(resource)) &&
        transports.every((transport) => actions.includes(transport))
      );
    };
    for (const rule of scoped) {
      if (rule.id !== undefined && (targets.length === 0 || !current(rule)))
        await runSbx(this.#config.sbxBin, [
          "policy",
          "rm",
          "network",
          "--force",
          "--sandbox",
          name,
          "--id",
          rule.id,
        ]);
    }
    if (targets.length === 0 || scoped.some(current)) return;
    await runSbx(this.#config.sbxBin, [
      "policy",
      "allow",
      "network",
      "--sandbox",
      name,
      "--protocol",
      "tcp,udp",
      targets.join(","),
    ]);
  }

  /**
   * The only destinations reachable while the tunnel is enabled: every OpenVPN
   * remote and the host model gateway. Both hostnames and resolved addresses
   * are allowed so the policy survives DNS being unavailable before the tunnel.
   */
  async #vpnTargets(endpoints: readonly string[]): Promise<string[]> {
    const hosts = [...endpoints];
    const gateway = this.#modelGatewayHost();
    if (gateway !== undefined) hosts.push(gateway);
    const targets = new Set<string>();
    for (const host of hosts) {
      targets.add(host);
      for (const address of await hostAddresses(host)) targets.add(address);
    }
    return [...targets].map((target) =>
      isIP(target) === 6 ? `${target}/128` : target,
    );
  }

  /** Run OpenVPN inside the unit; host policy remains the killswitch. */
  async #syncVpn(id: string): Promise<void> {
    const vpn = this.#config.workspaceVpn.get(id);
    const name = sandboxName(id);
    const dir = `${containerPaths.stateDir}/vpn`;
    const pidFile = `${dir}/openvpn.pid`;
    const logFile = `${dir}/openvpn.log`;
    const configFile = `${dir}/config.ovpn`;
    const authFile = `${dir}/auth`;
    if (!vpn?.enabled || !vpn.config.trim()) {
      this.#vpnHashes.delete(id);
      await execRaw(this.#config.sbxBin, name, [
        "sh",
        "-c",
        `if [ -s ${pidFile} ]; then kill $(cat ${pidFile}) 2>/dev/null || true; rm -f ${pidFile}; fi; umount /etc/resolv.conf 2>/dev/null || true; printf 'nameserver %s\n' '${this.#config.baseDns}' > /etc/resolv.conf 2>/dev/null || true; chmod 644 /etc/resolv.conf 2>/dev/null || true; grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh || true; mv /etc/hosts.wh /etc/hosts`,
      ]).catch(() => undefined);
      return;
    }
    const endpoints = vpnEndpoints(vpn.config);
    if (endpoints.length === 0)
      throw new ConflictError("The VPN profile has no remote endpoint.");
    const pinnedLines: string[] = [];
    for (const endpoint of endpoints) {
      const addresses = await hostAddresses(endpoint);
      if (addresses.length === 0)
        throw new ConflictError("The VPN endpoint could not be resolved.");
      pinnedLines.push(
        ...addresses.map(
          (address) => `${address} ${endpoint} # webharness-vpn`,
        ),
      );
    }
    const gateway = this.#modelGatewayHost();
    let gatewayAddresses: string[] = [];
    if (gateway !== undefined) {
      gatewayAddresses = await hostAddresses(gateway);
      pinnedLines.push(
        ...gatewayAddresses.map(
          (address) => `${address} ${gateway} # webharness-vpn`,
        ),
      );
    }
    const pinned = [...new Set(pinnedLines)].join("\n");
    const pinnedResult = await execRaw(
      this.#config.sbxBin,
      name,
      [
        "sh",
        "-c",
        "grep -v 'webharness-vpn' /etc/hosts > /etc/hosts.wh; cat >> /etc/hosts.wh; mv /etc/hosts.wh /etc/hosts",
      ],
      `${pinned}\n`,
    );
    if (pinnedResult.code !== 0)
      throw new ConflictError("The VPN endpoint could not be pinned.");
    await this.#pinModelGatewayRoute(name, gatewayAddresses);
    const hash = createHash("sha256")
      .update(vpn.config)
      .update("\0")
      .update(vpn.auth)
      .digest("hex");
    if (
      this.#vpnHashes.get(id) === hash &&
      (await this.#vpnConnected(name, pidFile))
    )
      return;
    const write = async (path: string, body: string) => {
      const result = await execRaw(
        this.#config.sbxBin,
        name,
        ["sh", "-c", `umask 077; mkdir -p ${dir}; cat > ${path}`],
        body,
      );
      if (result.code !== 0)
        throw new ConflictError(
          "The workspace VPN files could not be written.",
        );
    };
    const auth = vpn.auth.trim();
    await write(
      configFile,
      runtimeVpnConfig(vpn.config, auth ? authFile : undefined),
    );
    if (auth) await write(authFile, vpnAuthFile(auth));
    await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `if [ -s ${pidFile} ]; then kill $(cat ${pidFile}) 2>/dev/null || true; sleep 1; fi; rm -f ${pidFile}`,
    ]);
    const authArgs = auth ? ` --auth-user-pass ${authFile}` : "";
    const started = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `mkdir -p /dev/net; [ -c /dev/net/tun ] || mknod /dev/net/tun c 10 200; chmod 666 /dev/net/tun; openvpn --cd ${dir} --config ${configFile}${authArgs} --daemon --writepid ${pidFile} --log ${logFile}`,
    ]);
    if (started.code !== 0)
      throw new ConflictError("The workspace VPN could not be started.");
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await this.#vpnConnected(name, pidFile)) {
        const dnsFile = `${dir}/resolv.conf`;
        const dns = await execRaw(this.#config.sbxBin, name, [
          "sh",
          "-c",
          `printf 'nameserver ${this.#config.vpnDns}\n' > ${dnsFile}; umount /etc/resolv.conf 2>/dev/null || true; mount --bind ${dnsFile} /etc/resolv.conf 2>/dev/null || mount -o bind ${dnsFile} /etc/resolv.conf`,
        ]);
        if (dns.code !== 0)
          throw new ConflictError(
            "The workspace VPN DNS configuration could not be applied.",
          );
        this.#vpnHashes.set(id, hash);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new ConflictError("The workspace VPN did not stay connected.");
  }

  /**
   * Keep gateway traffic off the tunnel: OpenVPN's redirect-gateway would
   * otherwise capture the host address. Best effort; images without
   * iproute2 simply keep the tunneled route.
   */
  async #pinModelGatewayRoute(
    name: string,
    addresses: readonly string[],
  ): Promise<void> {
    const targets = addresses.filter((address) => isIP(address) === 4);
    if (targets.length === 0) return;
    const routes = targets
      .map(
        (address) =>
          `ip route replace ${address}/32 via "$gw" dev "$dev" 2>/dev/null || true;`,
      )
      .join(" ");
    await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `gw=$(ip route show default 2>/dev/null | awk 'NR==1 { print $3 }'); dev=$(ip route show default 2>/dev/null | awk 'NR==1 { print $5 }'); if [ -n "$gw" ] && [ -n "$dev" ]; then ${routes} fi`,
    ]).catch(() => undefined);
  }

  async #vpnRunning(name: string, pidFile: string): Promise<boolean> {
    const probe = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      `test -s ${pidFile} && kill -0 $(cat ${pidFile})`,
    ]).catch(() => null);
    return probe?.code === 0;
  }

  async #vpnConnected(name: string, pidFile: string): Promise<boolean> {
    if (!(await this.#vpnRunning(name, pidFile))) return false;
    const probe = await execRaw(this.#config.sbxBin, name, [
      "sh",
      "-c",
      "ip -4 addr show dev tun0 2>/dev/null | grep -q 'inet '",
    ]).catch(() => null);
    return probe?.code === 0;
  }

  async waitUntilReady(rawId: string, sessionId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    if (
      this.#runnerFresh(id) &&
      this.#healthyFresh(id)?.sessions.has(sessionId)
    )
      return;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const handle = await this.requireRunning(id);
        const response = await this.execCapture(
          handle,
          [
            "node",
            "--experimental-strip-types",
            containerPaths.bridge,
            "GET",
            "session",
            id,
            sessionId,
          ],
          "{}\n",
        );
        if (response.code === 0) {
          const output = response.stdout.toString("utf8");
          const newline = output.indexOf("\n");
          if (newline >= 0) {
            const head = JSON.parse(output.slice(0, newline)) as {
              status?: number;
            };
            if (head.status === 200) {
              const snapshot = sessionSnapshot.parse(
                JSON.parse(output.slice(newline + 1)),
              );
              if (snapshot.status !== "interrupted") {
                const sessions = new Set(this.#health.get(id)?.sessions);
                sessions.add(sessionId);
                this.#remember(id, { runner: "ok", sessions });
                return;
              }
            }
          }
        }
      } catch {
        // Sandbox and runner startup are eventually consistent.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new ConflictError("The workspace runner did not become ready.");
  }

  async waitUntilRunnerReady(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    if (this.#runnerFresh(id)) return;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await this.#runnerHealthy(id)) {
        this.#remember(id, { runner: "ok" });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new ConflictError("The workspace runner did not become ready.");
  }

  async stop(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    this.touch(id);
    return this.#lock(id, () => this.#stopLocked(id));
  }

  async #stopLocked(id: string): Promise<WorkspaceStatusValue> {
    const info = await this.#inspect(id);
    if (info?.state === "running")
      await runSbx(this.#config.sbxBin, ["stop", sandboxName(id)]);
    this.#remember(id, {
      status: "stopped",
      runner: "stopped",
      sessions: new Set(),
    });
    return "stopped";
  }

  async delete(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    await this.#lock(id, async () => {
      await runSbx(this.#config.sbxBin, [
        "rm",
        "--force",
        sandboxName(id),
      ]).catch(async (error) => {
        if (!(error instanceof SbxCommandError)) throw error;
        const listed = await this.#listSandboxes();
        if (listed.some((entry) => entry.name === sandboxName(id))) throw error;
      });
      await this.#removeScopedRules(sandboxName(id));
      this.#idle.delete(id);
      this.#autoStop.delete(id);
      this.#config.harnesses.delete(id);
      this.#config.accounts.delete(id);
      this.#config.workspacePorts.delete(id);
      this.#config.workspaceVpn.delete(id);
      this.#vpnHashes.delete(id);
      this.#gatewayEnv.delete(id);
      this.#forgetHealth(id);
    });
  }

  async #removeScopedRules(name: string): Promise<void> {
    const output = await runSbx(this.#config.sbxBin, [
      "policy",
      "ls",
      "--json",
    ]).catch(() => null);
    if (output === null) return;
    let parsed: { rules?: { id?: string; applies_to?: string }[] };
    try {
      parsed = JSON.parse(output.toString("utf8")) as {
        rules?: { id?: string; applies_to?: string }[];
      };
    } catch {
      // The sandbox is already gone; failing here would keep a ghost
      // workspace in the database forever.
      return;
    }
    for (const rule of parsed.rules ?? []) {
      if (rule.id === undefined || rule.applies_to !== `sandbox:${name}`)
        continue;
      await runSbx(this.#config.sbxBin, [
        "policy",
        "rm",
        "network",
        "--force",
        "--sandbox",
        name,
        "--id",
        rule.id,
      ]).catch(() => undefined);
    }
  }

  async requireRunning(rawId: string): Promise<WorkspaceHandle> {
    const id = workspaceId.parse(rawId);
    if (this.#healthyFresh(id)?.status === "running")
      return { id: sandboxName(id) };
    const info = await this.#inspect(id);
    const status: WorkspaceStatusValue =
      info?.state === "running" ? "running" : "stopped";
    this.#remember(
      id,
      status === "running" ? { status } : { status, runner: "stopped" },
    );
    if (status !== "running")
      throw new ConflictError("Start the workspace before chatting.");
    return { id: sandboxName(id) };
  }

  async runnerBusy(rawId: string): Promise<boolean> {
    const id = workspaceId.parse(rawId);
    try {
      const handle = await this.requireRunning(id);
      const response = await this.execCapture(handle, [
        "node",
        "-e",
        `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/busy" }, (r) => { let body = ""; r.on("data", (chunk) => body += chunk); r.on("end", () => { process.stdout.write(body); process.exit(r.statusCode === 200 ? 0 : 1); }); }); q.on("error", () => process.exit(1)); q.end();`,
      ]);
      if (response.code !== 0) return true;
      const payload = JSON.parse(response.stdout.toString("utf8")) as {
        busy?: boolean;
      };
      return payload.busy !== false;
    } catch (error) {
      // A stopped workspace is idle, not busy; otherwise the idle sweeper
      // refreshes its last activity forever and never drops the entry.
      if (error instanceof ConflictError) return false;
      return true;
    }
  }

  execCapture(
    handle: WorkspaceHandle,
    argv: readonly string[],
    input?: string,
  ): Promise<{ code: number | null; stdout: Buffer }> {
    return execRaw(this.#config.sbxBin, handle.id, argv, input, "agent");
  }

  execStream(handle: WorkspaceHandle, argv: readonly string[]): ChildProcess {
    return spawn(
      this.#config.sbxBin,
      ["exec", "-i", handle.id, "--", ...argv],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
  }
}

/** Every `remote` host in an OpenVPN profile, in profile order, deduplicated. */
export function vpnEndpoints(config: string): string[] {
  const endpoints: string[] = [];
  for (const line of config.split("\n")) {
    const match = /^\s*remote\s+([^\s#]+)(?:\s+\d+)?/i.exec(line);
    if (match?.[1] && !endpoints.includes(match[1])) endpoints.push(match[1]);
  }
  return endpoints;
}

/**
 * The sandbox may only reach the VPN endpoints. OpenVPN itself cannot resolve
 * those names once the host-side policy denies every other destination, so
 * resolve them here and pin the results in the VM's /etc/hosts as well.
 */
async function hostAddresses(host: string): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  const answers = await lookup(host, { all: true }).catch(() => []);
  return [...new Set(answers.map((answer) => answer.address))];
}

/**
 * The DHI shell image has no resolvconf hooks; strip hooks it cannot run. The
 * sbx network proxy forwards TCP only, so UDP profiles are switched to TCP and
 * probed on 443 before the profile's original ports.
 */
export function runtimeVpnConfig(config: string, authFile?: string): string {
  const lines = config
    .split("\n")
    .filter((line) => !/^\s*(up|down)\s/i.test(line))
    .map((line) =>
      authFile !== undefined && /^\s*auth-user-pass\s*$/i.test(line)
        ? `auth-user-pass ${authFile}`
        : line,
    );
  if (!lines.some((line) => /^\s*proto\s+udp(?:4|6)?\s*$/i.test(line)))
    return lines.join("\n");

  const hosts: string[] = [];
  const tcp443 = new Set<string>();
  for (const line of lines) {
    const match = /^\s*remote\s+([^\s#]+)(?:\s+(\d+))?/i.exec(line);
    if (match?.[1] === undefined) continue;
    if (!hosts.includes(match[1])) hosts.push(match[1]);
    if (match[2] === "443") tcp443.add(match[1]);
  }
  const additions = hosts
    .filter((host) => !tcp443.has(host))
    .map((host) => `remote ${host} 443`);
  const output: string[] = [];
  let inserted = false;
  for (const line of lines) {
    if (/^\s*remote-random\s*$/i.test(line)) continue;
    if (/^\s*proto\s+udp(?:4|6)?\s*$/i.test(line)) {
      output.push("proto tcp");
      continue;
    }
    if (!inserted && /^\s*remote\s+/i.test(line)) {
      output.push(...additions);
      inserted = true;
    }
    output.push(line);
  }
  if (!inserted && additions.length > 0) output.push(...additions);
  return output.join("\n");
}

/** OpenVPN wants one credential per line; the UI stores newline-separated
 * credentials, and the colon form is accepted for legacy profiles. */
export function vpnAuthFile(auth: string): string {
  const normalized = auth.replace(/\r\n/g, "\n");
  const newline = normalized.indexOf("\n");
  if (newline >= 0) {
    const username = normalized.slice(0, newline).trim();
    const password = normalized.slice(newline + 1).replace(/\n+$/, "");
    return `${username}\n${password}\n`;
  }
  const trimmed = normalized.trim();
  const separator = trimmed.indexOf(":");
  if (separator > 0)
    return `${trimmed.slice(0, separator)}\n${trimmed.slice(separator + 1)}\n`;
  return `${trimmed}\n`;
}
