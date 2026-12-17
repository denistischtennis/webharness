import { watch } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import {
  documentPreviewMaxBytes,
  fileLanguage,
  filePresentation,
  textPreviewMaxBytes,
} from "../shared/files.ts";
import {
  fileContentResponse,
  fileTreeResponse,
  workspaceDownloadInput,
  workspaceFileInput,
  workspaceMkdirInput,
  workspaceMkdirResponse,
  workspaceUploadBodyLimit,
  workspaceUploadInput,
  workspaceUploadResponse,
} from "../shared/session.ts";
import { type RunnerContext, sendError } from "./route-context.ts";

export function registerFileRoutes(ctx: RunnerContext) {
  const { app, cwd } = ctx;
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
        : reply
            .code(409)
            .send(sendError("A file already exists at that path."));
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
        return reply
          .code(403)
          .send(sendError("Path is outside the workspace."));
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
            if (bytesWritten === 0)
              throw new Error("Workspace upload stalled.");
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
}
