import { createHash, createHmac } from "node:crypto";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { workspaceId } from "../shared/portal.ts";
import { sessionSnapshot } from "../shared/session.ts";
import type { RuntimeConfig } from "./config.ts";
import {
  containerName,
  containerPaths,
  objectLabels,
  resolveNetworkName,
  volumeName,
} from "./config.ts";
import {
  type ContainerInspect,
  copyInto,
  createContainer,
  createNetwork,
  createVolume,
  execCapture,
  findImage,
  findImagesByLabels,
  lookupContainer,
  lookupNetwork,
  lookupVolume,
  pinGatewayRoute,
  removeContainer,
  removeImage,
  removeNetwork,
  removeVolume,
  startContainer,
  stopContainer,
} from "./docker.ts";

/** An existing Docker object carries a name this runtime did not create. */
export class OwnershipError extends Error {
  override readonly name = "OwnershipError";
}

/** The request conflicts with the current workspace or configuration. */
export class ConflictError extends Error {
  override readonly name = "ConflictError";
}

export type WorkspaceStatusValue = "stopped" | "running";

const labelOf = (
  labels: Record<string, string> | null | undefined,
  key: string,
): string | undefined => labels?.[key];

/**
 * Reduced capability set for workspaces whose network namespace is owned by
 * a VPN sidecar: without NET_ADMIN the agent cannot touch the sidecar's
 * firewall or routes, which is what makes the killswitch enforced rather
 * than merely advisory. Mirrors Docker's default set plus SYS_PTRACE.
 */
const VPN_ATTACHED_CAPS = [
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

function assertOwned(
  kind: "container" | "volume" | "network",
  id: string,
  labels: Record<string, string> | null | undefined,
): void {
  if (
    labelOf(labels, "wh.managed") !== "true" ||
    labelOf(labels, "wh.workspace") !== id
  ) {
    throw new OwnershipError(
      `The ${kind} named for workspace ${id} is not managed by this runtime.`,
    );
  }
}

/** True when the existing container already reflects the current configuration. */
export async function matchesConfig(
  container: ContainerInspect,
  dockerBin: string,
  imageId: string,
  network: string,
  harness: string,
  accountId: string,
  capAdd: readonly string[],
  devices: readonly string[],
  user: string,
  volumes: readonly string[],
  ports: readonly string[],
): Promise<boolean> {
  const hex = (value: string) => value.replace(/^sha256:/, "");
  // Docker reports the image id while Podman reports the tag reference, so a
  // non-hex value is resolved through the engine before comparing.
  const reported = container.Config?.Image ?? "";
  const actualImage =
    hex(reported).length === 64
      ? hex(reported)
      : hex(await findImage(dockerBin, reported).catch(() => ""));
  if (actualImage !== hex(imageId)) return false;
  if (container.Config?.Labels?.["wh.harness"] !== harness) return false;
  if (container.Config?.Labels?.["wh.account"] !== accountId) return false;
  const reportedUser = container.Config?.User ?? "";
  const wantUser = user.includes(":") ? user : `${user}:0`;
  const haveUser = reportedUser.includes(":")
    ? reportedUser
    : `${reportedUser}:0`;
  if (haveUser !== wantUser) return false;
  // Docker leaves NetworkSettings.Networks empty for containers that join
  // another container's namespace (`container:<id>`), so compare the created
  // mode via HostConfig.NetworkMode, which every engine mirrors faithfully.
  const reportedMode =
    container.HostConfig?.NetworkMode ??
    Object.keys(container.NetworkSettings?.Networks ?? {})[0] ??
    "";
  const networkOk =
    network === "none"
      ? reportedMode === "" || reportedMode === "none"
      : reportedMode === network;
  // Docker records `--cap-add ALL` verbatim while Podman expands it into the
  // full `CAP_*` list, so both engines collapse to one canonical key.
  const capKey = (list: readonly string[]): string =>
    list.length > 30 || list.some((c) => c.toUpperCase() === "ALL")
      ? "ALL"
      : [...list]
          .map((c) => c.replace(/^CAP_/, "").toUpperCase())
          .sort()
          .join(",");
  const actualCaps = container.HostConfig?.CapAdd ?? [];
  // Podman leaves HostConfig.Devices empty for some `--device` entries, so an
  // empty report never contradicts the request.
  const actualDevices = (container.HostConfig?.Devices ?? []).map(
    ({ PathOnHost, PathInContainer }) => PathInContainer ?? PathOnHost,
  );
  const devicesOk =
    devices.length === 0 ||
    actualDevices.length === 0 ||
    (actualDevices.length === devices.length &&
      devices.every((device) => actualDevices.includes(device)));
  // Docker reports `source:target`, Podman appends mount options.
  const bindKey = (entry: string) => entry.split(":").slice(0, 2).join(":");
  const actualBinds = (container.HostConfig?.Binds ?? []).map(bindKey);
  const expectedBinds = volumes.map(bindKey);
  // Docker reports published ports as `container/proto: [{HostIp,HostPort}]`.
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
  // Unlike devices, engines always report PortBindings truthfully, so any
  // difference (including removing all publishes) must force a recreate.
  const portsOk =
    actualPorts.size === expectedPorts.size &&
    [...expectedPorts].every((entry) => actualPorts.has(entry));
  return (
    networkOk &&
    capKey(actualCaps) === capKey(capAdd) &&
    devicesOk &&
    portsOk &&
    actualBinds.length === expectedBinds.length &&
    expectedBinds.every((mount) => actualBinds.includes(mount))
  );
}

function workspaceKey(secret: string, id: string): string {
  return `wh_${id}_${createHmac("sha256", secret).update(id).digest("base64url")}`;
}

export interface IdleState {
  lastActivity: number;
  connections: number;
}

/**
 * Serialized, idempotent lifecycle for one Docker workspace per account.
 * Only the fixed image ID from configuration is ever used for creation.
 */
export class WorkspaceManager {
  readonly #config: RuntimeConfig;
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #idle = new Map<string, IdleState>();
  readonly #autoStop = new Map<string, boolean>();
  #idleTimer: NodeJS.Timeout | undefined;

  constructor(config: RuntimeConfig) {
    this.#config = config;
    if (config.idleStopMs > 0) {
      const interval = Math.max(1_000, Math.min(config.idleStopMs, 60_000));
      this.#idleTimer = setInterval(() => void this.sweepIdle(), interval);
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
  setAutoStop(rawId: string, enabled: boolean): void {
    const id = WorkspaceManager.#validate(rawId);
    const previous = this.#autoStop.get(id);
    this.#autoStop.set(id, enabled);
    const state = this.#state(id);
    if (enabled && previous === false) state.lastActivity = Date.now();
  }

  touch(rawId: string): void {
    this.#state(WorkspaceManager.#validate(rawId)).lastActivity = Date.now();
  }

  connect(
    rawId: string,
    activity: "active" | "passive" = "active",
  ): () => void {
    const id = WorkspaceManager.#validate(rawId);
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
      if ((await this.stop(id)) === "stopped") stopped.push(id);
      this.#idle.delete(id);
    }
    return stopped;
  }

  close(): void {
    clearInterval(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  /** Fail fast when Docker or the pinned image is unusable. */
  async verify(): Promise<void> {
    await findImage(this.#config.dockerBin, this.#config.imageId);
  }

  /** Run one task at a time per workspace; callers never race Docker calls. */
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

  static #validate(raw: string): string {
    return workspaceId.parse(raw);
  }

  /** `stopped` covers both an absent and a non-running container. */
  async status(rawId: string): Promise<WorkspaceStatusValue> {
    const id = WorkspaceManager.#validate(rawId);
    return this.#lock(id, async (): Promise<WorkspaceStatusValue> => {
      const container = await lookupContainer(
        this.#config.dockerBin,
        containerName(id),
      );
      if (container === undefined) return "stopped";
      assertOwned("container", id, container.Config?.Labels);
      return container.State?.Status === "running" ? "running" : "stopped";
    });
  }

  async diagnostic(rawId: string) {
    const id = WorkspaceManager.#validate(rawId);
    const harness = this.#config.harnesses.get(id) ?? "omp";
    const container = await lookupContainer(
      this.#config.dockerBin,
      containerName(id),
    );
    if (!container)
      return {
        status: "stopped" as const,
        runner: "stopped" as const,
        image: null,
        harness,
        baseImage: this.#config.imageId,
      };
    assertOwned("container", id, container.Config?.Labels);
    const running = container.State?.Status === "running";
    let runner: "ok" | "unavailable" | "stopped" = "stopped";
    if (running) {
      const response = await execCapture(this.#config.dockerBin, container.Id, [
        "node",
        "-e",
        `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/diagnostic" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); q.on("error", () => process.exit(1)); q.end();`,
      ]).catch(() => null);
      runner = response?.code === 0 ? "ok" : "unavailable";
    }
    return {
      status: running ? ("running" as const) : ("stopped" as const),
      runner,
      image: container.Config?.Image ?? null,
      harness,
      baseImage: this.#config.imageId,
    };
  }

  /** Create or replace with the selected image, then start the workspace. */
  async start(rawId: string): Promise<WorkspaceStatusValue> {
    const id = WorkspaceManager.#validate(rawId);
    this.touch(id);
    return this.#lock(id, () => this.#start(id));
  }

  async #start(id: string): Promise<WorkspaceStatusValue> {
    const { dockerBin } = this.#config;
    const imageId =
      this.#config.workspaceImages.get(id) ?? this.#config.imageId;
    const network = await this.#ensureNetwork(id);
    await this.#ensureVolume(id);
    const harness = this.#config.harnesses.get(id) ?? "omp";
    const accountId = this.#config.accounts.get(id);
    if (!accountId) throw new ConflictError("Workspace is not registered.");
    const name = containerName(id);
    const vpn = this.#config.workspaceVpn.get(id);
    const killSwitch = vpn !== undefined && vpn.enabled;
    const tunneled = killSwitch && (vpn?.config ?? "") !== "";
    const allPorts = this.#config.workspacePorts.get(id) ?? [];
    const wantsSidecar = killSwitch && network !== "none";
    const existingWorkspace = await lookupContainer(dockerBin, name);
    if (existingWorkspace !== undefined)
      assertOwned("container", id, existingWorkspace.Config?.Labels);
    let sidecar: string | undefined;
    if (!wantsSidecar) {
      await this.#removeStaleSidecar(dockerBin, id);
    } else {
      const reusable = await this.#reusableSidecar(
        dockerBin,
        id,
        imageId,
        tunneled,
      );
      if (reusable !== undefined) {
        sidecar = reusable;
      } else {
        // A fresh sidecar publishes the workspace's host ports; they only
        // become free when the old workspace container is removed, so tear it
        // down first and recreate it against the new namespace below.
        if (existingWorkspace !== undefined) {
          if (existingWorkspace.State?.Status === "running")
            await stopContainer(dockerBin, name);
          await removeContainer(dockerBin, name);
        }
        sidecar = await this.#createSidecar(
          dockerBin,
          id,
          imageId,
          harness,
          network,
          allPorts,
          tunneled,
        );
      }
    }
    const attach = sidecar === undefined ? network : `container:${sidecar}`;
    const volumes = [
      `${volumeName(id)}:${containerPaths.home}`,
      `${join(this.#config.toolArchivesRoot, accountId)}:${containerPaths.toolArchives}:ro`,
      ...this.#config.extraMounts,
    ];
    const ports = sidecar === undefined ? allPorts : [];
    const capAdd =
      sidecar === undefined ? this.#config.capAdd : VPN_ATTACHED_CAPS;
    const devices = sidecar === undefined ? this.#config.devices : [];
    const securityOpts =
      sidecar === undefined
        ? this.#config.securityOpts
        : ["no-new-privileges=true"];
    const existing = await lookupContainer(dockerBin, name);
    if (existing !== undefined) {
      assertOwned("container", id, existing.Config?.Labels);
      const running = existing.State?.Status === "running";
      if (
        await matchesConfig(
          existing,
          dockerBin,
          imageId,
          attach,
          harness,
          accountId,
          capAdd,
          devices,
          this.#config.user,
          volumes,
          ports,
        )
      ) {
        if (!running) await startContainer(dockerBin, name);
        if (sidecar === undefined) await this.#pinModelGateway(dockerBin, name);
        return "running";
      }
      if (running) await stopContainer(dockerBin, name);
      await removeContainer(dockerBin, name);
    }
    await createContainer(dockerBin, {
      name,
      workspaceId: id,
      imageId,
      labels: [
        ...objectLabels(id, imageId, harness),
        `wh.account=${accountId}`,
      ],
      network: attach,
      shmMb: this.#config.shmMb,
      securityOpts,
      capAdd,
      devices,
      user: this.#config.user,
      volumes,
      ports,
      environment: {
        WH_HARNESS: harness,
        ...(this.#config.modelGatewayUrl && this.#config.modelGatewaySecret
          ? {
              WH_MODEL_GATEWAY_URL: this.#config.modelGatewayUrl,
              WH_MODEL_GATEWAY_KEY: workspaceKey(
                this.#config.modelGatewaySecret,
                id,
              ),
            }
          : {}),
      },
    });
    await startContainer(dockerBin, name);
    if (sidecar === undefined) await this.#pinModelGateway(dockerBin, name);
    return "running";
  }

  /** Removes the vpn sidecar container left behind when the kill switch is off. */
  async #removeStaleSidecar(dockerBin: string, id: string): Promise<void> {
    const sidecarName = `${containerName(id)}-vpn`;
    const existing = await lookupContainer(dockerBin, sidecarName);
    if (existing === undefined) return;
    assertOwned("container", id, existing.Config?.Labels);
    if (existing.State?.Status === "running")
      await stopContainer(dockerBin, sidecarName);
    await removeContainer(dockerBin, sidecarName);
  }

  /** Content hash identifying a sidecar configuration (mode, config, LANs). */
  #sidecarHash(id: string, tunneled: boolean): string {
    const vpn = this.#config.workspaceVpn.get(id);
    return createHash("sha256")
      .update(
        tunneled
          ? `on\n${vpn?.config ?? ""}\n${vpn?.auth ?? ""}`
          : `off\n${this.#config.vpnLanSubnets}`,
      )
      .digest("hex")
      .slice(0, 16);
  }

  /**
   * Returns the id of an existing sidecar that already matches the requested
   * image and config hash (starting it when stopped); undefined when a new
   * sidecar has to be created.
   */
  async #reusableSidecar(
    dockerBin: string,
    id: string,
    imageId: string,
    tunneled: boolean,
  ): Promise<string | undefined> {
    const name = `${containerName(id)}-vpn`;
    const existing = await lookupContainer(dockerBin, name);
    if (existing === undefined) return undefined;
    assertOwned("container", id, existing.Config?.Labels);
    if (
      labelOf(existing.Config?.Labels, "wh.vpnhash") !==
        this.#sidecarHash(id, tunneled) ||
      labelOf(existing.Config?.Labels, "wh.image") !== imageId
    )
      return undefined;
    if (existing.State?.Status !== "running")
      await startContainer(dockerBin, name);
    // Engines normalize `container:<name>` to the full id, and matchesConfig
    // compares against that normalized form.
    return existing.Id;
  }

  /**
   * Creates (replacing any stale container) and starts the vpn-ctl sidecar
   * that owns the workspace's network namespace, firewall and published ports.
   */
  async #createSidecar(
    dockerBin: string,
    id: string,
    imageId: string,
    harness: string,
    network: string,
    ports: readonly string[],
    tunneled: boolean,
  ): Promise<string> {
    const vpn = this.#config.workspaceVpn.get(id);
    if (tunneled && vpn === undefined)
      throw new ConflictError("Workspace VPN is not registered.");
    const name = `${containerName(id)}-vpn`;
    const existing = await lookupContainer(dockerBin, name);
    if (existing !== undefined) {
      assertOwned("container", id, existing.Config?.Labels);
      if (existing.State?.Status === "running")
        await stopContainer(dockerBin, name);
      await removeContainer(dockerBin, name);
    }
    const created = await createContainer(dockerBin, {
      name,
      workspaceId: id,
      imageId,
      labels: [
        "wh.managed=true",
        `wh.workspace=${id}`,
        `wh.image=${imageId}`,
        `wh.harness=${harness}`,
        `wh.account=${this.#config.accounts.get(id) ?? ""}`,
        "wh.role=vpn",
        `wh.vpnhash=${this.#sidecarHash(id, tunneled)}`,
      ],
      network,
      volumes: [],
      ports: [...ports],
      environment: {
        WH_VPN_PIN: this.#modelGatewayAddress() ?? "",
        WH_VPN_MODE: tunneled ? "on" : "off",
        WH_VPN_LAN_SUBNETS: this.#config.vpnLanSubnets,
      },
      shmMb: 64,
      capAdd: ["NET_ADMIN"],
      devices: ["/dev/net/tun"],
      user: "0:0",
      securityOpts: ["no-new-privileges=true"],
      entrypoint: `${containerPaths.appDir}/src/runner/vpn-ctl.sh`,
    });
    if (tunneled) {
      await copyInto(
        dockerBin,
        name,
        "/etc/wh-vpn/config.ovpn",
        vpn?.config ?? "",
      );
      await copyInto(dockerBin, name, "/etc/wh-vpn/auth.txt", vpn?.auth ?? "");
    }
    await startContainer(dockerBin, name);
    return created;
  }

  /**
   * Best-effort veth pin of the model gateway address (see pinGatewayRoute);
   * images without iproute2 or non-IPv4 gateway URLs keep their default routing.
   */
  async #pinModelGateway(dockerBin: string, name: string): Promise<void> {
    const host = this.#modelGatewayAddress();
    if (host === undefined) return;
    try {
      await pinGatewayRoute(dockerBin, name, host);
    } catch {
      // Custom images without iproute2 simply keep their default routing.
    }
  }

  /** IPv4 address of the configured model gateway, when there is one. */
  #modelGatewayAddress(): string | undefined {
    const url = this.#config.modelGatewayUrl;
    if (url === undefined || this.#config.modelGatewaySecret === undefined)
      return undefined;
    const host = new URL(url).hostname;
    return isIPv4(host) ? host : undefined;
  }

  async waitUntilReady(rawId: string, sessionId: string): Promise<void> {
    const id = WorkspaceManager.#validate(rawId);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const container = await this.requireRunning(id);
        const response = await execCapture(
          this.#config.dockerBin,
          container.Id,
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
        // Container and session startup are eventually consistent.
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 200);
      await promise;
    }
    throw new ConflictError("The workspace runner did not become ready.");
  }
  async waitUntilRunnerReady(rawId: string): Promise<void> {
    const id = WorkspaceManager.#validate(rawId);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const container = await this.requireRunning(id);
        const response = await execCapture(
          this.#config.dockerBin,
          container.Id,
          [
            "node",
            "-e",
            `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/diagnostic" }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)); q.on("error", () => process.exit(1)); q.end();`,
          ],
        );
        if (response.code === 0) return;
      } catch {
        // Container startup and runner socket creation are eventually consistent.
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 200);
      await promise;
    }
    throw new ConflictError("The workspace runner did not become ready.");
  }

  /** Idempotent stop; an absent workspace is already stopped. */
  async stop(rawId: string): Promise<WorkspaceStatusValue> {
    const id = WorkspaceManager.#validate(rawId);
    this.touch(id);
    return this.#lock(id, async (): Promise<WorkspaceStatusValue> => {
      const { dockerBin } = this.#config;
      const name = containerName(id);
      const existing = await lookupContainer(dockerBin, name);
      if (existing === undefined) return "stopped";
      assertOwned("container", id, existing.Config?.Labels);
      if (existing.State?.Status === "running") {
        await stopContainer(dockerBin, name);
      }
      const sidecarName = `${name}-vpn`;
      const sidecar = await lookupContainer(dockerBin, sidecarName);
      if (sidecar !== undefined && sidecar.State?.Status === "running")
        await stopContainer(dockerBin, sidecarName);
      return "stopped";
    });
  }
  /** Permanently remove the owned container, volume, and managed network. */
  async delete(rawId: string): Promise<void> {
    const id = WorkspaceManager.#validate(rawId);
    await this.#lock(id, async () => {
      const { dockerBin, network } = this.#config;
      const container = await lookupContainer(dockerBin, containerName(id));
      if (container !== undefined) {
        assertOwned("container", id, container.Config?.Labels);
        await removeContainer(dockerBin, containerName(id));
      }
      const sidecarName = `${containerName(id)}-vpn`;
      const sidecar = await lookupContainer(dockerBin, sidecarName);
      if (sidecar !== undefined) {
        assertOwned("container", id, sidecar.Config?.Labels);
        await removeContainer(dockerBin, sidecarName);
      }
      const volume = await lookupVolume(dockerBin, volumeName(id));
      if (volume !== undefined) {
        assertOwned("volume", id, volume.Labels);
        await removeVolume(dockerBin, volumeName(id));
      }
      if (network.mode === "managed") {
        const name = resolveNetworkName(network, id);
        const existing = await lookupNetwork(dockerBin, name);
        if (existing !== undefined) {
          assertOwned("network", id, existing.Labels);
          await removeNetwork(dockerBin, name);
        }
      }
      this.#idle.delete(id);
      for (const image of await findImagesByLabels(dockerBin, [
        "wh.managed=true",
        `wh.workspace=${id}`,
      ]))
        await removeImage(dockerBin, image);
      this.#autoStop.delete(id);
      this.#config.harnesses.delete(id);
      this.#config.workspaceImages.delete(id);
      this.#config.accounts.delete(id);
    });
  }

  /** Activate an image; restore the previous image when readiness fails. */
  async activateImage(
    rawId: string,
    imageId: string | null,
  ): Promise<WorkspaceStatusValue> {
    const id = WorkspaceManager.#validate(rawId);
    this.touch(id);
    return this.#lock(id, async () => {
      const previous = this.#config.workspaceImages.get(id);
      const select = (selected?: string) => {
        if (selected) this.#config.workspaceImages.set(id, selected);
        else this.#config.workspaceImages.delete(id);
      };
      const removeExisting = async () => {
        const existing = await lookupContainer(
          this.#config.dockerBin,
          containerName(id),
        );
        if (existing === undefined) return;
        assertOwned("container", id, existing.Config?.Labels);
        if (existing.State?.Status === "running")
          await stopContainer(this.#config.dockerBin, containerName(id));
        await removeContainer(this.#config.dockerBin, containerName(id));
      };
      const selected = imageId ?? this.#config.imageId;
      await findImage(this.#config.dockerBin, selected);
      select(imageId ?? undefined);
      try {
        await removeExisting();
        const status = await this.#start(id);
        await this.waitUntilRunnerReady(id);
        return status;
      } catch (error) {
        select(previous);
        try {
          await removeExisting();
          await this.#start(id);
          await this.waitUntilRunnerReady(id);
        } catch {
          // Preserve the original activation failure; a later open retries the previous image.
        }
        throw error;
      }
    });
  }

  /** The running, owned container required before proxying chat traffic. */
  async requireRunning(rawId: string): Promise<ContainerInspect> {
    const id = WorkspaceManager.#validate(rawId);
    const container = await lookupContainer(
      this.#config.dockerBin,
      containerName(id),
    );
    if (container === undefined) {
      throw new ConflictError("Start the workspace before chatting.");
    }
    assertOwned("container", id, container.Config?.Labels);
    if (container.State?.Status !== "running") {
      throw new ConflictError("Start the workspace before chatting.");
    }
    return container;
  }

  async runnerBusy(id: string): Promise<boolean> {
    try {
      const container = await this.requireRunning(id);
      const response = await execCapture(this.#config.dockerBin, container.Id, [
        "node",
        "-e",
        `const { request } = require("node:http"); const q = request({ socketPath: ${JSON.stringify(containerPaths.runnerSocket)}, path: "/api/busy" }, (r) => { let body = ""; r.on("data", (chunk) => body += chunk); r.on("end", () => { process.stdout.write(body); process.exit(r.statusCode === 200 ? 0 : 1); }); }); q.on("error", () => process.exit(1)); q.end();`,
      ]);
      if (response.code !== 0) return true;
      const payload = JSON.parse(response.stdout.toString("utf8")) as {
        busy?: boolean;
      };
      return payload.busy !== false;
    } catch {
      return true;
    }
  }

  async #ensureVolume(id: string): Promise<void> {
    const { dockerBin } = this.#config;
    const name = volumeName(id);
    const existing = await lookupVolume(dockerBin, name);
    if (existing === undefined) {
      await createVolume(dockerBin, name, objectLabels(id));
      return;
    }
    assertOwned("volume", id, existing.Labels);
  }

  /** Resolve the fixed network for a workspace; create only in managed mode. */
  async #ensureNetwork(id: string): Promise<string> {
    const { network } = this.#config;
    if (network.mode === "none") return "none";
    const name = resolveNetworkName(network, id);
    const existing = await lookupNetwork(this.#config.dockerBin, name);
    if (existing === undefined) {
      if (network.mode === "managed") {
        await createNetwork(this.#config.dockerBin, name, objectLabels(id));
        return name;
      }
      throw new ConflictError(
        `The configured shared network ${name} does not exist.`,
      );
    }
    if (existing.Driver !== "bridge") {
      throw new OwnershipError(`The network ${name} is not a bridge network.`);
    }
    if (network.mode === "managed") assertOwned("network", id, existing.Labels);
    return name;
  }
}
