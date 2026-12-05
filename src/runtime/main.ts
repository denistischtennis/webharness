import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { dirname } from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  runtimeWorkspace,
  workspaceId,
  workspaceSessionId,
} from "../shared/portal.ts";
import {
  runtimeDiagnostic,
  workspaceRegistrationInput,
} from "../shared/runtime.ts";
import { workspaceUploadBodyLimit } from "../shared/session.ts";
import { terminalId } from "../shared/terminal.ts";
import { toolSyncBodyLimit } from "../shared/tool-package.ts";
import {
  workspaceImageActivationInput,
  workspaceImageBuildInput,
  workspaceImageBuildResult,
} from "../shared/workspace-image.ts";
import { type ChatRoute, handleChat } from "./chat.ts";
import { parseRuntimeConfig, type RuntimeConfig } from "./config.ts";
import { DockerCommandError, DockerUnavailableError } from "./docker.ts";
import {
  ConflictError,
  OwnershipError,
  WorkspaceManager,
} from "./lifecycle.ts";
import {
  buildWorkspaceImage,
  WorkspaceImageBuildError,
} from "./workspace-image.ts";

const config: RuntimeConfig = parseRuntimeConfig(process.env);
const imageBuilds = new Map<
  string,
  { status: "building" | "failed"; log: string }
>();
const manager = new WorkspaceManager(config);

const workspaceParams = z.object({ id: workspaceId });
const workspaceSessionParams = z.object({
  id: workspaceId,
  sessionId: workspaceSessionId,
});
const workspaceTerminalParams = z.object({
  id: workspaceId,
  terminalId,
});

function probeSocket(path: string): Promise<boolean> {
  return new Promise((resolveConnected) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolveConnected(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolveConnected(false);
    });
  });
}

/** Create only the missing state directory; refuse unrelated socket paths. */
async function prepareSocket(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const info = await lstat(path);
    if (!info.isSocket()) {
      throw new Error("WH_RUNTIME_SOCKET must name a Unix-domain socket.");
    }
    if (await probeSocket(path)) {
      throw new Error(
        "Another runtime is already listening on WH_RUNTIME_SOCKET.",
      );
    }
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const app = Fastify({
  bodyLimit: 12 * 1024 * 1024,
  forceCloseConnections: true,
});

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof z.ZodError) {
    return reply.code(400).send({ error: "Invalid workspace ID." });
  }
  if (error instanceof OwnershipError || error instanceof ConflictError) {
    return reply.code(409).send({ error: error.message });
  }
  if (error instanceof DockerUnavailableError) {
    return reply
      .code(503)
      .send({ error: "The Docker command is not available." });
  }
  if (error instanceof WorkspaceImageBuildError) {
    return reply.code(400).send({ error: error.message, log: error.log });
  }
  if (error instanceof DockerCommandError) {
    return reply
      .code(502)
      .send({ error: "The container engine command failed." });
  }
  return reply.code(500).send({ error: "Internal runtime error." });
});

app.get("/api/workspaces/:id", async (request) => {
  const { id } = workspaceParams.parse(request.params);
  return runtimeWorkspace.parse({ status: await manager.status(id) });
});
app.get("/api/workspaces/:id/diagnostic", async (request) => {
  const { id } = workspaceParams.parse(request.params);
  return runtimeDiagnostic.parse(await manager.diagnostic(id));
});
app.get("/api/workspaces/:id/runner-diagnostic", async (request, reply) => {
  const { id } = workspaceParams.parse(request.params);
  if ((await manager.status(id)) !== "running")
    return reply.code(409).send({ error: "Workspace is stopped." });
  return handleChat(
    config,
    manager,
    id,
    workspaceBridgeSession,
    "diagnostic",
    request,
    reply,
  );
});
app.get("/api/workspaces/:id/busy", async (request) => {
  const { id } = workspaceParams.parse(request.params);
  return {
    busy:
      (await manager.status(id)) === "running"
        ? await manager.runnerBusy(id)
        : false,
  };
});
app.post("/api/workspaces/register", async (request, reply) => {
  const input = workspaceRegistrationInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send({ error: "Invalid workspace registration." });
  config.harnesses.set(input.data.id, input.data.harness);
  config.accounts.set(input.data.id, input.data.accountId);
  if (input.data.imageId)
    config.workspaceImages.set(input.data.id, input.data.imageId);
  else config.workspaceImages.delete(input.data.id);
  if (input.data.ports.length)
    config.workspacePorts.set(input.data.id, input.data.ports);
  else config.workspacePorts.delete(input.data.id);
  config.workspaceVpn.set(input.data.id, {
    enabled: input.data.vpnEnabled,
    config: input.data.vpnConfig,
    auth: input.data.vpnAuth,
  });
  manager.setAutoStop(input.data.id, input.data.autoStop);
  return reply.code(204).send();
});
app.post("/api/workspaces/:id/image-build", async (request, reply) => {
  const { id } = workspaceParams.parse(request.params);
  const input = workspaceImageBuildInput
    .omit({ activate: true })
    .parse(request.body);
  if (imageBuilds.get(id)?.status === "building")
    return reply
      .code(409)
      .send({ error: "A workspace image build is already running." });
  imageBuilds.set(id, { status: "building", log: "" });
  try {
    const result = await buildWorkspaceImage(
      config.dockerBin,
      id,
      input,
      (log) => imageBuilds.set(id, { status: "building", log }),
    );
    imageBuilds.delete(id);
    return workspaceImageBuildResult.parse(result);
  } catch (error) {
    const log = error instanceof WorkspaceImageBuildError ? error.log : "";
    imageBuilds.set(id, { status: "failed", log });
    throw error;
  }
});
app.get("/api/workspaces/:id/image-build", async (request) => {
  const { id } = workspaceParams.parse(request.params);
  return imageBuilds.get(id) ?? { status: "idle", log: "" };
});
app.post("/api/workspaces/:id/image-activate", async (request) => {
  const { id } = workspaceParams.parse(request.params);
  const input = workspaceImageActivationInput.parse(request.body);
  return runtimeWorkspace.parse({
    status: await manager.activateImage(id, input.imageId),
  });
});
app.post("/api/workspaces/:id/stop", async (request, reply) => {
  const { id } = workspaceParams.parse(request.params);
  await manager.stop(id);
  return reply.code(204).send();
});
app.post("/api/workspaces/:id/delete", async (request, reply) => {
  const { id } = workspaceParams.parse(request.params);
  await manager.delete(id);
  return reply.code(204).send();
});

// Lifecycle is automatic: prompt starts an idle workspace; the idle policy stops it.

const chatRoutes: readonly [method: "GET" | "POST", route: ChatRoute][] = [
  ["GET", "session"],
  ["GET", "events"],
  ["GET", "activity"],
  ["POST", "prompt"],
  ["POST", "steer"],
  ["POST", "permission"],
  ["POST", "cancel"],
  ["POST", "stop"],
  ["POST", "subagent"],
  ["POST", "reconnect"],
  ["POST", "config"],
  ["POST", "delete"],
  ["POST", "create"],
  ["POST", "history"],
  ["POST", "search-files"],
];
const workspaceRoutes: readonly [method: "GET" | "POST", route: ChatRoute][] = [
  ["GET", "file-events"],
  ["GET", "settings"],
  ["GET", "extensions"],
  ["POST", "extensions-test"],
  ["POST", "extensions-update"],
  ["POST", "custom-skill-install"],
  ["POST", "custom-skill-remove"],
  ["POST", "global-mcps-sync"],
  ["POST", "global-tools-sync"],
  ["GET", "extensions-upgrade-preview"],
  ["GET", "activity"],
  ["GET", "tasks"],
  ["POST", "tasks-run"],
  ["POST", "extensions-upgrade"],
  ["POST", "extensions-rollback"],
  ["POST", "setting"],
  ["POST", "tree"],
  ["POST", "mkdir"],
  ["POST", "upload"],
  ["POST", "file"],
  ["POST", "download"],
  ["POST", "git-status"],
  ["POST", "git-diff"],
];
const terminalRoutes: readonly [method: "GET" | "POST", route: ChatRoute][] = [
  ["POST", "terminal-open"],
  ["GET", "terminal-events"],
  ["POST", "terminal-input"],
  ["POST", "terminal-resize"],
  ["POST", "terminal-close"],
];
const workspaceBridgeSession = "00000000-0000-4000-8000-000000000000";

for (const [method, route] of chatRoutes) {
  const handler = (request: FastifyRequest, reply: FastifyReply) => {
    const params = workspaceSessionParams.parse(request.params);
    return handleChat(
      config,
      manager,
      params.id,
      params.sessionId,
      route,
      request,
      reply,
    );
  };
  const path = `/api/workspaces/:id/sessions/:sessionId/${route}`;
  if (method === "GET") app.get(path, handler);
  else app.post(path, handler);
}
for (const [method, route] of workspaceRoutes) {
  const handler = (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = workspaceParams.parse(request.params);
    return handleChat(
      config,
      manager,
      id,
      workspaceBridgeSession,
      route,
      request,
      reply,
    );
  };
  const path = `/api/workspaces/:id/${route}`;
  if (method === "GET") app.get(path, handler);
  else if (route === "global-tools-sync")
    app.post(path, { bodyLimit: toolSyncBodyLimit() }, handler);
  else if (route === "upload")
    app.post(path, { bodyLimit: workspaceUploadBodyLimit }, handler);
  else app.post(path, handler);
}
for (const [method, route] of terminalRoutes) {
  const handler = (request: FastifyRequest, reply: FastifyReply) => {
    const params =
      route === "terminal-open"
        ? workspaceParams.parse(request.params)
        : workspaceTerminalParams.parse(request.params);
    return handleChat(
      config,
      manager,
      params.id,
      workspaceBridgeSession,
      route,
      request,
      reply,
      "terminalId" in params ? terminalId.parse(params.terminalId) : undefined,
    );
  };
  const path =
    route === "terminal-open"
      ? "/api/workspaces/:id/terminals"
      : `/api/workspaces/:id/terminals/:terminalId/${route.slice("terminal-".length)}`;
  if (method === "GET") app.get(path, handler);
  else app.post(path, handler);
}

await manager.verify();
await prepareSocket(config.socketPath);
await app.listen({ path: config.socketPath });
await chmod(config.socketPath, 0o600);
console.log("Workspace runtime listening on its private socket.");

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    manager.close();
    void app
      .close()
      .finally(() => void unlink(config.socketPath).catch(() => undefined));
  });
}
