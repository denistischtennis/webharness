import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  cancelInput,
  permissionInput,
  promptInput,
  runnerActivity,
  sessionConfigInput,
  steerInput,
  subagentActionInput,
  type TaskRunResult,
  taskDashboard,
  taskRunInput,
  taskRunResult,
  workspaceFileSearchInput,
  workspaceFileSearchResponse,
} from "../shared/session.ts";
import {
  deleteSessionInput,
  nativeHistoryInput,
  sessionCreateInput,
} from "../shared/session-lifecycle.ts";
import {
  type RunnerContext,
  sendError,
  sessionParams,
} from "./route-context.ts";

export function registerSessionRoutes(ctx: RunnerContext) {
  const {
    app,
    cwd,
    stateDir,
    workspaceKey,
    sessions,
    sessionFor,
    folderFileFor,
  } = ctx;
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
        (left, right) =>
          Date.parse(right.startedAt) - Date.parse(left.startedAt),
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
      if (output.length < 96_000)
        output += text.slice(0, 96_000 - output.length);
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
            sendError(
              "This harness does not support the submitted attachments.",
            ),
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
}
