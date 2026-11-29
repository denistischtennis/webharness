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
  idleStopMs: number;
  modelGatewayUrl?: string;
  modelGatewaySecret?: string;
  harnesses: Map<string, HarnessId>;
  accounts: Map<string, string>;
  toolArchivesRoot: string;
}

export function parseRuntimeConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  const socketPath = env.WH_RUNTIME_SOCKET ?? "";
  if (!isAbsolute(socketPath)) {
    throw new Error("WH_RUNTIME_SOCKET must be an absolute path.");
  }
  const imageParse = workspaceImageId.safeParse(env.WH_WORKSPACE_IMAGE ?? "");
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
  return {
    socketPath,
    imageId: imageParse.data,
    dockerBin: env.WH_DOCKER_BIN || "docker",
    network,
    shmMb,
    idleStopMs: idleMinutes * 60_000,
    modelGatewayUrl,
    modelGatewaySecret,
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
