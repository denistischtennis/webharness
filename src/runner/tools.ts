import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { globalToolSyncEntry } from "../shared/session.ts";
import type { ToolPackageMetadata } from "../shared/tool.ts";
import { inspectToolArchive } from "../shared/tool-package.ts";

type SyncEntry = z.infer<typeof globalToolSyncEntry>;
const setupTimeoutMs = 10 * 60_000;
function toolArchivesRoot() {
  return (
    process.env.WH_TOOL_ARCHIVES_DIR ?? "/opt/workspace-harness/tool-archives"
  );
}

async function runSetup(root: string, metadata: ToolPackageMetadata) {
  if (!metadata.setup) return;
  const command = join(root, ...metadata.setup.split("/"));
  await chmod(command, 0o700);
  const child = spawn(command, [], {
    cwd: root,
    env: { ...process.env, WH_TOOL_ROOT: root },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timeout = setTimeout(() => child.kill("SIGKILL"), setupTimeoutMs);
  child.once("error", reject);
  child.once("close", (code) => {
    if (code === 0) resolve();
    else reject(new Error("Tool setup failed."));
  });
  try {
    await promise;
  } finally {
    clearTimeout(timeout);
  }
}

async function extractTool(
  root: string,
  metadata: ToolPackageMetadata,
  archivePath: string,
): Promise<string> {
  const bytes = await readFile(archivePath);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const target = join(root, metadata.id);
  if (
    (await readFile(join(target, ".package-hash"), "utf8").catch(() => "")) ===
    hash
  )
    return target;
  const { metadata: checked, files } = await inspectToolArchive(bytes);
  if (JSON.stringify(checked) !== JSON.stringify(metadata))
    throw new Error("Tool metadata changed during synchronization.");
  const pending = `${target}.pending`;
  await rm(pending, { recursive: true, force: true });
  await mkdir(pending, { recursive: true, mode: 0o700 });
  try {
    for (const file of files) {
      const output = join(pending, ...file.path.split("/"));
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      const executable =
        file.path === metadata.setup ||
        metadata.commands.some(({ path }) => path === file.path);
      await writeFile(output, file.data, { mode: executable ? 0o700 : 0o600 });
    }
    await runSetup(pending, metadata);
    for (const command of metadata.commands) {
      const path = join(pending, ...command.path.split("/"));
      if (!(await lstat(path)).isFile())
        throw new Error(`Tool command is not a file: ${command.path}`);
      await chmod(path, 0o700);
    }
    await writeFile(join(pending, ".package-hash"), hash, { mode: 0o600 });
    await rm(target, { recursive: true, force: true });
    await rename(pending, target);
    return target;
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    throw error;
  }
}

async function removeStaleTools(root: string, keep: Set<string>) {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(
    () => [],
  )) {
    if (entry.isDirectory() && !keep.has(entry.name))
      await rm(join(root, entry.name), { recursive: true, force: true });
  }
}

async function applyGlobalTools(
  stateRoot: string,
  entries: SyncEntry[],
): Promise<void> {
  const parsed = entries.map((entry) => globalToolSyncEntry.parse(entry));
  const commands = new Set<string>();
  const installed = new Set<string>();
  const toolsRoot = join(stateRoot, "tools");
  const binRoot = join(stateRoot, "bin");
  await Promise.all([
    mkdir(toolsRoot, { recursive: true, mode: 0o700 }),
    mkdir(binRoot, { recursive: true, mode: 0o700 }),
  ]);
  for (const metadata of parsed) {
    const archivePath = join(toolArchivesRoot(), `${metadata.id}.zip`);
    const root = await extractTool(toolsRoot, metadata, archivePath);
    installed.add(metadata.id);
    for (const command of metadata.commands) {
      if (commands.has(command.name))
        throw new Error(`Duplicate global Tool command: ${command.name}`);
      commands.add(command.name);
      const source = join(root, ...command.path.split("/"));
      const target = join(binRoot, command.name);
      const existing = await readlink(target).catch(() => "");
      if (existing !== source) {
        await rm(target, { force: true });
        await symlink(source, target);
      }
    }
  }
  for (const entry of await readdir(binRoot, { withFileTypes: true }))
    if (!commands.has(entry.name))
      await rm(join(binRoot, entry.name), { force: true });
  await removeStaleTools(toolsRoot, installed);
}

let globalToolsQueue: Promise<void> = Promise.resolve();

/**
 * Two settings tabs can synchronize the same workspace concurrently. Both
 * would share the fixed staging directory and prune each other's work.
 */
export function configureGlobalTools(
  stateRoot: string,
  entries: SyncEntry[],
): Promise<void> {
  const next = globalToolsQueue.then(
    () => applyGlobalTools(stateRoot, entries),
    () => applyGlobalTools(stateRoot, entries),
  );
  globalToolsQueue = next.catch(() => undefined);
  return next;
}
