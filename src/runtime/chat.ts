import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { gitDiffInput } from "../shared/git.ts";
import { workspaceSessionId } from "../shared/portal.ts";
import {
  cancelInput,
  customSkillInstallInput,
  customSkillRemoveInput,
  globalMcpSyncInput,
  globalToolSyncInput,
  managedExtensionsInput,
  permissionInput,
  promptInput,
  sessionConfigInput,
  steerInput,
  subagentActionInput,
  taskRunInput,
  workspaceDownloadInput,
  workspaceFileInput,
  workspaceFileSearchInput,
  workspaceMkdirInput,
  workspaceUploadInput,
} from "../shared/session.ts";
import {
  deleteSessionInput,
  nativeHistoryInput,
  sessionCreateInput,
} from "../shared/session-lifecycle.ts";
import { harnessSettingInput } from "../shared/settings.ts";
import {
  terminalCloseInput,
  terminalInput,
  terminalOpenInput,
  terminalResizeInput,
} from "../shared/terminal.ts";
import type { WorkspaceRuntime } from "./backend.ts";
import { type BridgeRoute, routes } from "./bridge.ts";
import { containerPaths } from "./config.ts";

export type ChatRoute = BridgeRoute;

const postSchemas = {
  prompt: promptInput,
  steer: steerInput,
  permission: permissionInput,
  cancel: cancelInput,
  stop: z.object({}).strict(),
  subagent: subagentActionInput,
  reconnect: z.object({}).strict(),
  setting: harnessSettingInput,
  "extensions-test": z.object({}).strict(),
  "extensions-update": managedExtensionsInput,
  "custom-skill-install": customSkillInstallInput,
  "custom-skill-remove": customSkillRemoveInput,
  "global-mcps-sync": globalMcpSyncInput,
  "global-tools-sync": globalToolSyncInput,
  "tasks-run": taskRunInput,
  "extensions-upgrade": z.object({}).strict(),
  "extensions-rollback": z.object({}).strict(),
  config: sessionConfigInput,
  delete: deleteSessionInput,
  create: sessionCreateInput,
  history: nativeHistoryInput,
  tree: workspaceFileInput,
  mkdir: workspaceMkdirInput,
  upload: workspaceUploadInput,
  file: workspaceFileInput,
  "search-files": workspaceFileSearchInput,
  download: workspaceDownloadInput,
  "git-status": z.object({}).strict(),
  "git-diff": gitDiffInput,
  "terminal-open": terminalOpenInput,
  "terminal-input": terminalInput,
  "terminal-resize": terminalResizeInput,
  "terminal-close": terminalCloseInput,
};
const longActions: Partial<Record<ChatRoute, true>> = {
  "custom-skill-install": true,
  "custom-skill-remove": true,
  "extensions-test": true,
  "extensions-update": true,
  "extensions-upgrade": true,
  "extensions-rollback": true,
  "global-mcps-sync": true,
  "global-tools-sync": true,
  "tasks-run": true,
};
const bridgeHead = z.object({
  status: z.number().int().min(200).max(599),
  streamed: z.boolean(),
  contentType: z.string().optional(),
  contentLength: z.string().optional(),
  contentDisposition: z.string().optional(),
});

export async function handleChat(
  manager: WorkspaceRuntime,
  rawId: string,
  rawSessionId: string,
  route: ChatRoute,
  request: FastifyRequest,
  reply: FastifyReply,
  terminalId?: string,
) {
  const sessionId = workspaceSessionId.parse(rawSessionId);
  const method = routes[route];
  let input = "{}";
  if (route in postSchemas) {
    const parsed = postSchemas[route as keyof typeof postSchemas].safeParse(
      request.body,
    );
    if (!parsed.success)
      return reply.code(400).send({ error: "Invalid chat action." });
    input = JSON.stringify(parsed.data);
  }
  const passive =
    route === "events" ||
    route === "file-events" ||
    route === "activity" ||
    route === "file";
  if (!passive) manager.touch(rawId);
  if (passive && (await manager.status(rawId)) !== "running")
    return reply.code(409).send({ error: "Workspace stopped while idle." });
  if (route === "stop" && (await manager.status(rawId)) !== "running")
    return reply.code(204).send();
  if (
    route === "session" ||
    route === "prompt" ||
    route === "steer" ||
    route === "stop" ||
    route === "delete" ||
    route === "history" ||
    route === "subagent"
  ) {
    await manager.start(rawId);
    await manager.waitUntilReady(rawId, sessionId);
  } else if (route === "events") {
    await manager.waitUntilReady(rawId, sessionId);
  } else if (
    route === "file-events" ||
    route === "activity" ||
    route === "file"
  ) {
    await manager.waitUntilRunnerReady(rawId);
  } else if (
    route === "settings" ||
    route === "setting" ||
    route === "extensions" ||
    route === "extensions-test" ||
    route === "extensions-update" ||
    route === "custom-skill-install" ||
    route === "custom-skill-remove" ||
    route === "global-mcps-sync" ||
    route === "global-tools-sync" ||
    route === "diagnostic" ||
    route === "tasks" ||
    route === "tasks-run" ||
    route === "extensions-upgrade" ||
    route === "extensions-upgrade-preview" ||
    route === "extensions-rollback" ||
    route === "tree" ||
    route === "mkdir" ||
    route === "upload" ||
    route === "create" ||
    route === "search-files" ||
    route === "download" ||
    route === "git-status" ||
    route === "git-diff" ||
    route.startsWith("terminal-")
  ) {
    await manager.start(rawId);
    await manager.waitUntilRunnerReady(rawId);
  }
  const handle = await manager.requireRunning(rawId);
  const downstream = reply.raw;
  if (downstream.destroyed) return;

  const disconnect = manager.connect(rawId, passive ? "passive" : "active");
  let child: ChildProcess;
  try {
    child = manager.execStream(handle, [
      "node",
      "--experimental-strip-types",
      containerPaths.bridge,
      method,
      route,
      rawId,
      sessionId,
      ...(terminalId ? [terminalId] : []),
    ]);
  } catch (failure) {
    disconnect();
    console.error(
      `[runtime:${route}] exec failed: ${
        failure instanceof Error ? failure.message : String(failure)
      }`,
    );
    return reply
      .code(502)
      .send({ error: "Could not open a workspace runner connection." });
  }
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || !stderr) {
    child.kill();
    disconnect();
    return reply
      .code(502)
      .send({ error: "Could not open a workspace runner connection." });
  }
  stderr.resume();
  const abort = new AbortController();
  const stop = () => {
    abort.abort();
    stdin.end();
    stdout.destroy();
    if (child.exitCode !== null || child.signalCode !== null) return;
    const deadline = setTimeout(() => child.kill(), 1000);
    deadline.unref();
    child.once("close", () => clearTimeout(deadline));
  };
  downstream.once("close", stop);
  child.once("error", () => stdout.destroy());
  stdin.once("error", () => stdout.destroy());
  const timeoutMs = longActions[route] ? 300_000 : 15_000;
  const deadline = setTimeout(() => stdout.destroy(), timeoutMs);

  let header = "";
  try {
    stdin.write(`${input}\n`);
    for await (const chunk of stdout as AsyncIterable<Buffer>) {
      let payload = chunk;
      if (!downstream.headersSent) {
        const newline = chunk.indexOf(10);
        if (header.length + (newline === -1 ? chunk.length : newline) > 8_192)
          break;
        if (newline === -1) {
          header += chunk.toString("utf8");
          continue;
        }
        header += chunk.toString("utf8", 0, newline);
        const head = bridgeHead.parse(JSON.parse(header));
        const { status, streamed } = head;
        if (
          status === 200 &&
          (route === "events" ||
            route === "file-events" ||
            route === "terminal-events") &&
          !streamed
        )
          break;
        reply.hijack();
        downstream.writeHead(status, {
          "Content-Type":
            head.contentType ??
            (streamed &&
            (route === "events" ||
              route === "file-events" ||
              route === "terminal-events")
              ? "text/event-stream"
              : "application/json"),
          "Cache-Control": "no-store",
          "Content-Security-Policy": "sandbox",
          ...(head.contentLength
            ? { "Content-Length": head.contentLength }
            : {}),
          ...(head.contentDisposition
            ? { "Content-Disposition": head.contentDisposition }
            : {}),
          "X-Content-Type-Options": "nosniff",
        });
        downstream.flushHeaders();
        // Once the runner has produced headers, the body streams until the
        // client disconnects or the child exits; a fixed deadline here would
        // truncate large downloads. The timer only bounds time-to-first-header.
        clearTimeout(deadline);
        payload = chunk.subarray(newline + 1);
      }
      if (payload.length && !downstream.write(payload)) {
        await once(downstream, "drain", { signal: abort.signal });
      }
    }
    if (downstream.headersSent) downstream.end();
  } catch (failure) {
    const name = failure instanceof Error ? failure.name : typeof failure;
    const code = (failure as NodeJS.ErrnoException | null)?.code;
    const benign =
      code === "ERR_STREAM_DESTROYED" ||
      code === "ERR_STREAM_WRITE_AFTER_END" ||
      (name === "AbortError" && downstream.headersSent);
    if (!benign) console.error(`[runtime:${route}] ${name}`);
    if (downstream.headersSent) downstream.destroy();
  } finally {
    clearTimeout(deadline);
    downstream.removeListener("close", stop);
    disconnect();
    if (!passive) manager.touch(rawId);
    stop();
  }
  if (!downstream.headersSent && !downstream.destroyed) {
    return reply
      .code(502)
      .send({ error: "The workspace runner failed to respond." });
  }
}
