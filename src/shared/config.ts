import { isIP } from "node:net";
import { resolve } from "node:path";

export const stateDir = resolve(
  process.env.WH_STATE_DIR || ".workspace-harness",
);
export const socketPath = resolve(stateDir, "runner.sock");

export function apiPort() {
  const port = Number(process.env.WH_API_PORT || 4310);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("WH_API_PORT must be a valid TCP port.");
  return port;
}

export function apiHost() {
  const host = process.env.WH_API_HOST || "127.0.0.1";
  if (!isIP(host))
    throw new Error("WH_API_HOST must be a valid IPv4 or IPv6 address.");
  return host;
}
