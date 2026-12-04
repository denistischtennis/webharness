import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { HarnessId } from "../shared/harness.ts";

/** Strict immutable local image ID accepted by this runtime. */
export const workspaceImageId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const dockerNetworkName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
/** Docker built-in networks are never valid attach targets. */
const builtinNetworks: Record<string, true> = {
  bridge: true,
  default: true,
  host: true,
};

export type RuntimeNetwork =
  | { mode: "none" }
  /** Per-workspace runtime-managed bridge network (`wh-<uuid>-net`). */
  | { mode: "managed" }
  /** Pre-existing operator-created user-defined bridge network. */
  | { mode: "shared"; name: string };

export interface RuntimeConfig {
  socketPath: string;
  imageId: string;
  dockerBin: string;
  network: RuntimeNetwork;
  /** /dev/shm size in MiB; Chromium needs more than the 64 MiB default. */
  shmMb: number;
  /** Capabilities granted to workspace containers; `["ALL"]` keeps them inside their own rootfs. */
  capAdd: string[];
  /** Host device paths passed to workspace containers, e.g. `["/dev/net/tun"]`. */
  devices: string[];
  /** Container user; TUN/ioctl work requires root, so the default is `0:0`. */
  user: string;
  /** `--security-opt` values for workspace containers. */
  securityOpts: string[];
  /** Extra bind mounts, e.g. `["/var/run/docker.sock:/var/run/docker.sock"]`. */
  extraMounts: string[];
  idleStopMs: number;
  modelGatewayUrl?: string;
  modelGatewaySecret?: string;
  harnesses: Map<string, HarnessId>;
  accounts: Map<string, string>;
  toolArchivesRoot: string;
  workspaceImages: Map<string, string>;
  workspacePorts: Map<string, string[]>;
  workspaceVpn: Map<string, { enabled: boolean; config: string; auth: string }>;
  /** LAN CIDRs kept reachable while a workspace has no active VPN tunnel. */
  vpnLanSubnets: string;
}

export function parseRuntimeConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  const socketPath = env.WH_RUNTIME_SOCKET ?? "";
  if (!isAbsolute(socketPath)) {
    throw new Error("WH_RUNTIME_SOCKET must be an absolute path.");
  }
  // Docker reports `sha256:<hex>` while Podman's `image inspect` returns the
  // bare hex, so normalise before validating.
  const rawImage = env.WH_WORKSPACE_IMAGE ?? "";
  const imageParse = workspaceImageId.safeParse(
    /^[0-9a-f]{64}$/.test(rawImage) ? `sha256:${rawImage}` : rawImage,
  );
  if (!imageParse.success) {
    throw new Error(
      "WH_WORKSPACE_IMAGE must be a strict sha256:<64 hex> local image ID.",
    );
  }
  const rawNetwork = env.WH_NETWORK ?? "none";
  let network: RuntimeNetwork;
  if (rawNetwork === "none") network = { mode: "none" };
  else if (rawNetwork === "bridge") network = { mode: "managed" };
  else if (
    dockerNetworkName.test(rawNetwork) &&
    !(rawNetwork.toLowerCase() in builtinNetworks)
  ) {
    network = { mode: "shared", name: rawNetwork };
  } else {
    throw new Error(
      "WH_NETWORK must be none, bridge, or a user-defined bridge network name.",
    );
  }
  const modelGatewayUrl = env.WH_MODEL_GATEWAY_URL;
  const modelGatewaySecret = env.WH_GATEWAY_SECRET;
  if ((modelGatewayUrl === undefined) !== (modelGatewaySecret === undefined)) {
    throw new Error(
      "WH_MODEL_GATEWAY_URL and WH_GATEWAY_SECRET must be configured together.",
    );
  }
  if (modelGatewayUrl && !z.url().safeParse(modelGatewayUrl).success) {
    throw new Error("WH_MODEL_GATEWAY_URL must be an absolute URL.");
  }
  const idleMinutes = z.coerce
    .number()
    .finite()
    .min(0)
    .max(7 * 24 * 60)
    .parse(env.WH_IDLE_STOP_MINUTES ?? "30");
  const configuredToolsRoot = resolve(
    env.WH_GLOBAL_TOOLS_ROOT ??
      join(env.WH_STATE_DIR ?? ".workspace-harness", "global-tools"),
  );
  mkdirSync(configuredToolsRoot, { recursive: true, mode: 0o700 });
  const toolArchivesRoot = realpathSync(configuredToolsRoot);
  const shmMb = z.coerce
    .number()
    .int()
    .min(64)
    .max(65_536)
    .parse(env.WH_WORKSPACE_SHM_MB ?? "1024");
  const capAdd = (env.WH_WORKSPACE_CAP_ADD ?? "ALL")
    .split(",")
    .map((entry) => entry.trim().toUpperCase())
    .filter(Boolean);
  if (
    !capAdd.length ||
    capAdd.some((entry) => !/^[A-Z][A-Z0-9_]*$/.test(entry))
  )
    throw new Error(
      "WH_WORKSPACE_CAP_ADD must be ALL or a comma-separated capability list.",
    );
  const devices = (env.WH_WORKSPACE_DEVICES ?? "/dev/net/tun")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (devices.some((entry) => !entry.startsWith("/")))
    throw new Error(
      "WH_WORKSPACE_DEVICES entries must be absolute device paths.",
    );
  const user = env.WH_WORKSPACE_USER ?? "0:0";
  if (!/^\d+(:\d+)?$/.test(user))
    throw new Error("WH_WORKSPACE_USER must be `uid` or `uid:gid`.");
  const securityOpts = (
    env.WH_WORKSPACE_SECURITY_OPTS ??
    "no-new-privileges=true,apparmor=unconfined"
  )
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!securityOpts.length)
    throw new Error(
      "WH_WORKSPACE_SECURITY_OPTS must list at least one option.",
    );
  const extraMounts = (env.WH_WORKSPACE_EXTRA_MOUNTS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (
    extraMounts.some(
      (entry) =>
        entry.split(":").length < 2 ||
        !entry
          .split(":")
          .slice(0, 2)
          .every((part) => part.startsWith("/")),
    )
  )
    throw new Error(
      "WH_WORKSPACE_EXTRA_MOUNTS entries must be `source:target[:mode]` with absolute paths.",
    );
  return {
    socketPath,
    imageId: imageParse.data,
    dockerBin: env.WH_DOCKER_BIN || "docker",
    network,
    shmMb,
    user,
    securityOpts,
    capAdd,
    devices,
    extraMounts,
    idleStopMs: idleMinutes * 60_000,
    modelGatewayUrl,
    modelGatewaySecret,
    workspaceImages: new Map(),
    workspacePorts: new Map(),
    workspaceVpn: new Map(),
    vpnLanSubnets: env.WH_VPN_LAN_SUBNETS ?? "192.168.1.0/24",
    harnesses: new Map(),
    accounts: new Map(),
    toolArchivesRoot,
  };
}

/** Fixed paths inside the workspace image; never supplied by clients. */
export const containerPaths = {
  home: "/home/node",
  workspace: "/home/node/workspace",
  stateDir: "/home/node/.workspace-harness",
  runnerSocket: "/home/node/.workspace-harness/runner.sock",
  appDir: "/opt/workspace-harness",
  bridge: "/opt/workspace-harness/src/runtime/bridge.ts",
  toolArchives: "/opt/workspace-harness/tool-archives",
} as const;

export const containerName = (id: string) => `wh-${id}`;
export const volumeName = (id: string) => `wh-${id}-data`;
export const managedNetworkName = (id: string) => `wh-${id}-net`;

/** Deterministic labels marking every durable object this runtime owns. */
export function objectLabels(
  id: string,
  imageId?: string,
  harness?: HarnessId,
): string[] {
  const labels = [`wh.managed=true`, `wh.workspace=${id}`];
  if (imageId !== undefined) labels.push(`wh.image=${imageId}`);
  if (harness !== undefined) labels.push(`wh.harness=${harness}`);
  return labels;
}

/** Resolve the network a workspace container attaches to at creation. */
export function resolveNetworkName(
  network: RuntimeNetwork,
  id: string,
): string {
  switch (network.mode) {
    case "none":
      return "none";
    case "managed":
      return managedNetworkName(id);
    case "shared":
      return network.name;
  }
}
