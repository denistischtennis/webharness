import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The Docker CLI itself could not be started (missing binary). */
export class DockerUnavailableError extends Error {
  override readonly name = "DockerUnavailableError";
}

/** A Docker command ran but reported a failure; never carries raw output. */
export class DockerCommandError extends Error {
  override readonly name = "DockerCommandError";
  readonly command: string;
  readonly exitCode: number | null;
  constructor(command: string, exitCode: number | null) {
    super(
      `docker ${command} failed${exitCode === null ? "" : ` (exit ${exitCode})`}.`,
    );
    this.command = command;
    this.exitCode = exitCode;
  }
}

export interface DockerResult {
  code: number | null;
  stdout: Buffer;
}

const maxBuffer = 4 * 1024 * 1024;

/** Run one Docker CLI invocation without exposing subprocess data. */
export function runDocker(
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
  let settled = false;
  const fail = () => {
    if (settled) return false;
    settled = true;
    return true;
  };
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (!fail()) return;
    reject(
      error.code === "ENOENT"
        ? new DockerUnavailableError("The Docker command is not available.")
        : new DockerCommandError(args.join(" "), null),
    );
  });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBuffer) {
      if (fail()) {
        child.kill("SIGKILL");
        reject(new DockerCommandError(args.join(" "), null));
      }
      return;
    }
    chunks.push(chunk);
  });
  child.stderr.resume();
  child.on("close", (code) => {
    if (!fail()) return;
    const stdout = Buffer.concat(chunks);
    if (code === 0) resolve({ code, stdout });
    else reject(new DockerCommandError(args.join(" "), code));
  });
  if (input === undefined) child.stdin.end();
  else {
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return promise;
}

/** First identifier listed by a fixed `docker <kind> ls` query. */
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

export interface ContainerInspect {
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

export interface VolumeInspect {
  Name: string;
  Labels?: Record<string, string> | null;
}

export interface NetworkInspect {
  Name: string;
  Driver?: string;
  Labels?: Record<string, string> | null;
}

/** Images are addressed by their strict ID; `reference=` filters do not match IDs. */
export async function findImage(
  dockerBin: string,
  imageId: string,
): Promise<string> {
  const result = await runDocker(dockerBin, [
    "image",
    "inspect",
    "--format",
    "{{ .Id }}",
    imageId,
  ]);
  const raw = result.stdout.toString("utf8").trim();
  // Docker prints `sha256:<hex>` while Podman prints the bare hex.
  const id = raw.startsWith("sha256:") ? raw : `sha256:${raw}`;
  const expected = imageId.startsWith("sha256:")
    ? imageId
    : `sha256:${imageId}`;
  if (id !== expected) {
    throw new DockerCommandError(`image inspect ${imageId}`, null);
  }
  return id;
}

export async function findImagesByLabels(
  dockerBin: string,
  labels: readonly string[],
): Promise<string[]> {
  const result = await runDocker(dockerBin, [
    "image",
    "ls",
    ...labels.flatMap((label) => ["--filter", `label=${label}`]),
    "--format",
    "{{ .ID }}",
  ]);
  return [
    ...new Set(result.stdout.toString("utf8").split("\n").filter(Boolean)),
  ];
}

export async function removeImage(
  dockerBin: string,
  imageId: string,
): Promise<void> {
  await runDocker(dockerBin, ["image", "remove", "--force", imageId]);
}

/** Container, volume, and network existence uses exact-name listing. */
export async function lookupContainer(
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

/**
 * Pin one destination through the container's own bridge gateway with a /32
 * route. VPN clients started inside a workspace add supernet routes (Proton
 * pushes 0.0.0.0/1 + 128.0.0.0/1 via tun0) that would otherwise capture the
 * agent's replies to the model gateway and blackhole them into the tunnel;
 * a more-specific /32 added at start wins forever, even while the tunnel is up.
 */
export async function pinGatewayRoute(
  dockerBin: string,
  container: string,
  destination: string,
): Promise<boolean> {
  const inspect = await lookupContainer(dockerBin, container);
  if (inspect === undefined) return false;
  const gateway = Object.values(inspect.NetworkSettings?.Networks ?? {})
    .flatMap((network) => network?.Gateway ?? [])
    .find((address) => address !== "");
  if (gateway === undefined) return false;
  await runDocker(dockerBin, [
    "exec",
    container,
    "ip",
    "route",
    "replace",
    `${destination}/32`,
    "via",
    gateway,
  ]);
  return true;
}

export async function lookupVolume(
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

export async function lookupNetwork(
  dockerBin: string,
  name: string,
): Promise<NetworkInspect | undefined> {
  // Docker emits `Name`/`Driver` while Podman emits `name`/`driver`, so inspect
  // by name directly and normalise the two shapes.
  const result = await runDocker(dockerBin, ["network", "inspect", name]).catch(
    () => undefined,
  );
  if (!result) return undefined;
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

export interface CreateContainerArgs {
  name: string;
  workspaceId: string;
  imageId: string;
  labels: readonly string[];
  network: string;
  /** Named-volume mounts only, e.g. `wh-<uuid>-data:/home/node`. */
  volumes: readonly string[];
  /** Published ports, e.g. `["8090:80"]`; an empty list keeps the container dark. */
  ports: readonly string[];
  /** Fixed environment derived by the runtime; never supplied by clients. */
  environment?: Readonly<Record<string, string>>;
  /** /dev/shm size in MiB; Docker's 64 MiB default is too small for Chromium. */
  shmMb: number;
  /** Capabilities granted on top of the drop set; `["ALL"]` means everything. */
  capAdd: readonly string[];
  /** Host device paths passed with `--device`, e.g. `["/dev/net/tun"]`. */
  devices: readonly string[];
  /** Container user passed to `--user`; root keeps TUN/ioctl available. */
  user: string;
  /** Overrides the image entrypoint (used by the VPN sidecar). */
  entrypoint?: string;
  /** Arguments passed to the entrypoint when it is overridden. */
  command?: readonly string[];
  /** `--security-opt` values, e.g. `["no-new-privileges=true", "apparmor=unconfined"]`. */
  securityOpts: readonly string[];
}

/** Fixed container configuration; nothing here comes from clients. */
export async function createContainer(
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
    // Podman rejects `--cap-drop ALL` together with `--cap-add ALL`, so the
    // drop set is only emitted for a curated capability list.
    ...(args.capAdd.includes("ALL")
      ? ["--cap-add", "ALL"]
      : [
          "--cap-drop",
          "ALL",
          ...args.capAdd.map((c) => ["--cap-add", c]),
        ].flat()),
    ...args.securityOpts.flatMap((option) => ["--security-opt", option]),
    "--restart",
    "no",
    "--shm-size",
    `${args.shmMb}m`,
    "--network",
    args.network,
    ...args.volumes.flatMap((mount) => ["--volume", mount]),
    ...args.ports.flatMap((port) => ["--publish", port]),
    ...args.devices.flatMap((device) => ["--device", device]),
  ];
  for (const [name, value] of Object.entries(args.environment ?? {})) {
    cli.push("-e", `${name}=${value}`);
  }
  for (const label of args.labels) cli.push("--label", label);
  cli.push(args.imageId, ...(args.command ?? []));
  const result = await runDocker(dockerBin, cli);
  return result.stdout.toString("utf8").trim();
}

/** Copies text content into a path inside a container, even while stopped. */
export async function copyInto(
  dockerBin: string,
  container: string,
  path: string,
  content: string,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "wh-copy-"));
  try {
    const file = join(dir, basename(path));
    await writeFile(file, content, { mode: 0o600 });
    try {
      await runDocker(dockerBin, ["cp", file, `${container}:${path}`]);
    } catch {
      // Missing parent: docker cp cannot create it for a file source, so copy
      // the parent as a directory instead (which also merges into existing).
      const staged = join(dir, basename(dirname(path)));
      await mkdir(staged);
      await rm(file, { force: true });
      await writeFile(join(staged, basename(path)), content, { mode: 0o600 });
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

export async function startContainer(
  dockerBin: string,
  name: string,
): Promise<void> {
  await runDocker(dockerBin, ["start", name]);
}

export async function stopContainer(
  dockerBin: string,
  name: string,
): Promise<void> {
  await runDocker(dockerBin, ["stop", "--time", "10", name]);
}

export async function removeContainer(
  dockerBin: string,
  name: string,
): Promise<void> {
  await runDocker(dockerBin, ["remove", "--force", name]);
}
export async function removeVolume(
  dockerBin: string,
  name: string,
): Promise<void> {
  await runDocker(dockerBin, ["volume", "remove", name]);
}

export async function removeNetwork(
  dockerBin: string,
  name: string,
): Promise<void> {
  await runDocker(dockerBin, ["network", "remove", name]);
}

export async function createVolume(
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

export async function createNetwork(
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

/** Execute a fixed argv inside a container and capture its stdout. */
export async function execCapture(
  dockerBin: string,
  container: string,
  argv: readonly string[],
  input?: string,
): Promise<{ code: number | null; stdout: Buffer }> {
  return runDocker(dockerBin, ["exec", "-i", container, ...argv], input);
}

/** Execute a fixed argv inside a container as a streaming child process. */
export function execStream(
  dockerBin: string,
  container: string,
  argv: readonly string[],
): ChildProcess {
  return spawn(dockerBin, ["exec", "-i", container, ...argv], {
    stdio: ["pipe", "pipe", "pipe"],
  });
}
