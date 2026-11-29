import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import JSZip from "jszip";
import { type ToolPackageMetadata, toolPackageMetadata } from "./tool.ts";

const mib = 1024 * 1024;
export const toolArchiveAbsoluteMaxBytes = 2 * 1024 * mib;
export function toolArchiveEncodedMaxLength(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return Math.ceil(toolArchiveMaxBytes(env) / 3) * 4;
}
export function toolSyncBodyLimit(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return toolArchiveEncodedMaxLength(env) + 2 * mib;
}
const maxFiles = 2_000;
const maxFileBytes = 1024 * mib;
const maxExpandedBytes = 2 * 1024 * mib;

export function toolArchiveMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env.WH_TOOL_MAX_BYTES ?? toolArchiveAbsoluteMaxBytes);
  if (
    !Number.isInteger(value) ||
    value < mib ||
    value > toolArchiveAbsoluteMaxBytes
  )
    throw new Error(
      "WH_TOOL_MAX_BYTES must be an integer between 1 MiB and 2 GiB.",
    );
  return value;
}

export type ToolArchiveFile = { path: string; data: Buffer };
export type ToolArchive = {
  metadata: ToolPackageMetadata;
  files: ToolArchiveFile[];
};

function safePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Tool ZIP contains an unsafe path.");
  return path;
}

function validateEntries(
  metadata: ToolPackageMetadata,
  paths: ReadonlySet<string>,
): void {
  if (metadata.setup && !paths.has(metadata.setup))
    throw new Error("Tool ZIP setup file does not exist.");
  if (!metadata.setup) {
    for (const command of metadata.commands)
      if (!paths.has(command.path))
        throw new Error(`Tool command file does not exist: ${command.path}`);
  }
}

export async function inspectToolArchive(
  bytes: Buffer,
  maxBytes = toolArchiveMaxBytes(),
): Promise<ToolArchive> {
  if (!bytes.length || bytes.length > maxBytes)
    throw new Error(
      `Tool ZIP must be between 1 byte and ${Math.floor(maxBytes / mib)} MiB.`,
    );
  const archive = await JSZip.loadAsync(bytes, {
    checkCRC32: true,
    createFolders: false,
  });
  const entries = Object.values(archive.files).filter((entry) => !entry.dir);
  if (!entries.length || entries.length > maxFiles)
    throw new Error("Tool ZIP must contain between 1 and 2000 files.");
  const paths = entries.map((entry) => safePath(entry.name));
  const roots = new Set(paths.map((path) => path.split("/")[0]));
  const prefix =
    roots.size === 1 && paths.every((path) => path.includes("/"))
      ? `${paths[0]?.split("/")[0]}/`
      : "";
  const relativePaths = paths.map((path) => path.slice(prefix.length));
  const manifestIndex = relativePaths.indexOf("tool.json");
  if (manifestIndex < 0)
    throw new Error("Tool ZIP must contain one root tool.json.");
  let total = 0;
  const files: ToolArchiveFile[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const path = relativePaths[index];
    if (!entry || !path) throw new Error("Tool ZIP is invalid.");
    const data = await entry.async("nodebuffer");
    total += data.byteLength;
    if (data.byteLength > maxFileBytes || total > maxExpandedBytes)
      throw new Error("Tool ZIP expands beyond the 2 GiB limit.");
    files.push({ path, data });
  }
  const manifest = files[manifestIndex];
  if (!manifest) throw new Error("Tool ZIP is invalid.");
  const metadata = toolPackageMetadata.parse(
    JSON.parse(manifest.data.toString("utf8")),
  );
  validateEntries(metadata, new Set(relativePaths));
  return { metadata, files };
}

async function sourceFiles(root: string, current = root): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink())
      throw new Error("Preloaded Tools cannot contain symlinks.");
    if (entry.isDirectory()) result.push(...(await sourceFiles(root, path)));
    else if (entry.isFile())
      result.push(relative(root, path).split(sep).join("/"));
  }
  return result;
}

export async function inspectToolDirectory(
  root: string,
  allowGeneratedCommands = false,
): Promise<ToolPackageMetadata> {
  const paths = await sourceFiles(root);
  if (!paths.length || paths.length > maxFiles)
    throw new Error("Preloaded Tool has an invalid file count.");
  let total = 0;
  for (const path of paths) {
    const details = await lstat(join(root, ...path.split("/")));
    total += details.size;
    if (details.size > maxFileBytes || total > maxExpandedBytes)
      throw new Error("Preloaded Tool exceeds package limits.");
  }
  if (!paths.includes("tool.json"))
    throw new Error("Preloaded Tool must contain root tool.json.");
  const metadata = toolPackageMetadata.parse(
    JSON.parse(await readFile(join(root, "tool.json"), "utf8")),
  );
  if (!allowGeneratedCommands) validateEntries(metadata, new Set(paths));
  return metadata;
}

export async function archiveToolDirectory(root: string): Promise<Buffer> {
  const paths = await sourceFiles(root);
  if (!paths.length || paths.length > maxFiles)
    throw new Error("Preloaded Tool has an invalid file count.");
  const archive = new JSZip();
  let total = 0;
  for (const path of paths) {
    const file = join(root, ...path.split("/"));
    const details = await lstat(file);
    total += details.size;
    if (details.size > maxFileBytes || total > maxExpandedBytes)
      throw new Error("Preloaded Tool exceeds package limits.");
    archive.file(path, await readFile(file));
  }
  return archive.generateAsync({ type: "nodebuffer", compression: "STORE" });
}
