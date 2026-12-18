import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Fastify, {
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { z } from "zod";
import { socketPath, stateDir } from "../shared/config.ts";
import { harnessId } from "../shared/harness.ts";
import { prepareDefaultBundle } from "./defaults.ts";
import { logAdapterFailure } from "./diagnostics.ts";
import { registerExtensionRoutes } from "./extension-routes.ts";
import { registerFileRoutes } from "./file-routes.ts";
import { registerGitRoutes } from "./git-routes.ts";
import { runnerHarnessRegistry } from "./harness-registry.ts";
import type { HarnessSession } from "./harness-session.ts";
import { mcpConfig, type RunnerContext } from "./route-context.ts";
import { registerSessionRoutes } from "./session-routes.ts";
import { registerSystemRoutes } from "./system-routes.ts";
import { registerTerminalRoutes } from "./terminal-routes.ts";
import { TerminalManager } from "./terminals.ts";

const cwd = await realpath(process.env.WH_WORKSPACE || process.cwd());
if (!(await stat(cwd)).isDirectory())
  throw new Error("WH_WORKSPACE must name a directory.");
await mkdir(stateDir, { recursive: true, mode: 0o700 });
await mkdir(join(stateDir, "bin"), { recursive: true, mode: 0o700 });
process.env.PATH = `${join(stateDir, "bin")}:${process.env.PATH ?? ""}`;
const stateStat = await lstat(stateDir);
const euid = process.getuid?.();
// Root workspace containers inherit volumes the image created for `node`, so
// accept a self-owned *or* root-owned directory; group/world bits stay off.
if (
  !stateStat.isDirectory() ||
  (euid !== 0 && stateStat.uid !== euid) ||
  (stateStat.mode & 0o077) !== 0
) {
  throw new Error(
    "WH_STATE_DIR must be an operator-owned directory with mode 0700.",
  );
}
const defaults = process.env.WH_DEFAULT_BUNDLE
  ? await prepareDefaultBundle(process.env.WH_DEFAULT_BUNDLE, homedir())
  : undefined;
const harness = harnessId.catch("omp").parse(process.env.WH_HARNESS);
const gatewayUrl = process.env.WH_MODEL_GATEWAY_URL
  ? z.url().parse(process.env.WH_MODEL_GATEWAY_URL)
  : undefined;
if (gatewayUrl && !process.env.WH_MODEL_GATEWAY_KEY)
  throw new Error(
    "WH_MODEL_GATEWAY_KEY is required with WH_MODEL_GATEWAY_URL.",
  );
const mcpServers =
  process.env.WH_MCP_FILE || defaults
    ? mcpConfig.parse(
        JSON.parse(
          await readFile(
            process.env.WH_MCP_FILE ?? defaults?.mcpFile ?? "",
            "utf8",
          ),
        ),
      )
    : [];
const preparedHarness = await runnerHarnessRegistry[harness]({
  cwd,
  stateDir,
  environment: process.env,
  mcpServers,
  gatewayUrl,
  gatewayKey: process.env.WH_MODEL_GATEWAY_KEY,
});
const workspaceKey = createHash("sha256").update(cwd).digest("hex");
const sessions = new Map<string, HarnessSession>();
const sessionPromises = new Map<string, Promise<HarnessSession>>();
const terminals = new TerminalManager(cwd);

const folderFileFor = (id: string) =>
  join(stateDir, `${workspaceKey}.${id}.folder`);

async function sessionFor(id: string): Promise<HarnessSession> {
  const existing = sessions.get(id);
  if (existing) return existing;
  const inflight = sessionPromises.get(id);
  if (inflight) return inflight;
  const created = (async () => {
    const stateFile = join(stateDir, `${workspaceKey}.${id}.session`);
    const folder = await readFile(folderFileFor(id), "utf8").catch(() => "");
    const session = preparedHarness.createSession(
      stateFile,
      folder ? join(cwd, folder) : cwd,
    );
    void session.start();
    return session;
  })();
  sessionPromises.set(id, created);
  void created.then(
    (session) => {
      sessions.set(id, session);
      sessionPromises.delete(id);
    },
    () => sessionPromises.delete(id),
  );
  return created;
}

const _sessionParams = z.object({ sessionId: z.uuid() });
const app = Fastify({
  bodyLimit: 12 * 1024 * 1024,
  forceCloseConnections: true,
});

// Never leak raw failure text (host paths, config snippets from JSON.parse,
// Zod issue dumps) to the bridge/browser: 5xx get a generic message and are
// logged by failure class/code only; validation failures are a plain 400.
app.setErrorHandler(
  (error: FastifyError, _request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof z.ZodError)
      return reply.code(400).send({ error: "Invalid request." });
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      logAdapterFailure("http", error);
      return reply
        .code(500)
        .send({ error: "The runner could not complete the request." });
    }
    return reply.code(statusCode).send({ error: error.message });
  },
);

const ctx: RunnerContext = {
  app,
  cwd,
  stateDir,
  workspaceKey,
  sessions,
  sessionFor,
  folderFileFor,
  terminals,
  defaults,
  harness,
  preparedHarness,
  mcpServers,
};
registerTerminalRoutes(ctx);
registerSessionRoutes(ctx);
registerExtensionRoutes(ctx);
registerFileRoutes(ctx);
registerGitRoutes(ctx);
registerSystemRoutes(ctx);
// A container recreated on an existing volume inherits the previous runner's
// socket file; binding over a dead socket fails with EADDRINUSE. The runtime
// guarantees a single container per workspace, so drop any stale file first.
await rm(socketPath, { force: true }).catch(() => {});
await app.listen({ path: socketPath });
await chmod(socketPath, 0o600);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    for (const session of sessions.values()) session.close();
    terminals.closeAll();
    void app.close().catch(() => undefined);
  });
}
console.log("Workspace runner listening on its private socket.");
