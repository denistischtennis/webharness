import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { HarnessId } from "../shared/harness.ts";
import { workspaceId, workspacePortMapping } from "../shared/portal.ts";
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
import { containerPaths, workspaceGatewayKey } from "./config.ts";
import { runtimeVpnConfig, vpnAuthFile } from "./vpn.ts";

/** The Docker CLI itself could not be started or the daemon is unreachable. */
export class DockerUnavailableError extends Error {
  override readonly name = "DockerUnavailableError";
}

/** A Docker command ran but reported a failure; never carries raw output. */
export class DockerCommandError extends Error {
  override readonly name = "DockerCommandError";
  readonly exitCode: number | null;
  constructor(exitCode: number | null) {
    super(
      `The Docker command failed${exitCode === null ? "" : ` (exit ${exitCode})`}.`,
    );
    this.exitCode = exitCode;
  }
}

export interface DockerConfig {
  dockerBin: string;
  image: string;
  imageId?: string;
  memory?: string;
  cpus?: number;
  pidsLimit: number;
  shmMb: number;
  user: string;
  vpnDns?: string;
  capAdd: string[];
  devices: string[];
  securityOpts: string[];
  idleStopMs: number;
  modelGatewayUrl?: string;
  modelGatewaySecret?: string;
  toolArchivesRoot?: string;
  vpnLanSubnets: string;
  harnesses: Map<string, HarnessId>;
  accounts: Map<string, string>;
  workspacePorts: Map<string, string[]>;
  workspaceVpn: Map<string, { enabled: boolean; config: string; auth: string }>;
}

interface ContainerInspect {
  Id: string;
  Name: string;
  Config?: {
    Image?: string;
    User?: string | null;
    Labels?: Record<string, string> | null;
    Env?: string[] | null;
  };
  HostConfig?: {
    NetworkMode?: string | null;
    CapAdd?: string[] | null;
    CapDrop?: string[] | null;
    Devices?: { PathOnHost: string; PathInContainer: string }[] | null;
    Memory?: number;
    NanoCpus?: number;
    PidsLimit?: number | null;
    ShmSize?: number;
    PortBindings?: Record<
      string,
      { HostIp?: string; HostPort?: string }[] | null
    > | null;
    Binds?: string[] | null;
    SecurityOpt?: string[] | null;
  };
  NetworkSettings?: {
    Networks?: Record<string, { Gateway?: string[] | null } | null> | null;
  };
  State?: { Status?: string };
}

interface VolumeInspect {
  Name: string;
  Labels?: Record<string, string> | null;
}

interface NetworkInspect {
  Name: string;
  Driver?: string;
  Labels?: Record<string, string> | null;
}

interface IdleState {
  lastActivity: number;
  connections: number;
}

interface InspectCache {
  at: number;
  value: ContainerInspect | undefined;
}

const inspectCacheMs = 10_000;

const maxOutput = 4 * 1024 * 1024;
const defaultCommandTimeoutMs = 120_000;

/** Bound every Docker CLI call so one hung command cannot stall a workspace. */
function commandTimeoutMs(): number {
  const raw = Number(process.env.WH_CONTAINER_COMMAND_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 100 && raw <= 600_000
    ? raw
    : defaultCommandTimeoutMs;
}

/**
 * Docker's default capability set plus SYS_PTRACE for debuggers. NET_ADMIN and
 * SYS_ADMIN are intentionally absent: the runtime refuses both because they
 * would let a workspace escape the VPN sidecar's network ownership.
 */
const defaultCapAdd = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FSETID",
  "FOWNER",
  "MKNOD",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_CHROOT",
  "KILL",
  "AUDIT_WRITE",
  "SYS_PTRACE",
];

const imageReference = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/,
    "WH_CONTAINER_IMAGE must be a Docker image reference.",
  );

export function parseDockerConfig(env: NodeJS.ProcessEnv): DockerConfig {
  const modelGatewayUrl = env.WH_MODEL_GATEWAY_URL;
  const modelGatewaySecret = env.WH_GATEWAY_SECRET;
  if ((modelGatewayUrl === undefined) !== (modelGatewaySecret === undefined))
    throw new Error(
      "WH_MODEL_GATEWAY_URL and WH_GATEWAY_SECRET must be configured together.",
    );
  if (modelGatewayUrl && !z.url().safeParse(modelGatewayUrl).success)
    throw new Error("WH_MODEL_GATEWAY_URL must be an absolute URL.");
  const idleMinutes = z.coerce
    .number()
    .finite()
    .min(0)
    .max(7 * 24 * 60)
    .parse(env.WH_IDLE_STOP_MINUTES ?? "30");
  const toolArchivesRoot = env.WH_GLOBAL_TOOLS_ROOT;
  if (toolArchivesRoot && !isAbsolute(toolArchivesRoot))
    throw new Error("WH_GLOBAL_TOOLS_ROOT must be an absolute path.");
  const shmMb = z.coerce
    .number()
    .int()
    .min(64)
    .max(65_536)
    .parse(env.WH_CONTAINER_SHM_MB ?? "1024");
  const user = env.WH_CONTAINER_USER?.trim() || "0:0";
  if (!/^\d+(:\d+)?$/.test(user))
    throw new Error("WH_CONTAINER_USER must be `uid` or `uid:gid`.");
  const vpnDns = env.WH_CONTAINER_VPN_DNS?.trim() || undefined;
  if (vpnDns && isIP(vpnDns) !== 4)
    throw new Error("WH_CONTAINER_VPN_DNS must be an IPv4 address.");
  const capAdd = (env.WH_CONTAINER_CAP_ADD?.trim() || defaultCapAdd.join(","))
    .split(",")
    .map((entry) => entry.trim().toUpperCase().replace(/^CAP_/, ""))
    .filter(Boolean);
  if (
    !capAdd.length ||
    capAdd.some((entry) => !/^[A-Z][A-Z0-9_]*$/.test(entry))
  )
    throw new Error(
      "WH_CONTAINER_CAP_ADD must be a comma-separated capability list.",
    );
  if (capAdd.some((capability) => capability === "ALL"))
    throw new Error(
      "WH_CONTAINER_CAP_ADD=ALL is not allowed; list capabilities explicitly.",
    );
  if (
    capAdd.some(
      (capability) => capability === "NET_ADMIN" || capability === "SYS_ADMIN",
    )
  )
    throw new Error(
      "WH_CONTAINER_CAP_ADD cannot grant NET_ADMIN or SYS_ADMIN to a workspace.",
    );
  const devices = (env.WH_CONTAINER_DEVICES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (devices.some((entry) => !entry.startsWith("/")))
    throw new Error("WH_CONTAINER_DEVICES entries must be absolute paths.");
  const securityOpts = (
    env.WH_CONTAINER_SECURITY_OPTS?.trim() || "no-new-privileges=true"
  )
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!securityOpts.length)
    throw new Error(
      "WH_CONTAINER_SECURITY_OPTS must list at least one option.",
    );
  const memory = env.WH_CONTAINER_MEMORY?.trim() || undefined;
  if (memory && !/^[1-9][0-9]*[bkmg]?$/i.test(memory))
    throw new Error("WH_CONTAINER_MEMORY must be a size such as 8g or 512m.");
  const cpus = env.WH_CONTAINER_CPUS
    ? z.coerce
        .number()
        .finite()
        .positive()
        .max(1024)
        .parse(env.WH_CONTAINER_CPUS)
    : undefined;
  const pidsLimit = z.coerce
    .number()
    .int()
    .min(16)
    .max(4_194_304)
    .parse(env.WH_CONTAINER_PIDS_LIMIT ?? "4096");
  return {
    dockerBin: env.WH_DOCKER_BIN || "/usr/bin/docker",
    image: imageReference.parse(
      env.WH_CONTAINER_IMAGE ?? "workspace-harness:local",
    ),
    memory,
    cpus,
    pidsLimit,
    shmMb,
    user,
    vpnDns,
    capAdd,
    devices,
    securityOpts,
    idleStopMs: idleMinutes * 60_000,
    modelGatewayUrl,
    modelGatewaySecret,
    toolArchivesRoot,
    vpnLanSubnets: env.WH_VPN_LAN_SUBNETS ?? "",
    harnesses: new Map(),
    accounts: new Map(),
    workspacePorts: new Map(),
    workspaceVpn: new Map(),
  };
}

export interface DockerResult {
  code: number | null;
  stdout: Buffer;
}

function runDocker(
  dockerBin: string,
  args: readonly string[],
  input?: string,
): Promise<DockerResult> {
  const { promise, resolve, reject } = Promise.withResolvers<DockerResult>();
  const child = spawn(dockerBin, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let settled = false;
  let deadline: NodeJS.Timeout | undefined;
  const fail = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(deadline);
    return true;
  };
  deadline = setTimeout(() => {
    if (!fail()) return;
    child.kill("SIGKILL");
    reject(new DockerUnavailableError("The Docker daemon did not respond."));
  }, commandTimeoutMs());
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (!fail()) return;
    reject(
      error.code === "ENOENT"
        ? new DockerUnavailableError("The Docker command is not available.")
        : new DockerCommandError(null),
    );
  });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxOutput) {
      if (fail()) {
        child.kill("SIGKILL");
        reject(new DockerCommandError(null));
      }
      return;
    }
    chunks.push(chunk);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 16_384) stderr += chunk;
  });
  child.on("close", (code) => {
    if (!fail()) return;
    const stdout = Buffer.concat(chunks);
    if (code === 0) {
      resolve({ code, stdout });
      return;
    }
    if (
      /permission denied|cannot connect|is the docker daemon running|no such file or directory/i.test(
        stderr,
      )
    ) {
      reject(new DockerUnavailableError("The Docker daemon is not reachable."));
      return;
    }
    reject(new DockerCommandError(code));
  });
  if (input === undefined) child.stdin.end();
  else {
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return promise;
}

/** Execute a command in a container and report its exit code without throwing. */
function runDockerCapture(
  dockerBin: string,
  args: readonly string[],
  input?: string,
): Promise<{ code: number | null; stdout: Buffer }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: number | null;
    stdout: Buffer;
  }>();
  const child = spawn(dockerBin, [...args], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  let deadline: NodeJS.Timeout | undefined;
  const fail = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(deadline);
    return true;
  };
  deadline = setTimeout(() => {
    if (!fail()) return;
    child.kill("SIGKILL");
    reject(new DockerUnavailableError("The Docker daemon did not respond."));
  }, commandTimeoutMs());
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (!fail()) return;
    reject(
      error.code === "ENOENT"
        ? new DockerUnavailableError("The Docker command is not available.")
        : new DockerCommandError(null),
    );
  });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxOutput) {
      child.kill("SIGKILL");
      return;
    }
    chunks.push(chunk);
  });
  child.on("close", (code) => {
    if (!fail()) return;
    resolve({ code, stdout: Buffer.concat(chunks) });
  });
  if (input === undefined) child.stdin.end();
  else {
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return promise;
}

async function listFirst(
  dockerBin: string,
  lsArgs: readonly string[],
  filter: string,
  format: string,
): Promise<string | undefined> {
  const result = await runDocker(dockerBin, [
    ...lsArgs,
    "--filter",
    filter,
    "--format",
    format,
  ]);
  const id = result.stdout.toString("utf8").split("\n")[0]?.trim() ?? "";
  return id === "" ? undefined : id;
}

async function findImage(dockerBin: string, image: string): Promise<string> {
  const result = await runDocker(dockerBin, [
    "image",
    "inspect",
    "--format",
    "{{ .Id }}",
    image,
  ]);
  const raw = result.stdout.toString("utf8").trim();
  const id = raw.startsWith("sha256:") ? raw : `sha256:${raw}`;
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new DockerCommandError(null);
  return id;
}

async function lookupContainer(
  dockerBin: string,
  name: string,
): Promise<ContainerInspect | undefined> {
  const id = await listFirst(
    dockerBin,
    ["container", "ls", "-a"],
    `name=^/${name}$`,
    "{{ .ID }}",
  );
  if (id === undefined) return undefined;
  const result = await runDocker(dockerBin, ["container", "inspect", id]);
  return (JSON.parse(result.stdout.toString("utf8")) as ContainerInspect[])[0];
}

async function lookupVolume(
  dockerBin: string,
  name: string,
): Promise<VolumeInspect | undefined> {
  const listed = await listFirst(
    dockerBin,
    ["volume", "ls"],
    `name=^${name}$`,
    "{{ .Name }}",
  );
  if (listed === undefined) return undefined;
  const result = await runDocker(dockerBin, ["volume", "inspect", listed]);
  return (JSON.parse(result.stdout.toString("utf8")) as VolumeInspect[])[0];
}

async function lookupNetwork(
  dockerBin: string,
  name: string,
): Promise<NetworkInspect | undefined> {
  const result = await runDocker(dockerBin, ["network", "inspect", name]).catch(
    (error) => {
      if (error instanceof DockerCommandError) return undefined;
      throw error;
    },
  );
  if (result === undefined) return undefined;
  const [raw] = JSON.parse(result.stdout.toString("utf8")) as {
    Name?: string;
    name?: string;
    Driver?: string;
    driver?: string;
    Labels?: Record<string, string> | null;
    labels?: Record<string, string> | null;
  }[];
  if (!raw) return undefined;
  return {
    Name: raw.Name ?? raw.name ?? name,
    Driver: raw.Driver ?? raw.driver,
    Labels: raw.Labels ?? raw.labels ?? null,
  };
}

interface CreateContainerArgs {
  name: string;
  workspaceId: string;
  imageId: string;
  labels: readonly string[];
  network: string;
  volumes: readonly string[];
  ports: readonly string[];
  environment?: Readonly<Record<string, string>>;
  shmMb: number;
  capAdd: readonly string[];
  devices: readonly string[];
  user: string;
  entrypoint?: string;
  command?: readonly string[];
  securityOpts: readonly string[];
  memory?: string;
  cpus?: number;
  pidsLimit: number;
}

async function createContainer(
  dockerBin: string,
  args: CreateContainerArgs,
): Promise<string> {
  const cli = [
    "create",
    "--name",
    args.name,
    ...(args.entrypoint === undefined ? [] : ["--entrypoint", args.entrypoint]),
    "-e",
    `WH_WORKSPACE_ID=${args.workspaceId}`,
    "--user",
    args.user,
    "--cap-drop",
    "ALL",
    ...args.capAdd.flatMap((capability) => ["--cap-add", capability]),
    ...args.securityOpts.flatMap((option) => ["--security-opt", option]),
    "--restart",
    "no",
    "--shm-size",
    `${args.shmMb}m`,
    "--pids-limit",
    String(args.pidsLimit),
    ...(args.memory === undefined ? [] : ["--memory", args.memory]),
    ...(args.cpus === undefined ? [] : ["--cpus", String(args.cpus)]),
    "--network",
    args.network,
    ...args.volumes.flatMap((mount) => ["--volume", mount]),
    ...args.ports.flatMap((port) => ["--publish", port]),
    ...args.devices.flatMap((device) => ["--device", device]),
  ];
  for (const [name, value] of Object.entries(args.environment ?? {}))
    cli.push("-e", `${name}=${value}`);
  for (const label of args.labels) cli.push("--label", label);
  cli.push(args.imageId, ...(args.command ?? []));
  const result = await runDocker(dockerBin, cli);
  return result.stdout.toString("utf8").trim();
}

/**
 * Copy sidecar files. The sidecar drops every capability, including
 * DAC_OVERRIDE, and docker cp preserves the host owner; mode 0644 lets its
 * root process read files owned by the runtime user without granting that
 * capability.
 */
async function copyInto(
  dockerBin: string,
  container: string,
  path: string,
  content: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "wh-copy-"));
  try {
    const file = join(dir, basename(path));
    await writeFile(file, content, { mode: 0o644 });
    // The service umask may be 077; the sidecar drops DAC_OVERRIDE, so the
    // root process must still be able to traverse and read these files.
    await chmod(file, 0o644);
    try {
      await runDocker(dockerBin, ["cp", file, `${container}:${path}`]);
    } catch (error) {
      if (!(error instanceof DockerCommandError)) throw error;
      const staged = join(dir, basename(dirname(path)));
      await mkdir(staged, { mode: 0o755 });
      await chmod(staged, 0o755);
      await rm(file, { force: true });
      const copied = join(staged, basename(path));
      await writeFile(copied, content, { mode: 0o644 });
      await chmod(copied, 0o644);
      await runDocker(dockerBin, [
        "cp",
        staged,
        `${container}:${dirname(path)}`,
      ]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startContainer(dockerBin: string, name: string): Promise<void> {
  await runDocker(dockerBin, ["start", name]);
}

/** Point a running workspace at the resolver served through its VPN tunnel. */
async function writeResolver(
  dockerBin: string,
  name: string,
  nameserver: string,
): Promise<void> {
  await runDocker(dockerBin, [
    "exec",
    "--user",
    "0:0",
    name,
    "sh",
    "-c",
    `printf 'nameserver ${nameserver}\\n' > /etc/resolv.conf`,
  ]);
}

async function stopContainer(dockerBin: string, name: string): Promise<void> {
  await runDocker(dockerBin, ["stop", "--time", "10", name]);
}

async function removeContainer(dockerBin: string, name: string): Promise<void> {
  await runDocker(dockerBin, ["container", "rm", "--force", name]);
}

async function removeVolume(dockerBin: string, name: string): Promise<void> {
  await runDocker(dockerBin, ["volume", "remove", name]);
}

async function removeNetwork(dockerBin: string, name: string): Promise<void> {
  await runDocker(dockerBin, ["network", "remove", name]);
}

async function createVolume(
  dockerBin: string,
  name: string,
  labels: readonly string[],
): Promise<void> {
  await runDocker(dockerBin, [
    "volume",
    "create",
    ...labels.flatMap((label) => ["--label", label]),
    name,
  ]);
}

async function createNetwork(
  dockerBin: string,
  name: string,
  labels: readonly string[],
): Promise<void> {
  await runDocker(dockerBin, [
    "network",
    "create",
    "--driver",
    "bridge",
    ...labels.flatMap((label) => ["--label", label]),
    name,
  ]);
}

function containerName(id: string): string {
  return `wh-${id}`;
}

function volumeName(id: string): string {
  return `${containerName(id)}-data`;
}

function networkName(id: string): string {
  return `${containerName(id)}-net`;
}

function sidecarName(id: string): string {
  return `${containerName(id)}-vpn`;
}

function labelOf(
  labels: Record<string, string> | null | undefined,
  key: string,
): string | undefined {
  return labels?.[key];
}

function assertOwned(
  kind: "container" | "volume" | "network",
  id: string,
  labels: Record<string, string> | null | undefined,
): void {
  if (
    labelOf(labels, "wh.managed") !== "true" ||
    labelOf(labels, "wh.workspace") !== id
  )
    throw new ConflictError(
      `The ${kind} named for workspace ${id} is not managed by this runtime.`,
    );
}

function objectLabels(id: string): string[] {
  return ["wh.managed=true", `wh.workspace=${id}`, "wh.isolation=container"];
}

function containerLabels(
  id: string,
  imageId: string,
  harness: string,
  accountId: string,
  envHash: string,
): string[] {
  return [
    ...objectLabels(id),
    `wh.image=${imageId}`,
    `wh.harness=${harness}`,
    `wh.account=${accountId}`,
    `wh.envhash=${envHash}`,
    "wh.role=workspace",
  ];
}

function sizeBytes(value: string | undefined): number {
  if (value === undefined) return 0;
  const match = /^([1-9][0-9]*)([bkmg]?)$/i.exec(value);
  if (match === null) return 0;
  const unit = (match[2] ?? "b").toLowerCase();
  const multiplier =
    unit === "g"
      ? 1024 ** 3
      : unit === "m"
        ? 1024 ** 2
        : unit === "k"
          ? 1024
          : 1;
  return Number(match[1]) * multiplier;
}

function capKey(list: readonly string[]): string {
  return [...list]
    .map((capability) => capability.replace(/^CAP_/, "").toUpperCase())
    .sort()
    .join(",");
}

function userMatches(configured: string, reported: string): boolean {
  const [wantUid, wantGid] = configured.split(":");
  const [haveUid, haveGid] = reported.split(":");
  return (
    wantUid === haveUid &&
    (wantGid === undefined || wantGid === "" || wantGid === haveGid)
  );
}

function matchesConfig(
  container: ContainerInspect,
  imageId: string,
  network: string,
  harness: string,
  accountId: string,
  envHash: string,
  capAdd: readonly string[],
  securityOpts: readonly string[],
  devices: readonly string[],
  user: string,
  shmMb: number,
  pidsLimit: number,
  memory: string | undefined,
  cpus: number | undefined,
  volumes: readonly string[],
  ports: readonly string[],
): boolean {
  const labels = container.Config?.Labels;
  if (labelOf(labels, "wh.image") !== imageId) return false;
  if (labelOf(labels, "wh.harness") !== harness) return false;
  if (labelOf(labels, "wh.account") !== accountId) return false;
  if (labelOf(labels, "wh.envhash") !== envHash) return false;
  if (!userMatches(user, container.Config?.User ?? "")) return false;
  const reportedMode =
    container.HostConfig?.NetworkMode ??
    Object.keys(container.NetworkSettings?.Networks ?? {})[0] ??
    "";
  if (reportedMode !== network) return false;
  if (capKey(container.HostConfig?.CapAdd ?? []) !== capKey(capAdd))
    return false;
  if (capKey(container.HostConfig?.CapDrop ?? []) !== capKey(["ALL"]))
    return false;
  if (capKey(container.HostConfig?.SecurityOpt ?? []) !== capKey(securityOpts))
    return false;
  const actualDevices = (container.HostConfig?.Devices ?? [])
    .map(({ PathOnHost }) => PathOnHost)
    .sort();
  const expectedDevices = [...devices].sort();
  if (
    actualDevices.length !== expectedDevices.length ||
    actualDevices.some((device, index) => device !== expectedDevices[index])
  )
    return false;
  if (
    (container.HostConfig?.Memory ?? 0) !== sizeBytes(memory) ||
    (container.HostConfig?.NanoCpus ?? 0) !==
      Math.round((cpus ?? 0) * 1_000_000_000) ||
    (container.HostConfig?.PidsLimit ?? 0) !== pidsLimit ||
    (container.HostConfig?.ShmSize ?? 0) !== shmMb * 1024 * 1024
  )
    return false;
  const actualBinds = [...(container.HostConfig?.Binds ?? [])].sort();
  const expectedBinds = [...volumes].sort();
  if (
    actualBinds.length !== expectedBinds.length ||
    actualBinds.some((mount, index) => mount !== expectedBinds[index])
  )
    return false;
  const actualPorts = new Set(
    Object.entries(container.HostConfig?.PortBindings ?? {}).flatMap(
      ([target, bindings]) =>
        (bindings ?? []).map(({ HostPort }) => `${target}:${HostPort ?? ""}`),
    ),
  );
  const expectedPorts = new Set(
    ports.map((mapping) => {
      const [host = "", rest = ""] = mapping.split(":");
      const [containerPort = "", proto = "tcp"] = rest.split("/");
      return `${containerPort}/${proto}:${host}`;
    }),
  );
  return (
    actualPorts.size === expectedPorts.size &&
    [...expectedPorts].every((entry) => actualPorts.has(entry))
  );
}

/** Parse and bound-check host port mappings without trusting registration. */
function parsePorts(ports: readonly string[]): string[] {
  return ports.map((mapping) => {
    const parsed = workspacePortMapping.safeParse(mapping);
    if (!parsed.success) throw new ConflictError("Invalid workspace port.");
    const [host = "", rest = ""] = parsed.data.split(":");
    const [target = "", protocol = "tcp"] = rest.split("/");
    return `${host}:${target}/${protocol}`;
  });
}

export class DockerWorkspaceManager implements WorkspaceRuntime {
  readonly #config: DockerConfig;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #idle = new Map<string, IdleState>();
  readonly #autoStop = new Map<string, boolean>();
  readonly #containerCache = new Map<string, InspectCache>();
  readonly #sidecarCache = new Map<string, InspectCache>();
  #verifyPromise: Promise<void> | undefined;
  #imageId: string | undefined;
  #idleTimer: NodeJS.Timeout | undefined;

  constructor(config: DockerConfig) {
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

  /** Verify Docker and resolve the configured image exactly once. */
  async verify(): Promise<void> {
    if (this.#verifyPromise === undefined) {
      this.#verifyPromise = this.#verify().catch((error) => {
        this.#verifyPromise = undefined;
        this.#imageId = undefined;
        throw error;
      });
    }
    await this.#verifyPromise;
  }

  async #verify(): Promise<void> {
    await runDocker(this.#config.dockerBin, [
      "version",
      "--format",
      "{{.Server.Version}}",
    ]);
    this.#imageId = await findImage(this.#config.dockerBin, this.#config.image);
  }

  async register(input: WorkspaceRegistrationInput): Promise<void> {
    const id = workspaceId.parse(input.id);
    if (input.isolation !== "container")
      throw new ConflictError(
        "This workspace does not use the container runtime.",
      );
    await this.verify();
    this.#invalidate(id);
    this.#config.harnesses.set(id, input.harness);
    this.#config.accounts.set(id, input.accountId);
    if (input.ports.length) this.#config.workspacePorts.set(id, input.ports);
    else this.#config.workspacePorts.delete(id);
    this.#config.workspaceVpn.set(id, {
      enabled: input.vpnEnabled,
      config: input.vpnConfig,
      auth: input.vpnAuth,
    });
    this.setAutoStop(id, input.autoStop);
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
    this.#containerCache.clear();
    this.#sidecarCache.clear();
    this.#config.harnesses.clear();
    this.#config.accounts.clear();
    this.#config.workspacePorts.clear();
    this.#config.workspaceVpn.clear();
    this.#verifyPromise = undefined;
    this.#imageId = undefined;
  }

  #invalidate(id: string): void {
    this.#containerCache.delete(id);
    this.#sidecarCache.delete(id);
  }

  async #inspect(
    id: string,
    fresh = false,
  ): Promise<ContainerInspect | undefined> {
    const cached = this.#containerCache.get(id);
    if (
      fresh ||
      cached === undefined ||
      Date.now() - cached.at >= inspectCacheMs
    ) {
      const value = await lookupContainer(
        this.#config.dockerBin,
        containerName(id),
      );
      if (value !== undefined)
        assertOwned("container", id, value.Config?.Labels);
      this.#containerCache.set(id, { at: Date.now(), value });
      return value;
    }
    return cached.value;
  }

  async #sidecar(
    id: string,
    fresh = false,
  ): Promise<ContainerInspect | undefined> {
    const cached = this.#sidecarCache.get(id);
    if (
      fresh ||
      cached === undefined ||
      Date.now() - cached.at >= inspectCacheMs
    ) {
      const value = await lookupContainer(
        this.#config.dockerBin,
        sidecarName(id),
      );
      if (value !== undefined)
        assertOwned("container", id, value.Config?.Labels);
      this.#sidecarCache.set(id, { at: Date.now(), value });
      return value;
    }
    return cached.value;
  }

  /** A workspace sharing a stopped sidecar's namespace is not usable. */
  async #isRunning(id: string, container: ContainerInspect): Promise<boolean> {
    if (container.State?.Status !== "running") return false;
    const mode = container.HostConfig?.NetworkMode ?? "";
    if (!mode.startsWith("container:")) return true;
    const sidecar = await this.#sidecar(id);
    return sidecar?.State?.Status === "running";
  }

  async #ensureImage(): Promise<string> {
    await this.verify();
    if (this.#imageId === undefined)
      throw new DockerUnavailableError("The Docker image is not available.");
    return this.#imageId;
  }

  async status(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    return this.#lock(id, async () => {
      const container = await this.#inspect(id);
      if (container === undefined) return "stopped";
      return (await this.#isRunning(id, container)) ? "running" : "stopped";
    });
  }

  async diagnostic(rawId: string): Promise<RuntimeDiagnostic> {
    const id = workspaceId.parse(rawId);
    const imageId = await this.#ensureImage();
    const harness = this.#config.harnesses.get(id) ?? "omp";
    const container = await this.#inspect(id);
    if (container === undefined)
      return {
        status: "stopped",
        runner: "stopped",
        image: null,
        harness,
        baseImage: imageId,
      };
    const running = await this.#isRunning(id, container);
    let runner: "ok" | "unavailable" | "stopped" = "stopped";
    if (running)
      runner = (await this.#runnerHealthy(id)) ? "ok" : "unavailable";
    return {
      status: running ? "running" : "stopped",
      runner,
      image: container.Config?.Image ?? null,
      harness,
      baseImage: imageId,
    };
  }

  async start(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    this.touch(id);
    return this.#lock(id, () => this.#start(id));
  }

  async #start(id: string): Promise<WorkspaceStatusValue> {
    this.#invalidate(id);
    const imageId = await this.#ensureImage();
    const harness = this.#config.harnesses.get(id) ?? "omp";
    const accountId = this.#config.accounts.get(id);
    if (accountId === undefined)
      throw new ConflictError("Workspace is not registered.");
    const name = containerName(id);
    const network = await this.#ensureNetwork(id);
    await this.#ensureVolume(id);
    const vpn = this.#config.workspaceVpn.get(id);
    const killSwitch = vpn?.enabled ?? false;
    const tunneled = killSwitch && (vpn?.config.trim() ?? "") !== "";
    const vpnDns = tunneled ? this.#vpnResolver(vpn?.config) : undefined;
    const ports = parsePorts(this.#config.workspacePorts.get(id) ?? []);
    const envHash = this.#envHash(id, harness);
    let existing = await this.#inspect(id, true);
    const existingSidecar = await this.#sidecar(id, true);
    let sidecar: ContainerInspect | undefined;
    if (!killSwitch) {
      if (existingSidecar !== undefined) {
        // The workspace borrows the sidecar's network namespace. Stop it first
        // so removing that namespace cannot tear down a live workspace.
        if (existing?.State?.Status === "running") {
          await stopContainer(this.#config.dockerBin, name);
          existing.State.Status = "stopped";
        }
        await this.#removeStaleSidecar(id, existingSidecar);
      }
    } else {
      const reusable =
        existingSidecar === undefined
          ? undefined
          : await this.#reusableSidecar(
              id,
              existingSidecar,
              imageId,
              tunneled,
              ports,
              vpnDns,
            );
      if (reusable === undefined) {
        if (existing !== undefined) {
          if (existing.State?.Status === "running")
            await stopContainer(this.#config.dockerBin, name);
          await removeContainer(this.#config.dockerBin, name);
          this.#invalidate(id);
          existing = undefined;
        }
        sidecar = await this.#createSidecar(
          id,
          imageId,
          harness,
          accountId,
          network,
          ports,
          tunneled,
          vpnDns,
          existingSidecar,
        );
      } else {
        sidecar = reusable;
      }
    }
    const attach = sidecar === undefined ? network : `container:${sidecar.Id}`;
    const volumes = await this.#volumes(id, accountId);
    const containerPorts = sidecar === undefined ? ports : [];
    if (existing !== undefined) {
      if (
        await matchesConfig(
          existing,
          imageId,
          attach,
          harness,
          accountId,
          envHash,
          this.#config.capAdd,
          this.#config.securityOpts,
          this.#config.devices,
          this.#config.user,
          this.#config.shmMb,
          this.#config.pidsLimit,
          this.#config.memory,
          this.#config.cpus,
          volumes,
          containerPorts,
        )
      ) {
        if (existing.State?.Status !== "running") {
          await startContainer(this.#config.dockerBin, name);
          this.#invalidate(id);
        }
        if (vpnDns !== undefined)
          await writeResolver(this.#config.dockerBin, name, vpnDns);
        return "running";
      }
      if (existing.State?.Status === "running")
        await stopContainer(this.#config.dockerBin, name);
      await removeContainer(this.#config.dockerBin, name);
      this.#invalidate(id);
      existing = undefined;
    }
    await createContainer(this.#config.dockerBin, {
      name,
      workspaceId: id,
      imageId,
      labels: containerLabels(id, imageId, harness, accountId, envHash),
      network: attach,
      shmMb: this.#config.shmMb,
      securityOpts: this.#config.securityOpts,
      capAdd: this.#config.capAdd,
      devices: this.#config.devices,
      user: this.#config.user,
      volumes,
      ports: containerPorts,
      memory: this.#config.memory,
      cpus: this.#config.cpus,
      pidsLimit: this.#config.pidsLimit,
      environment: {
        WH_HARNESS: harness,
        WH_ISOLATION: "container",
        ...this.#gatewayEnvironment(id),
      },
    });
    await startContainer(this.#config.dockerBin, name);
    this.#invalidate(id);
    if (vpnDns !== undefined)
      await writeResolver(this.#config.dockerBin, name, vpnDns);
    return "running";
  }

  /** Resolve the provider DNS address, preferring the explicit container setting. */
  #vpnResolver(config: string | undefined): string | undefined {
    if (this.#config.vpnDns !== undefined) return this.#config.vpnDns;
    const match = /^\s*dhcp-option\s+DNS\s+(\S+)\s*$/im.exec(config ?? "");
    const address = match?.[1];
    return address !== undefined && isIP(address) === 4 ? address : undefined;
  }

  /** Replace a sidecar that no longer matches its profile, image, or ports. */
  async #reusableSidecar(
    id: string,
    existing: ContainerInspect,
    imageId: string,
    tunneled: boolean,
    ports: readonly string[],
    vpnDns: string | undefined,
  ): Promise<ContainerInspect | undefined> {
    const expected = await this.#sidecarHash(
      id,
      imageId,
      tunneled,
      ports,
      vpnDns,
    );
    if (
      labelOf(existing.Config?.Labels, "wh.vpnhash") !== expected ||
      existing.State?.Status === "removing"
    )
      return undefined;
    if (existing.State?.Status !== "running")
      await startContainer(this.#config.dockerBin, sidecarName(id));
    return existing;
  }

  /** Sidecar identity includes every input that changes its runtime policy. */
  async #sidecarHash(
    id: string,
    imageId: string,
    tunneled: boolean,
    ports: readonly string[],
    vpnDns: string | undefined,
  ): Promise<string> {
    const vpn = this.#config.workspaceVpn.get(id);
    const pins = await this.#gatewayAddresses(true);
    return createHash("sha256")
      .update(
        [
          imageId,
          tunneled ? "on" : "off",
          vpn?.config ?? "",
          vpn?.auth ?? "",
          this.#config.vpnLanSubnets,
          this.#config.modelGatewayUrl ?? "",
          vpnDns ?? "",
          pins.join(","),
          ...ports,
        ].join("\n"),
      )
      .digest("hex")
      .slice(0, 16);
  }

  async #gatewayAddresses(requireIpv4 = false): Promise<string[]> {
    if (
      this.#config.modelGatewayUrl === undefined ||
      this.#config.modelGatewaySecret === undefined
    )
      return [];
    const host = new URL(this.#config.modelGatewayUrl).hostname.replaceAll(
      /^\[|\]$/g,
      "",
    );
    if (isIP(host) === 4) return [host];
    if (isIP(host) === 6 && requireIpv4)
      throw new ConflictError(
        "VPN workspaces require an IPv4 model gateway address.",
      );
    const addresses = [
      ...new Set(
        (await lookup(host, { all: true }).catch(() => []))
          .filter(({ family }) => family === 4)
          .map(({ address }) => address),
      ),
    ].sort();
    if (requireIpv4 && addresses.length === 0)
      throw new ConflictError(
        "VPN workspaces require an IPv4 model gateway address.",
      );
    return addresses;
  }

  async #createSidecar(
    id: string,
    imageId: string,
    harness: string,
    accountId: string,
    network: string,
    ports: readonly string[],
    tunneled: boolean,
    vpnDns: string | undefined,
    existing: ContainerInspect | undefined,
  ): Promise<ContainerInspect> {
    const vpn = this.#config.workspaceVpn.get(id);
    if (tunneled && vpn === undefined)
      throw new ConflictError("Workspace VPN is not registered.");
    const name = sidecarName(id);
    if (existing !== undefined) {
      if (existing.State?.Status === "running")
        await stopContainer(this.#config.dockerBin, name);
      await removeContainer(this.#config.dockerBin, name);
    }
    const pins = await this.#gatewayAddresses(true);
    await createContainer(this.#config.dockerBin, {
      name,
      workspaceId: id,
      imageId,
      labels: [
        ...objectLabels(id),
        `wh.image=${imageId}`,
        `wh.harness=${harness}`,
        `wh.account=${accountId}`,
        "wh.role=vpn",
        `wh.vpnhash=${await this.#sidecarHash(
          id,
          imageId,
          tunneled,
          ports,
          vpnDns,
        )}`,
      ],
      network,
      volumes: [],
      ports,
      environment: {
        WH_VPN_PIN: pins.join(","),
        WH_VPN_DNS: vpnDns ?? "",
        WH_VPN_MODE: tunneled ? "on" : "off",
        WH_VPN_LAN_SUBNETS: this.#config.vpnLanSubnets,
      },
      shmMb: 64,
      capAdd: ["NET_ADMIN"],
      devices: ["/dev/net/tun"],
      user: "0:0",
      securityOpts: ["no-new-privileges=true"],
      pidsLimit: this.#config.pidsLimit,
      entrypoint: `${containerPaths.appDir}/src/runner/vpn-ctl.sh`,
    });
    if (tunneled) {
      const auth = vpn?.auth.trim() ?? "";
      await copyInto(
        this.#config.dockerBin,
        name,
        "/etc/wh-vpn/config.ovpn",
        runtimeVpnConfig(
          vpn?.config ?? "",
          auth ? "/etc/wh-vpn/auth.txt" : undefined,
          { tcpFallback: false },
        ),
      );
      await copyInto(
        this.#config.dockerBin,
        name,
        "/etc/wh-vpn/auth.txt",
        vpnAuthFile(auth),
      );
    }
    await startContainer(this.#config.dockerBin, name);
    const created = await this.#sidecar(id, true);
    if (created === undefined) throw new DockerCommandError(null);
    return created;
  }

  async #removeStaleSidecar(
    id: string,
    existing?: ContainerInspect,
  ): Promise<void> {
    const sidecar = existing ?? (await this.#sidecar(id, true));
    if (sidecar === undefined) return;
    if (sidecar.State?.Status === "running")
      await stopContainer(this.#config.dockerBin, sidecarName(id));
    await removeContainer(this.#config.dockerBin, sidecarName(id));
    this.#sidecarCache.delete(id);
  }

  async #ensureVolume(id: string): Promise<void> {
    const name = volumeName(id);
    const existing = await lookupVolume(this.#config.dockerBin, name);
    if (existing === undefined) {
      await createVolume(this.#config.dockerBin, name, objectLabels(id));
      return;
    }
    assertOwned("volume", id, existing.Labels);
  }

  async #ensureNetwork(id: string): Promise<string> {
    const name = networkName(id);
    const existing = await lookupNetwork(this.#config.dockerBin, name);
    if (existing === undefined) {
      await createNetwork(this.#config.dockerBin, name, objectLabels(id));
      return name;
    }
    assertOwned("network", id, existing.Labels);
    if (existing.Driver !== "bridge")
      throw new ConflictError(`The network ${name} is not a bridge network.`);
    return name;
  }

  async #volumes(id: string, accountId: string): Promise<string[]> {
    const volumes = [`${volumeName(id)}:${containerPaths.home}`];
    const root = this.#config.toolArchivesRoot;
    if (root) {
      const source = join(root, accountId);
      try {
        if ((await stat(source)).isDirectory())
          volumes.push(`${source}:${containerPaths.toolArchives}:ro`);
      } catch {
        // No archives for this account yet; the mount is optional.
      }
    }
    return volumes;
  }

  #gatewayValues(id: string): string[] {
    const { modelGatewayUrl, modelGatewaySecret } = this.#config;
    if (!modelGatewayUrl || !modelGatewaySecret) return [];
    return [
      `WH_MODEL_GATEWAY_URL=${modelGatewayUrl}`,
      `WH_MODEL_GATEWAY_KEY=${workspaceGatewayKey(modelGatewaySecret, id)}`,
    ];
  }

  #gatewayEnvironment(id: string): Record<string, string> {
    const values = this.#gatewayValues(id);
    return Object.fromEntries(
      values.map((value) => {
        const index = value.indexOf("=");
        return [value.slice(0, index), value.slice(index + 1)];
      }),
    );
  }

  #envHash(id: string, harness: string): string {
    return createHash("sha256")
      .update([harness, ...this.#gatewayValues(id)].join("\n"))
      .digest("hex")
      .slice(0, 16);
  }

  async waitUntilReady(rawId: string, sessionId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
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
              if (snapshot.status !== "interrupted") return;
            }
          }
        }
      } catch {
        // Container and runner startup are eventually consistent.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new ConflictError("The workspace runner did not become ready.");
  }

  async waitUntilRunnerReady(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await this.#runnerHealthy(id)) return;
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
    this.#invalidate(id);
    const container = await this.#inspect(id, true);
    if (container?.State?.Status === "running")
      await stopContainer(this.#config.dockerBin, containerName(id));
    const sidecar = await this.#sidecar(id, true);
    if (sidecar?.State?.Status === "running")
      await stopContainer(this.#config.dockerBin, sidecarName(id));
    this.#invalidate(id);
    return "stopped";
  }

  async delete(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    await this.#lock(id, async () => {
      this.#invalidate(id);
      const container = await this.#inspect(id, true);
      if (container !== undefined)
        await removeContainer(this.#config.dockerBin, containerName(id));
      const sidecar = await this.#sidecar(id, true);
      if (sidecar !== undefined)
        await removeContainer(this.#config.dockerBin, sidecarName(id));
      const volume = await lookupVolume(this.#config.dockerBin, volumeName(id));
      if (volume !== undefined) {
        assertOwned("volume", id, volume.Labels);
        await removeVolume(this.#config.dockerBin, volumeName(id));
      }
      const network = await lookupNetwork(
        this.#config.dockerBin,
        networkName(id),
      );
      if (network !== undefined) {
        assertOwned("network", id, network.Labels);
        await removeNetwork(this.#config.dockerBin, networkName(id));
      }
      this.#idle.delete(id);
      this.#autoStop.delete(id);
      this.#config.harnesses.delete(id);
      this.#config.accounts.delete(id);
      this.#config.workspacePorts.delete(id);
      this.#config.workspaceVpn.delete(id);
      this.#invalidate(id);
    });
  }

  async requireRunning(rawId: string): Promise<WorkspaceHandle> {
    const id = workspaceId.parse(rawId);
    const container = await this.#inspect(id);
    if (container === undefined || !(await this.#isRunning(id, container)))
      throw new ConflictError("Start the workspace before chatting.");
    return {
      id: containerName(id),
      workspaceId: id,
      isolation: "container",
    };
  }

  async #runnerHealthy(id: string): Promise<boolean> {
    try {
      const handle = await this.requireRunning(id);
      const response = await this.execCapture(handle, [
        "node",
        "-e",
        `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/diagnostic" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); q.on("error", () => process.exit(1)); q.end();`,
      ]);
      return response.code === 0;
    } catch (error) {
      if (error instanceof ConflictError) return false;
      throw error;
    }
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
      if (error instanceof ConflictError) return false;
      return true;
    }
  }

  execCapture(
    handle: WorkspaceHandle,
    argv: readonly string[],
    input?: string,
  ): Promise<{ code: number | null; stdout: Buffer }> {
    return runDockerCapture(
      this.#config.dockerBin,
      ["exec", "-i", handle.id, ...argv],
      input,
    );
  }

  execStream(handle: WorkspaceHandle, argv: readonly string[]): ChildProcess {
    return spawn(this.#config.dockerBin, ["exec", "-i", handle.id, ...argv], {
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
}
