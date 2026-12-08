import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import JSZip from "jszip";
import { z } from "zod";
import { readZipEntry } from "./zip-entry.ts";

const skillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const skillMetadata = z.object({
  name: skillName,
  description: z.string().min(1).max(2_000),
});
export type SkillMetadata = z.infer<typeof skillMetadata>;
export type SkillArchiveFile = { path: string; data: Buffer };
export type SkillArchive = {
  metadata: SkillMetadata;
  files: SkillArchiveFile[];
};

const maxFiles = 200;
const maxFileBytes = 4 * 1024 * 1024;
const maxExpandedBytes = 16 * 1024 * 1024;

function frontmatter(content: string): SkillMetadata {
  if (!content.startsWith("---\n"))
    throw new Error("SKILL.md needs YAML frontmatter.");
  const end = content.indexOf("\n---\n", 4);
  if (end < 0) throw new Error("SKILL.md frontmatter is incomplete.");
  const values = new Map<string, string>();
  for (const line of content.slice(4, end).split("\n")) {
    const match = /^([a-z]+):\s*["']?(.*?)["']?\s*$/.exec(line);
    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }
  return skillMetadata.parse({
    name: values.get("name"),
    description: values.get("description"),
  });
}

function safeArchivePath(value: string): string {
  const path = value.replaceAll("\\", "/");
  if (
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Skill ZIP contains an unsafe path.");
  return path;
}

export async function inspectSkillArchive(
  encodedArchive: string,
): Promise<SkillArchive> {
  const archive = await JSZip.loadAsync(Buffer.from(encodedArchive, "base64"), {
    checkCRC32: false,
    createFolders: false,
  });
  const entries = Object.values(archive.files).filter((entry) => !entry.dir);
  if (!entries.length || entries.length > maxFiles)
    throw new Error("Skill ZIP must contain between 1 and 200 files.");
  const paths = entries.map((entry) => safeArchivePath(entry.name));
  const roots = new Set(paths.map((path) => path.split("/")[0]));
  const prefix =
    roots.size === 1 && paths.every((path) => path.includes("/"))
      ? `${paths[0]?.split("/")[0]}/`
      : "";
  const relativePaths = paths.map((path) => path.slice(prefix.length));
  if (new Set(relativePaths).size !== relativePaths.length)
    throw new Error("Skill ZIP contains duplicate paths.");
  const skillIndex = relativePaths.indexOf("SKILL.md");
  if (skillIndex < 0)
    throw new Error("Skill ZIP must contain one root SKILL.md.");
  let total = 0;
  const files: SkillArchiveFile[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const path = relativePaths[index];
    if (!entry || !path) throw new Error("Skill ZIP is invalid.");
    const data = await readZipEntry(
      entry,
      maxFileBytes,
      maxExpandedBytes - total,
      "Skill ZIP file exceeds the 4 MiB limit.",
      "Skill ZIP expands beyond the 16 MiB limit.",
    );
    total += data.byteLength;
    files.push({ path, data });
  }
  const skill = files[skillIndex];
  if (!skill) throw new Error("Skill ZIP is invalid.");
  return { metadata: frontmatter(skill.data.toString("utf8")), files };
}

async function sourceFiles(root: string, current = root): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isSymbolicLink())
      throw new Error("Preloaded Skills cannot contain symlinks.");
    if (entry.isDirectory()) result.push(...(await sourceFiles(root, path)));
    else if (entry.isFile())
      result.push(relative(root, path).split(sep).join("/"));
  }
  return result;
}

export async function archiveSkillDirectory(root: string): Promise<string> {
  const paths = await sourceFiles(root);
  if (!paths.length || paths.length > maxFiles)
    throw new Error("Preloaded Skill has an invalid file count.");
  const zip = new JSZip();
  let total = 0;
  for (const path of paths) {
    const file = join(root, ...path.split("/"));
    const details = await lstat(file);
    total += details.size;
    if (details.size > maxFileBytes || total > maxExpandedBytes)
      throw new Error("Preloaded Skill exceeds archive limits.");
    zip.file(path, await readFile(file));
  }
  const encoded = await zip.generateAsync({
    type: "base64",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
  await inspectSkillArchive(encoded);
  return encoded;
}
