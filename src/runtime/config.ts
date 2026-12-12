import { createHmac } from "node:crypto";

/** Deterministic per-workspace model-gateway credential. */
export function workspaceGatewayKey(secret: string, id: string): string {
  return `wh_${id}_${createHmac("sha256", secret).update(id).digest("base64url")}`;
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
