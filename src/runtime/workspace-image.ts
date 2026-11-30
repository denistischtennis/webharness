import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import JSZip from "jszip";
import type { WorkspaceImageBuildRequest } from "../shared/workspace-image.ts";
import { DockerCommandError, DockerUnavailableError } from "./docker.ts";

const maxContextFiles = 2_000;
const maxContextBytes = 64 * 1024 * 1024;
const maxLogBytes = 128 * 1024;

export class WorkspaceImageBuildError extends Error {
  override readonly name = "WorkspaceImageBuildError";
  readonly log: string;
  constructor(message: string, log: string) {
    super(message);
    this.log = log;
  }
}

function safePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new WorkspaceImageBuildError(
      "The build context contains an unsafe path.",
      "",
    );
  return path;
}

async function extractContext(root: string, encoded?: string | null) {
  if (!encoded) return;
  const bytes = Buffer.from(encoded, "base64");
  const archive = await JSZip.loadAsync(bytes, {
    checkCRC32: true,
    createFolders: false,
  });
  const entries = Object.values(archive.files).filter((entry) => !entry.dir);
  if (entries.length > maxContextFiles)
    throw new WorkspaceImageBuildError(
      "The build context contains more than 2000 files.",
      "",
    );
  let expanded = 0;
  for (const entry of entries) {
    const relative = safePath(entry.name);
    const data = await entry.async("nodebuffer");
    expanded += data.byteLength;
    if (expanded > maxContextBytes)
      throw new WorkspaceImageBuildError(
        "The build context expands beyond 64 MiB.",
        "",
      );
    const target = join(root, ...relative.split("/"));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, data, { mode: 0o600 });
  }
}

function appendLog(current: Uint8Array, chunk: Uint8Array): Uint8Array {
  if (chunk.length >= maxLogBytes)
    return chunk.subarray(chunk.length - maxLogBytes);
  const overflow = current.length + chunk.length - maxLogBytes;
  return Buffer.concat([
    overflow > 0 ? current.subarray(overflow) : current,
    chunk,
  ]);
}

/** Build an immutable workspace image without changing the running container. */
export async function buildWorkspaceImage(
  dockerBin: string,
  workspaceId: string,
  input: WorkspaceImageBuildRequest,
  onLog?: (log: string) => void,
): Promise<{ imageId: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), `wh-image-${workspaceId}-`));
  const iidFile = join(root, ".image-id");
  try {
    const contextRoot = join(root, "context");
    await mkdir(contextRoot, { mode: 0o700 });
    await extractContext(contextRoot, input.contextZip);
    await writeFile(
      join(contextRoot, "Dockerfile.webharness"),
      input.dockerfile,
      {
        mode: 0o600,
      },
    );
    const result = Promise.withResolvers<{ imageId: string; log: string }>();
    const child = spawn(
      dockerBin,
      [
        "build",
        "--file",
        "Dockerfile.webharness",
        "--iidfile",
        iidFile,
        "--label",
        "wh.managed=true",
        "--label",
        `wh.workspace=${workspaceId}`,
        contextRoot,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let log: Uint8Array = Buffer.alloc(0);
    const capture = (chunk: Uint8Array) => {
      log = appendLog(log, chunk);
      onLog?.(Buffer.from(log).toString("utf8"));
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", (error: NodeJS.ErrnoException) => {
      result.reject(
        error.code === "ENOENT"
          ? new DockerUnavailableError("The Docker command is not available.")
          : new DockerCommandError("build", null),
      );
    });
    child.once("close", async (code) => {
      const text = Buffer.from(log).toString("utf8");
      if (code !== 0) {
        result.reject(
          new WorkspaceImageBuildError(
            "The workspace image build failed.",
            text,
          ),
        );
        return;
      }
      try {
        const rawImageId = (await readFile(iidFile, "utf8")).trim();
        const imageId = rawImageId.startsWith("sha256:")
          ? rawImageId
          : `sha256:${rawImageId}`;
        result.resolve({ imageId, log: text });
      } catch {
        result.reject(
          new WorkspaceImageBuildError(
            "The container engine did not return an image ID.",
            text,
          ),
        );
      }
    });
    return await result.promise;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
