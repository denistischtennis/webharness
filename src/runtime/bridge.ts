import { type IncomingMessage, request } from "node:http";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { workspaceId, workspaceSessionId } from "../shared/portal.ts";
import { terminalId } from "../shared/terminal.ts";
import { containerPaths } from "./config.ts";

export const routes = {
  session: "GET",
  activity: "GET",
  settings: "GET",
  events: "GET",
  "file-events": "GET",
  extensions: "GET",
  "extensions-upgrade-preview": "GET",
  "extensions-test": "POST",
  diagnostic: "GET",
  tasks: "GET",
  "tasks-run": "POST",
  prompt: "POST",
  steer: "POST",
  permission: "POST",
  cancel: "POST",
  stop: "POST",
  subagent: "POST",
  reconnect: "POST",
  config: "POST",
  setting: "POST",
  delete: "POST",
  create: "POST",
  "extensions-update": "POST",
  "custom-skill-install": "POST",
  "custom-skill-remove": "POST",
  "global-mcps-sync": "POST",
  "global-tools-sync": "POST",
  "extensions-upgrade": "POST",
  "extensions-rollback": "POST",
  history: "POST",
  tree: "POST",
  file: "POST",
  "search-files": "POST",
  mkdir: "POST",
  upload: "POST",
  download: "POST",
  "git-status": "POST",
  "git-diff": "POST",
  "terminal-open": "POST",
  "terminal-events": "GET",
  "terminal-input": "POST",
  "terminal-resize": "POST",
  "terminal-close": "POST",
} as const;

export type BridgeRoute = keyof typeof routes;

export async function runBridge(socketPath: string) {
  const [method, route, id, rawSessionId, rawTerminalId, extra] =
    process.argv.slice(2);
  const terminalRoute = route?.startsWith("terminal-") ?? false;
  if (
    route === undefined ||
    !Object.hasOwn(routes, route) ||
    method !== routes[route as BridgeRoute] ||
    extra !== undefined ||
    id !== process.env.WH_WORKSPACE_ID ||
    !workspaceId.safeParse(id).success ||
    !workspaceSessionId.safeParse(rawSessionId).success ||
    (terminalRoute
      ? route === "terminal-open"
        ? rawTerminalId !== undefined
        : !terminalId.safeParse(rawTerminalId).success
      : rawTerminalId !== undefined)
  ) {
    process.exitCode = 1;
    return;
  }
  const sessionId = rawSessionId;

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const abort = new AbortController();
  let receivedInput = false;
  input.once("line", (line) => {
    receivedInput = true;
    resolve(line);
  });
  input.once("close", () => {
    if (!receivedInput) reject(new Error("Runtime input closed."));
    if (
      route === "events" ||
      route === "file-events" ||
      route === "terminal-events"
    )
      abort.abort();
  });
  process.stdin.once("error", reject);

  try {
    const line = await promise;
    const body = method === "POST" ? line : undefined;
    const result = Promise.withResolvers<IncomingMessage>();
    const upstream = request(
      {
        socketPath,
        path: terminalRoute
          ? route === "terminal-open"
            ? "/api/terminals"
            : `/api/terminals/${rawTerminalId}/${route.slice("terminal-".length)}`
          : [
                "file-events",
                "settings",
                "setting",
                "extensions",
                "extensions-test",
                "extensions-update",
                "custom-skill-install",
                "custom-skill-remove",
                "global-mcps-sync",
                "global-tools-sync",
                "diagnostic",
                "activity",
                "tasks",
                "tasks-run",
                "extensions-upgrade",
                "extensions-upgrade-preview",
                "extensions-rollback",
                "tree",
                "mkdir",
                "upload",
                "file",
                "download",
                "git-status",
                "git-diff",
              ].includes(route)
            ? `/api/${route}`
            : `/api/sessions/${sessionId}/${route}`,
        method,
        agent: false,
        signal: abort.signal,
        headers:
          body === undefined
            ? undefined
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body),
              },
      },
      result.resolve,
    );
    upstream.once("error", result.reject);
    upstream.end(body);
    const response = await result.promise;
    const streamed =
      (route === "events" ||
        route === "file-events" ||
        route === "terminal-events") &&
      response.statusCode === 200 &&
      response.headers["content-type"]?.split(";", 1)[0] ===
        "text/event-stream";
    process.stdout.on("error", () => undefined);
    process.stdout.write(
      `${JSON.stringify({
        status: response.statusCode,
        streamed,
        contentType: response.headers["content-type"],
        contentLength: response.headers["content-length"],
        contentDisposition: response.headers["content-disposition"],
      })}\n`,
    );
    await pipeline(response, process.stdout, {
      signal: abort.signal,
      end: false,
    });
  } catch {
    if (!abort.signal.aborted) process.exitCode = 1;
  } finally {
    input.close();
    process.stdin.destroy();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await runBridge(containerPaths.runnerSocket);
}
