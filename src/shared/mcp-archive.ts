import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import JSZip from "jszip";
import { z } from "zod";
import { type HarnessId, harnessId } from "./harness.ts";
import { readZipEntry } from "./zip-entry.ts";

const packageId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const relativeEntry = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((part) => part && part !== "." && part !== ".."),
    "MCP entry must be a safe relative path.",
  );

// Archives created before the Codex/Claude harnesses were removed can still
// name them. Keep stored packages readable and drop harnesses that no longer exist.
const archiveHarnesses = z
  .array(z.enum(["omp", "codex", "claude", "grok"]))
  .min(1)
  .transform((ids) => {
    const supported = ids.filter(
      (id): id is HarnessId => harnessId.safeParse(id).success,
    );
    return supported.length ? supported : (["omp"] as HarnessId[]);
  });

export const mcpPackageMetadata = z
  .object({
    id: packageId,
    name: z.string().min(1).max(200),
    description: z.string().min(1).max(2_000),
    harnesses: archiveHarnesses,
    entry: relativeEntry,
  })
  .strict();
export type McpPackageMetadata = z.infer<typeof mcpPackageMetadata>;
export type McpArchiveFile = { path: string; data: Buffer };
export type McpArchive = {
  metadata: McpPackageMetadata;
  files: McpArchiveFile[];
};

const maxFiles = 200;
const maxFileBytes = 4 * 1024 * 1024;
const maxExpandedBytes = 16 * 1024 * 1024;

function safePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("MCP ZIP contains an unsafe path.");
  return path;
}

export async function inspectMcpArchive(
  encodedArchive: string,
): Promise<McpArchive> {
  const archive = await JSZip.loadAsync(Buffer.from(encodedArchive, "base64"), {
    checkCRC32: false,
    createFolders: false,
  });
  const entries = Object.values(archive.files).filter((entry) => !entry.dir);
  if (!entries.length || entries.length > maxFiles)
    throw new Error("MCP ZIP must contain between 1 and 200 files.");
  const paths = entries.map((entry) => safePath(entry.name));
  const roots = new Set(paths.map((path) => path.split("/")[0]));
  const prefix =
    roots.size === 1 && paths.every((path) => path.includes("/"))
      ? `${paths[0]?.split("/")[0]}/`
      : "";
  const relativePaths = paths.map((path) => path.slice(prefix.length));
  if (new Set(relativePaths).size !== relativePaths.length)
    throw new Error("MCP ZIP contains duplicate paths.");
  const manifestIndex = relativePaths.indexOf("mcp.json");
  if (manifestIndex < 0)
    throw new Error("MCP ZIP must contain one root mcp.json.");
  let total = 0;
  const files: McpArchiveFile[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const path = relativePaths[index];
    if (!entry || !path) throw new Error("MCP ZIP is invalid.");
    const data = await readZipEntry(
      entry,
      maxFileBytes,
      maxExpandedBytes - total,
      "MCP ZIP file exceeds the 4 MiB limit.",
      "MCP ZIP expands beyond the 16 MiB limit.",
    );
    total += data.byteLength;
    files.push({ path, data });
  }
  const manifest = files[manifestIndex];
  if (!manifest) throw new Error("MCP ZIP is invalid.");
  const metadata = mcpPackageMetadata.parse(
    JSON.parse(manifest.data.toString("utf8")),
  );
  if (!files.some(({ path }) => path === metadata.entry))
    throw new Error("MCP ZIP entry file does not exist.");
  return { metadata, files };
}

async function sourceFiles(root: string, current = root): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink())
      throw new Error("Preloaded MCPs cannot contain symlinks.");
    if (entry.isDirectory()) result.push(...(await sourceFiles(root, path)));
    else if (entry.isFile())
      result.push(relative(root, path).split(sep).join("/"));
  }
  return result;
}

export async function archiveMcpDirectory(root: string): Promise<string> {
  const paths = await sourceFiles(root);
  if (!paths.length || paths.length > maxFiles)
    throw new Error("Preloaded MCP has an invalid file count.");
  const zip = new JSZip();
  let total = 0;
  for (const path of paths) {
    const file = join(root, ...path.split("/"));
    const details = await lstat(file);
    total += details.size;
    if (details.size > maxFileBytes || total > maxExpandedBytes)
      throw new Error("Preloaded MCP exceeds archive limits.");
    zip.file(path, await readFile(file));
  }
  const encoded = await zip.generateAsync({
    type: "base64",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
  await inspectMcpArchive(encoded);
  return encoded;
}
