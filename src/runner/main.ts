import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { watch } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import Fastify from "fastify";
import { z } from "zod";
import { socketPath, stateDir } from "../shared/config.ts";
import {
  documentPreviewMaxBytes,
  fileLanguage,
  filePresentation,
  textPreviewMaxBytes,
} from "../shared/files.ts";
import { gitDiffInput } from "../shared/git.ts";
import { harnessId } from "../shared/harness.ts";
import {
  cancelInput,
  customSkillInstallInput,
  customSkillRemoveInput,
  fileContentResponse,
  fileTreeResponse,
  globalMcpSyncInput,
  globalToolSyncInput,
  managedExtensions,
  managedExtensionsInput,
  permissionInput,
  promptInput,
  runnerActivity,
  runnerDiagnostic,
  sessionConfigInput,
  steerInput,
  subagentActionInput,
  type TaskRunResult,
  taskDashboard,
  taskRunInput,
  taskRunResult,
  workspaceDownloadInput,
  workspaceFileInput,
  workspaceFileSearchInput,
  workspaceFileSearchResponse,
  workspaceMkdirInput,
  workspaceMkdirResponse,
  workspaceUploadBodyLimit,
  workspaceUploadInput,
  workspaceUploadResponse,
} from "../shared/session.ts";
import {
  deleteSessionInput,
  nativeHistoryInput,
  sessionCreateInput,
} from "../shared/session-lifecycle.ts";
import {
  harnessSettingInput,
  harnessSettingsResponse,
} from "../shared/settings.ts";
import {
  terminalCloseInput,
  terminalId,
  terminalInput,
  terminalOpenInput,
  terminalOpenResponse,
  terminalResizeInput,
} from "../shared/terminal.ts";
import { toolSyncBodyLimit } from "../shared/tool-package.ts";
import {
  configureDefaultBundle,
  configureGlobalMcps,
  defaultBundleUpgrade,
  installCustomSkill,
  prepareDefaultBundle,
  removeCustomSkill,
  rollbackDefaultBundle,
  testDefaultBundle,
  upgradeDefaultBundle,
} from "./defaults.ts";
import { readGitDiff, readGitStatus } from "./git.ts";
import { runnerHarnessRegistry } from "./harness-registry.ts";
import type { HarnessSession } from "./harness-session.ts";
import { TerminalManager } from "./terminals.ts";
import { configureGlobalTools } from "./tools.ts";

const pair = z.object({ name: z.string().min(1), value: z.string() });
const remote = z.object({
  type: z.enum(["http", "sse"]),
  name: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  headers: z.array(pair).default([]),
});
const mcpConfig = z.array(
  z.union([
    remote,
    z.object({
      name: z.string().min(1),
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      env: z.array(pair).default([]),
    }),
  ]),
);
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

const sessionParams = z.object({ sessionId: z.uuid() });
const app = Fastify({
  bodyLimit: 12 * 1024 * 1024,
  forceCloseConnections: true,
});
const sendError = (error: string) => ({ error });
const terminalParams = z.object({ terminalId });
app.post("/api/terminals", async (request, reply) => {
  if (!terminalOpenInput.safeParse(request.body).success)
    return reply.code(400).send(sendError("Invalid terminal request."));
  const terminal = terminals.open();
  if (!terminal)
    return reply.code(409).send(sendError("Terminal limit reached."));
  return reply.code(201).send(terminalOpenResponse.parse(terminal));
});
app.get("/api/terminals/:terminalId/events", async (request, reply) => {
  const parsed = terminalParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid terminal ID."));
  const stream = reply.raw;
  reply.hijack();
  stream.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const unsubscribe = terminals.subscribe(parsed.data.terminalId, (event) => {
    stream.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  if (!unsubscribe) {
    stream.end(
      `data: ${JSON.stringify({ type: "exit", exitCode: 127, signal: null })}\n\n`,
    );
    return;
  }
  stream.once("close", unsubscribe);
});
app.post("/api/terminals/:terminalId/input", async (request, reply) => {
  const params = terminalParams.safeParse(request.params);
  const input = terminalInput.safeParse(request.body);
  if (!params.success || !input.success)
    return reply.code(400).send(sendError("Invalid terminal input."));
  if (!terminals.write(params.data.terminalId, input.data.data))
    return reply.code(404).send(sendError("Terminal not found."));
  return reply.code(204).send();
});
app.post("/api/terminals/:terminalId/resize", async (request, reply) => {
  const params = terminalParams.safeParse(request.params);
  const input = terminalResizeInput.safeParse(request.body);
  if (!params.success || !input.success)
    return reply.code(400).send(sendError("Invalid terminal size."));
  if (
    !terminals.resize(params.data.terminalId, input.data.cols, input.data.rows)
  )
    return reply.code(404).send(sendError("Terminal not found."));
  return reply.code(204).send();
});
app.post("/api/terminals/:terminalId/close", async (request, reply) => {
  const params = terminalParams.safeParse(request.params);
  if (!params.success || !terminalCloseInput.safeParse(request.body).success)
    return reply.code(400).send(sendError("Invalid terminal request."));
  if (!terminals.close(params.data.terminalId))
    return reply.code(404).send(sendError("Terminal not found."));
  return reply.code(204).send();
});

app.post("/api/sessions/:sessionId/create", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const input = sessionCreateInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid session create request."));
  const target = resolve(cwd, input.data.folder || ".");
  const canonical = await realpath(target).catch(() => null);
  if (
    !canonical ||
    (canonical !== cwd && !canonical.startsWith(`${cwd}${sep}`))
  )
    return reply.code(403).send(sendError("Path is outside the workspace."));
  if (!(await stat(canonical)).isDirectory())
    return reply
      .code(409)
      .send(sendError("Session folder is not a directory."));
  const folderPath = folderFileFor(sessionId);
  const existing = await readFile(folderPath, "utf8").catch(() => undefined);
  if (existing !== undefined && existing !== input.data.folder)
    return reply
      .code(409)
      .send(sendError("Session folder already registered."));
  if (existing === undefined) {
    const pending = join(stateDir, `${workspaceKey}.${sessionId}.folder.tmp`);
    await writeFile(pending, input.data.folder, { mode: 0o600 });
    await rename(pending, folderPath);
  }
  return reply.code(201).send({ folder: input.data.folder });
});
app.get("/api/sessions/:sessionId/session", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  return reply.header("Cache-Control", "no-store").send(session.snapshot());
});
app.get("/api/activity", async (_request, reply) =>
  reply.header("Cache-Control", "no-store").send(
    runnerActivity.parse({
      sessions: [...sessions.entries()].map(([sessionId, session]) => {
        const snapshot = session.snapshot();
        return {
          sessionId,
          status: snapshot.status,
          tasks: snapshot.tasks,
          subagents: snapshot.subagents,
        };
      }),
    }),
  ),
);
app.post("/api/sessions/:sessionId/history", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const input = nativeHistoryInput.safeParse(request.body ?? {});
  if (!input.success)
    return reply.code(400).send(sendError("Invalid history request."));
  const page = await (await sessionFor(sessionId)).history(input.data);
  if (!page) return reply.code(404).send(sendError("No stored history yet."));
  return reply.header("Cache-Control", "no-store").send(page);
});
app.get("/api/sessions/:sessionId/events", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  reply.hijack();
  const stream = reply.raw;
  stream.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });
  const write = (frame: string) => {
    if (stream.writableNeedDrain) stream.destroy();
    else stream.write(frame);
  };
  const unsubscribe = session.subscribe(write);
  const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000);
  stream.once("close", () => {
    unsubscribe();
    clearInterval(heartbeat);
  });
});
app.get("/api/busy", async () => ({
  busy: [...sessions.values()].some((session) => {
    const snapshot = session.snapshot();
    return Boolean(snapshot.turnId || snapshot.permission);
  }),
}));
const taskCommands = {
  test: { label: "Tests", argv: ["pnpm", "test"] },
  typecheck: { label: "Type check", argv: ["pnpm", "typecheck"] },
  lint: { label: "Lint", argv: ["pnpm", "lint"] },
  build: { label: "Build", argv: ["pnpm", "build"] },
} as const;
const taskRuns = new Map<string, TaskRunResult>();
const taskTimeoutMs = 270_000;
let taskRunning = false;

app.get("/api/diagnostic", async () => {
  const mcp = defaults ? await testDefaultBundle(defaults, 2_000) : null;
  return runnerDiagnostic.parse({
    status: "ok",
    nodeVersion: process.version,
    harness,
    harnessVersion: preparedHarness.version,
    bundleVersion: defaults?.version ?? null,
    mcp: mcp ? (mcp.ok ? "ok" : "degraded") : null,
  });
});
app.get("/api/tasks", async () => {
  const available = await access(join(cwd, "package.json")).then(
    () => true,
    () => false,
  );
  return taskDashboard.parse({
    commands: Object.entries(taskCommands).map(([id, command]) => ({
      id,
      label: command.label,
      available,
    })),
    latest: [...taskRuns.values()].sort(
      (left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt),
    ),
  });
});
app.post("/api/tasks-run", async (request, reply) => {
  const input = taskRunInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Unknown task command."));
  if (taskRunning)
    return reply
      .code(409)
      .send(sendError("A task is already running in this workspace."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before running tasks."));
  const command = taskCommands[input.data.command];
  const started = Date.now();
  const previous = taskRuns.get(input.data.command) ?? null;
  taskRunning = true;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("corepack", command.argv, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
  } catch (error) {
    taskRunning = false;
    throw error;
  }
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let output = "";
  const append = (text: string) => {
    if (output.length < 96_000) output += text.slice(0, 96_000 - output.length);
  };
  child.stdout?.on("data", (chunk: Buffer) =>
    append(stdoutDecoder.write(chunk)),
  );
  child.stderr?.on("data", (chunk: Buffer) =>
    append(stderrDecoder.write(chunk)),
  );
  const closed = Promise.withResolvers<number | null>();
  child.once("close", closed.resolve);
  child.once("error", () => closed.resolve(null));
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    // The bridge gives this route 300 s to produce headers; answer before
    // that instead of leaving a hung command and a stuck guard behind.
    closed.resolve(null);
  }, taskTimeoutMs);
  deadline.unref();
  let exitCode: number | null;
  try {
    exitCode = await closed.promise;
  } finally {
    clearTimeout(deadline);
    taskRunning = false;
  }
  if (!timedOut) {
    append(stdoutDecoder.end());
    append(stderrDecoder.end());
  }
  if (timedOut) output += "\nTask timed out after 4.5 minutes.\n";
  const number = (name: string) => {
    const match = new RegExp(`(?:^|\\s)${name}\\s+(\\d+)`, "im").exec(output);
    return match?.[1] ? Number(match[1]) : null;
  };
  const locations = [
    ...output.matchAll(/(?:^|\s)([\w./-]+\.[A-Za-z]+):(\d+)(?::\d+)?/gm),
  ]
    .slice(0, 100)
    .map((match) => ({ path: match[1] ?? "", line: Number(match[2]) }));
  const result = taskRunResult.parse({
    id: randomUUID(),
    command: input.data.command,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    status: exitCode === 0 ? "passed" : "failed",
    exitCode,
    passed: number("pass"),
    failed: number("fail"),
    skipped: number("skipped"),
    output,
    locations,
    previous: previous
      ? { status: previous.status, durationMs: previous.durationMs }
      : null,
  });
  taskRuns.set(input.data.command, result);
  return result;
});
app.get("/api/extensions", async (_request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  return managedExtensions.parse(defaults.extensions);
});
app.post("/api/extensions-update", async (request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  const input = managedExtensionsInput.safeParse(request.body);
  if (!input.success)
    return reply
      .code(400)
      .send(sendError("Invalid managed extensions request."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before changing extensions."));
  defaults.extensions = await configureDefaultBundle(
    defaults,
    input.data.enabled,
  );
  mcpServers.splice(
    0,
    mcpServers.length,
    ...mcpConfig.parse(JSON.parse(await readFile(defaults.mcpFile, "utf8"))),
  );
  return managedExtensions.parse(defaults.extensions);
});
app.post("/api/custom-skill-install", async (request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  const input = customSkillInstallInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid custom Skill ZIP."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before installing a Skill."));
  try {
    const extensions = await installCustomSkill(defaults, input.data.archive);
    await Promise.all(
      [...sessions.values()].map((session) => session.restart()),
    );
    return managedExtensions.parse(extensions);
  } catch (error) {
    return reply
      .code(400)
      .send(
        sendError(
          error instanceof Error ? error.message : "Skill installation failed.",
        ),
      );
  }
});
app.post("/api/custom-skill-remove", async (request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  const input = customSkillRemoveInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid custom Skill."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before removing a Skill."));
  const extensions = await removeCustomSkill(defaults, input.data.id);
  await Promise.all([...sessions.values()].map((session) => session.restart()));
  return managedExtensions.parse(extensions);
});
app.post("/api/global-mcps-sync", async (request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  const input = globalMcpSyncInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid global MCP configuration."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before changing global MCPs."));
  await configureGlobalMcps(defaults, input.data.archives);
  mcpServers.splice(
    0,
    mcpServers.length,
    ...mcpConfig.parse(JSON.parse(await readFile(defaults.mcpFile, "utf8"))),
  );
  return reply.code(204).send();
});
app.post(
  "/api/global-tools-sync",
  { bodyLimit: toolSyncBodyLimit() },
  async (request, reply) => {
    const input = globalToolSyncInput.safeParse(request.body);
    if (!input.success)
      return reply
        .code(400)
        .send(sendError("Invalid global Tool configuration."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(
          sendError("Wait for active sessions before changing global Tools."),
        );
    try {
      await configureGlobalTools(stateDir, input.data.tools);
      return reply.code(204).send();
    } catch (error) {
      return reply
        .code(400)
        .send(
          sendError(
            error instanceof Error
              ? error.message
              : "Global Tool configuration failed.",
          ),
        );
    }
  },
);
app.post("/api/extensions-test", async (_request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  return testDefaultBundle(defaults);
});
app.get("/api/extensions-upgrade-preview", async (_request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  return defaultBundleUpgrade(defaults);
});
app.post("/api/extensions-upgrade", async (_request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before upgrading."));
  return upgradeDefaultBundle(defaults);
});
app.post("/api/extensions-rollback", async (_request, reply) => {
  if (!defaults)
    return reply
      .code(404)
      .send(sendError("Managed extensions are unavailable."));
  if ([...sessions.values()].some(({ busy }) => busy))
    return reply
      .code(409)
      .send(sendError("Wait for active sessions before rollback."));
  return rollbackDefaultBundle(defaults);
});
app.get("/api/file-events", (_request, reply) => {
  reply.hijack();
  const stream = reply.raw;
  stream.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });
  const write = (frame: string) => {
    if (stream.writableNeedDrain) stream.destroy();
    else stream.write(frame);
  };
  write(": connected\n\n");
  const watcher = watch(cwd, { recursive: true }, (event, path) => {
    if (!path || path.split(/[\\/]/).includes(".git")) return;
    write(
      `data: ${JSON.stringify({ event, path: path.replaceAll("\\", "/") })}\n\n`,
    );
  });
  watcher.on("error", () => stream.destroy());
  const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000);
  stream.once("close", () => {
    watcher.close();
    clearInterval(heartbeat);
  });
});
app.post("/api/sessions/:sessionId/prompt", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const input = promptInput.safeParse(request.body);
  if (!input.success)
    return reply
      .code(400)
      .send(sendError("Enter a message of up to 32,768 characters."));
  const session = await sessionFor(parsed.data.sessionId);
  switch (await session.prompt(input.data)) {
    case "accepted":
      return reply.code(202).send();
    case "busy":
      return reply.code(409).send(sendError("A turn is already running."));
    case "conflict":
      return reply
        .code(409)
        .send(sendError("That request ID is already in use."));
    case "unsupported":
      return reply
        .code(400)
        .send(
          sendError("This harness does not support the submitted attachments."),
        );
    default:
      return reply
        .code(503)
        .send(sendError("The harness session is not ready."));
  }
});
app.post("/api/sessions/:sessionId/steer", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const input = steerInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid steering message."));
  switch (await (await sessionFor(sessionId)).steer(input.data)) {
    case "accepted":
      return reply.code(202).send();
    case "conflict":
      return reply
        .code(409)
        .send(sendError("That request ID is already in use."));
    default:
      return reply
        .code(409)
        .send(sendError("The active turn no longer accepts messages."));
  }
});
app.post("/api/sessions/:sessionId/cancel", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  const input = cancelInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid turn ID."));
  if (!(await session.cancel(input.data.id)))
    return reply.code(409).send(sendError("That turn is no longer active."));
  return reply.code(204).send();
});
app.post("/api/sessions/:sessionId/subagent", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const input = subagentActionInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid subagent action."));
  if (!(await (await sessionFor(sessionId)).subagentAction(input.data)))
    return reply
      .code(409)
      .send(sendError("That subagent action is unavailable."));
  return reply.code(202).send();
});
app.post("/api/sessions/:sessionId/permission", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  const input = permissionInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid permission response."));
  if (!session.reply(input.data))
    return reply
      .code(409)
      .send(
        sendError(
          "That approval is no longer available or the option is invalid.",
        ),
      );
  return reply.code(204).send();
});
app.post("/api/sessions/:sessionId/config", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  const input = sessionConfigInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid session setting."));
  if (!(await session.configure(input.data)))
    return reply
      .code(409)
      .send(sendError("That session setting is unavailable."));
  return reply.code(204).send();
});
app.post("/api/sessions/:sessionId/reconnect", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const session = await sessionFor(sessionId);
  const started = await session.start();
  if (!started && !session.ready && !session.starting)
    return reply
      .code(503)
      .send(sendError("The session could not be reconnected."));
  return reply.code(202).send();
});
app.post("/api/sessions/:sessionId/stop", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  if (!z.object({}).strict().safeParse(request.body).success)
    return reply.code(400).send(sendError("Invalid session stop request."));
  const session = await sessionFor(sessionId);
  if (!(await session.stop()))
    return reply
      .code(409)
      .send(sendError("The active session could not be stopped."));
  return reply.code(204).send();
});
app.post("/api/sessions/:sessionId/delete", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const { sessionId } = parsed.data;
  const input = deleteSessionInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid session delete request."));
  const session = await sessionFor(sessionId);
  if (!(await session.stop()))
    return reply
      .code(409)
      .send(sendError("The active session could not be stopped."));
  if (!(await session.deleteNative(input.data.native)))
    return reply
      .code(409)
      .send(sendError("The session is busy or could not be deleted."));
  sessions.delete(sessionId);
  await unlink(folderFileFor(sessionId)).catch(() => undefined);
  return reply.code(204).send();
});
app.get("/api/settings", async (_request, reply) => {
  try {
    return harnessSettingsResponse.parse(await preparedHarness.readSettings());
  } catch {
    return reply.code(502).send(sendError("Harness settings are unavailable."));
  }
});
app.post("/api/setting", async (request, reply) => {
  const input = harnessSettingInput.safeParse(request.body);
  if (!preparedHarness.writeSetting)
    return reply
      .code(400)
      .send(sendError(`${preparedHarness.id} exposes no harness settings.`));
  if (!input.success)
    return reply.code(400).send(sendError("Invalid harness setting."));
  if ([...sessions.values()].some((session) => session.busy))
    return reply
      .code(409)
      .send(
        sendError("Wait for active sessions before changing harness settings."),
      );
  try {
    if (!(await preparedHarness.writeSetting(input.data)))
      return reply.code(400).send(sendError("Unsupported harness setting."));
    await Promise.all(
      [...sessions.values()].map((session) => session.restart()),
    );
    return reply.code(204).send();
  } catch {
    return reply
      .code(502)
      .send(sendError("Harness settings could not be saved."));
  }
});
app.post("/api/git-status", async (_request, reply) => {
  try {
    return await readGitStatus(cwd);
  } catch {
    return reply.code(502).send(sendError("Git status is unavailable."));
  }
});
app.post("/api/git-diff", async (request, reply) => {
  const input = gitDiffInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid Git change request."));
  try {
    return await readGitDiff(cwd, input.data);
  } catch {
    return reply.code(404).send(sendError("Git change not found."));
  }
});
app.post("/api/tree", async (request, reply) => {
  const input = workspaceFileInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid workspace path."));
  const target = resolve(cwd, input.data.path || ".");
  const canonical = await realpath(target).catch(() => null);
  if (
    !canonical ||
    (canonical !== cwd && !canonical.startsWith(`${cwd}${sep}`))
  )
    return reply.code(403).send(sendError("Path is outside the workspace."));
  const entries = await readdir(canonical, { withFileTypes: true });
  const visible = await Promise.all(
    entries
      .filter((entry) => entry.name !== ".git")
      .slice(0, 1000)
      .map(async (entry) => {
        const path = relative(cwd, join(canonical, entry.name));
        const details = await stat(join(canonical, entry.name)).catch(
          () => undefined,
        );
        return {
          name: entry.name,
          path,
          kind: entry.isDirectory()
            ? ("directory" as const)
            : ("file" as const),
          size: details?.size ?? 0,
        };
      }),
  );
  visible.sort((left, right) =>
    left.kind === right.kind
      ? left.name.localeCompare(right.name)
      : left.kind === "directory"
        ? -1
        : 1,
  );
  return fileTreeResponse.parse({ path: input.data.path, entries: visible });
});
app.post("/api/mkdir", async (request, reply) => {
  const input = workspaceMkdirInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid workspace folder path."));
  const target = resolve(cwd, input.data.path);
  if (!target.startsWith(`${cwd}${sep}`))
    return reply.code(403).send(sendError("Path is outside the workspace."));
  let ancestor = dirname(target);
  let parent = await realpath(ancestor).catch(() => null);
  while (!parent && ancestor !== cwd) {
    ancestor = dirname(ancestor);
    parent = await realpath(ancestor).catch(() => null);
  }
  if (!parent || (parent !== cwd && !parent.startsWith(`${cwd}${sep}`)))
    return reply.code(403).send(sendError("Path is outside the workspace."));
  const existing = await lstat(target).catch(() => undefined);
  if (existing?.isSymbolicLink())
    return reply
      .code(409)
      .send(sendError("A symlink already exists at that path."));
  if (existing)
    return existing.isDirectory()
      ? reply
          .code(200)
          .send(workspaceMkdirResponse.parse({ path: relative(cwd, target) }))
      : reply.code(409).send(sendError("A file already exists at that path."));
  await mkdir(target, { recursive: true, mode: 0o755 });
  return reply
    .code(201)
    .send(workspaceMkdirResponse.parse({ path: relative(cwd, target) }));
});
app.post(
  "/api/upload",
  { bodyLimit: workspaceUploadBodyLimit },
  async (request, reply) => {
    const input = workspaceUploadInput.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send(sendError("Invalid workspace upload."));
    const target = resolve(cwd, input.data.path);
    const parent = await realpath(dirname(target)).catch(() => null);
    if (!parent || (parent !== cwd && !parent.startsWith(`${cwd}${sep}`)))
      return reply.code(403).send(sendError("Path is outside the workspace."));
    const existing = await lstat(target).catch(() => undefined);
    if (existing?.isSymbolicLink())
      return reply
        .code(409)
        .send(sendError("A symlink already exists at that path."));
    if (existing?.isDirectory())
      return reply.code(409).send(sendError("A folder exists at that path."));
    // A FIFO or device would make writeFile/open block forever; uploads may
    // only create regular files or extend an existing regular file.
    if (existing && !existing.isFile())
      return reply
        .code(409)
        .send(sendError("A special file already exists at that path."));
    const bytes = Buffer.from(input.data.content, "base64");
    if (input.data.offset === undefined || input.data.offset === 0)
      await writeFile(target, bytes);
    else {
      if (existing === undefined || existing.size !== input.data.offset)
        return reply
          .code(409)
          .send(sendError("Upload offset does not match the file size."));
      const handle = await open(target, "r+");
      try {
        let written = 0;
        while (written < bytes.length) {
          const { bytesWritten } = await handle.write(
            bytes,
            written,
            bytes.length - written,
            input.data.offset + written,
          );
          if (bytesWritten === 0) throw new Error("Workspace upload stalled.");
          written += bytesWritten;
        }
        if (input.data.eof === true)
          await handle.truncate(input.data.offset + bytes.length);
      } finally {
        await handle.close();
      }
    }
    return workspaceUploadResponse.parse({ path: relative(cwd, target) });
  },
);
app.post("/api/sessions/:sessionId/search-files", async (request, reply) => {
  const parsed = sessionParams.safeParse(request.params);
  if (!parsed.success)
    return reply.code(400).send(sendError("Invalid session ID."));
  const input = workspaceFileSearchInput.safeParse(request.body);
  if (!input.success)
    return reply.code(400).send(sendError("Invalid workspace file query."));
  const query = input.data.query.toLowerCase();
  const paths: string[] = [];
  const pending = [cwd];
  let visited = 0;
  while (pending.length && paths.length < 100 && visited < 5_000) {
    const directory = pending.shift();
    if (!directory) break;
    visited += 1;
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      () => [],
    );
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = join(directory, entry.name);
      const path = relative(cwd, absolute).replaceAll("\\", "/");
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile() && path.toLowerCase().includes(query)) {
        paths.push(path);
        if (paths.length === 100) break;
      }
    }
  }
  return workspaceFileSearchResponse.parse({ paths });
});
app.post("/api/file", async (request, reply) => {
  const input = workspaceFileInput.safeParse(request.body);
  if (!input.success || !input.data.path)
    return reply.code(400).send(sendError("Invalid workspace file path."));
  const target = resolve(cwd, input.data.path);
  const canonical = await realpath(target).catch(() => null);
  if (!canonical?.startsWith(`${cwd}${sep}`))
    return reply.code(403).send(sendError("Path is outside the workspace."));
  const details = await stat(canonical, { bigint: true });
  if (!details.isFile())
    return reply.code(400).send(sendError("Path is not a file."));
  const size = Number(details.size);
  const revision = details.mtimeNs.toString();
  const presentation = filePresentation(input.data.path);
  const previewLimit =
    presentation.previewKind === "image" ||
    presentation.previewKind === "pdf" ||
    presentation.previewKind === "docx"
      ? documentPreviewMaxBytes
      : presentation.previewKind === "audio"
        ? Number.POSITIVE_INFINITY
        : textPreviewMaxBytes;
  if (presentation.previewKind !== "text" || size > previewLimit) {
    return fileContentResponse.parse({
      path: input.data.path,
      content: "",
      language: fileLanguage(input.data.path),
      mime: presentation.mime,
      previewKind: presentation.previewKind,
      revision,
      size,
      truncated: Number.isFinite(previewLimit) && size > previewLimit,
    });
  }
  const bytes = await readFile(canonical);
  const binary = bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0);
  return fileContentResponse.parse({
    path: input.data.path,
    content: binary ? "" : bytes.toString("utf8"),
    language: fileLanguage(input.data.path),
    mime: presentation.mime,
    previewKind: binary ? "binary" : "text",
    revision,
    size,
    truncated: false,
  });
});
app.post("/api/download", async (request, reply) => {
  const input = workspaceDownloadInput.safeParse(request.body);
  if (!input.success || !input.data.path)
    return reply.code(400).send(sendError("Invalid workspace file path."));
  const target = resolve(cwd, input.data.path);
  const canonical = await realpath(target).catch(() => null);
  if (!canonical?.startsWith(`${cwd}${sep}`))
    return reply.code(403).send(sendError("Path is outside the workspace."));
  const details = await stat(canonical);
  if (!details.isFile())
    return reply.code(400).send(sendError("Path is not a file."));
  const handle = await open(canonical, "r");
  const stream = handle.createReadStream();
  stream.once("close", () => void handle.close().catch(() => undefined));
  const { mime } = filePresentation(input.data.path);
  reply
    .header("Content-Type", mime)
    .header("Content-Length", details.size)
    .header(
      "Content-Disposition",
      `${input.data.disposition}; filename*=UTF-8''${encodeURIComponent(basename(canonical))}`,
    )
    .header("Cache-Control", "no-store")
    .header("X-Content-Type-Options", "nosniff");
  return reply.send(Readable.toWeb(stream));
});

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
