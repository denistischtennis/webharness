import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { request as secureRequest } from "node:https";
import { basename, dirname, join } from "node:path";
import JSZip from "jszip";
import { z } from "zod";
import { inspectMcpArchive } from "../shared/mcp-archive.ts";
import {
  type ManagedExtensions,
  type ManagedExtensionsTest,
  managedExtension,
} from "../shared/session.ts";

const mcpEntry = z.object({ name: z.string().min(1).max(200) }).passthrough();
const mcpEntries = z.array(mcpEntry);

async function writeEnabledMcp(
  destination: string,
  enabled: ReadonlySet<string>,
): Promise<string> {
  const entries = mcpEntries.parse(
    JSON.parse(await readFile(join(destination, "mcp.json"), "utf8")),
  );
  const target = join(destination, "enabled-mcp.json");
  await writeFile(
    target,
    `${JSON.stringify(
      entries.filter(({ name }) => enabled.has(`mcp:${name}`)),
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return target;
}
export async function configureGlobalMcps(
  bundle: DefaultBundle,
  archives: string[],
): Promise<void> {
  const root = join(bundle.home, ".workspace-harness", "global-mcps");
  const pending = `${root}.pending`;
  await rm(pending, { recursive: true, force: true });
  await mkdir(pending, { recursive: true, mode: 0o700 });
  const parsed = [];
  try {
    for (const encoded of archives) {
      const { metadata, files } = await inspectMcpArchive(encoded);
      const packageRoot = join(pending, metadata.id);
      for (const file of files) {
        const target = join(packageRoot, ...file.path.split("/"));
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, file.data, {
          mode: file.path === metadata.entry ? 0o700 : 0o600,
        });
      }
      parsed.push({
        name: metadata.id,
        command: join(root, metadata.id, ...metadata.entry.split("/")),
      });
    }
    await rm(root, { recursive: true, force: true });
    await rename(pending, root);
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    throw error;
  }
  const bundleRoot = join(bundle.home, ".workspace-harness", "defaults");
  const bundled = mcpEntries.parse(
    JSON.parse(await readFile(bundle.mcpFile, "utf8")),
  );
  bundle.mcpFile = join(bundleRoot, "effective-mcp.json");
  await writeFile(
    bundle.mcpFile,
    `${JSON.stringify([...bundled, ...parsed], null, 2)}\n`,
    { mode: 0o600 },
  );
}
const manifest = z
  .object({
    version: z.string().min(1).max(100),
    skills: z
      .array(
        z.object({
          id: z.string().min(1).max(200),
          name: z.string().min(1).max(200),
          description: z.string().max(2_000).default(""),
          harnesses: z
            .array(z.enum(["omp", "codex", "claude"]))
            .min(1)
            .default(["omp", "codex", "claude"]),
        }),
      )
      .default([]),
    mcp: z
      .array(
        z.object({
          id: z.string().min(1).max(200),
          name: z.string().min(1).max(200),
          description: z.string().max(2_000).default(""),
          harnesses: z
            .array(z.enum(["omp", "claude"]))
            .min(1)
            .default(["omp", "claude"]),
        }),
      )
      .default([]),
  })
  .strict();

export interface DefaultBundle {
  version: string;
  mcpFile: string;
  skillsDirectory: string;
  source: string;
  home: string;
  availableVersion: string;
  extensions: ManagedExtensions;
  rollbackVersion: string | null;
}
const customSkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const customSkillMetadata = z.object({
  name: customSkillName,
  description: z.string().min(1).max(2_000),
});

function customSkillsRoot(home: string): string {
  return join(home, ".workspace-harness", "custom-skills");
}

async function readCustomSkills(home: string) {
  const root = customSkillsRoot(home);
  const items = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  )) {
    if (!entry.isDirectory()) continue;
    const metadata = customSkillMetadata.parse(
      JSON.parse(
        await readFile(join(root, entry.name, "metadata.json"), "utf8"),
      ),
    );
    if (metadata.name !== entry.name)
      throw new Error("Invalid custom Skill metadata.");
    items.push(
      managedExtension.parse({
        id: `custom:${metadata.name}`,
        name: metadata.name,
        kind: "skill",
        description: metadata.description,
        harnesses: ["omp", "codex", "claude"],
        source: "custom",
        enabled: true,
      }),
    );
  }
  return items.sort((left, right) => left.name.localeCompare(right.name));
}

async function installCustomSkills(home: string): Promise<void> {
  const root = customSkillsRoot(home);
  for (const item of await readCustomSkills(home)) {
    const source = join(root, item.name, "content");
    for (const targetRoot of skillTargets(home)) {
      const target = join(targetRoot, item.name);
      await rm(target, { recursive: true, force: true });
      await cp(source, target, { recursive: true });
    }
  }
}

function skillFrontmatter(content: string) {
  if (!content.startsWith("---\n"))
    throw new Error("SKILL.md needs YAML frontmatter.");
  const end = content.indexOf("\n---\n", 4);
  if (end < 0) throw new Error("SKILL.md frontmatter is incomplete.");
  const values = new Map<string, string>();
  for (const line of content.slice(4, end).split("\n")) {
    const match = /^([a-z]+):\s*["']?(.*?)["']?\s*$/.exec(line);
    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2]);
  }
  return customSkillMetadata.parse({
    name: values.get("name"),
    description: values.get("description"),
  });
}

const skillTargets = (home: string) => [
  join(home, ".omp", "agent", "skills"),
  join(home, ".workspace-harness", "gateway-agent", "skills"),
  join(home, ".agents", "skills"),
  join(home, ".claude", "skills"),
  join(home, ".workspace-harness", "claude-home", "skills"),
];
async function refreshExtensions(bundle: DefaultBundle): Promise<void> {
  const custom = await readCustomSkills(bundle.home);
  bundle.extensions = {
    ...bundle.extensions,
    items: [
      ...bundle.extensions.items.filter(({ source }) => source !== "custom"),
      ...custom,
    ],
  };
}

export async function installCustomSkill(
  bundle: DefaultBundle,
  encodedArchive: string,
): Promise<ManagedExtensions> {
  const archive = await JSZip.loadAsync(Buffer.from(encodedArchive, "base64"), {
    checkCRC32: true,
    createFolders: false,
  });
  const files = Object.values(archive.files).filter((entry) => !entry.dir);
  if (!files.length || files.length > 200)
    throw new Error("Skill ZIP must contain between 1 and 200 files.");
  let total = 0;
  const paths = files.map((entry) => {
    const path = entry.name.replaceAll("\\", "/");
    if (
      path.startsWith("/") ||
      path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new Error("Skill ZIP contains an unsafe path.");
    return path;
  });
  const roots = new Set(paths.map((path) => path.split("/")[0]));
  const prefix =
    roots.size === 1 && paths.every((path) => path.includes("/"))
      ? `${paths[0]?.split("/")[0]}/`
      : "";
  const relative = paths.map((path) => path.slice(prefix.length));
  const skillIndex = relative.indexOf("SKILL.md");
  if (skillIndex < 0)
    throw new Error("Skill ZIP must contain one root SKILL.md.");
  const skillFile = files[skillIndex];
  if (!skillFile) throw new Error("Skill ZIP is invalid.");
  const metadata = skillFrontmatter(await skillFile.async("string"));
  if (bundle.extensions.items.some(({ id }) => id === `skill:${metadata.name}`))
    throw new Error("Custom Skill name conflicts with a bundled Skill.");
  const root = customSkillsRoot(bundle.home);
  const destination = join(root, metadata.name);
  const pending = `${destination}.pending`;
  await rm(pending, { recursive: true, force: true });
  await mkdir(join(pending, "content"), { recursive: true, mode: 0o700 });
  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const path = relative[index];
      if (!file || !path) throw new Error("Skill ZIP is invalid.");
      const data = await file.async("nodebuffer");
      total += data.byteLength;
      if (data.byteLength > 4 * 1024 * 1024 || total > 16 * 1024 * 1024)
        throw new Error("Skill ZIP expands beyond the 16 MiB limit.");
      const target = join(pending, "content", ...path.split("/"));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, data, { mode: 0o600 });
    }
    await writeFile(
      join(pending, "metadata.json"),
      `${JSON.stringify(metadata)}\n`,
      { mode: 0o600 },
    );
    await rm(destination, { recursive: true, force: true });
    await rename(pending, destination);
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    throw error;
  }
  await installCustomSkills(bundle.home);
  await refreshExtensions(bundle);
  return bundle.extensions;
}

export async function removeCustomSkill(
  bundle: DefaultBundle,
  id: string,
): Promise<ManagedExtensions> {
  const name = customSkillName.parse(id.slice("custom:".length));
  const destination = join(customSkillsRoot(bundle.home), name);
  await rm(destination, { recursive: true, force: true });
  for (const targetRoot of skillTargets(bundle.home))
    await rm(join(targetRoot, name), { recursive: true, force: true });
  await refreshExtensions(bundle);
  return bundle.extensions;
}

async function installSkills(
  source: string,
  home: string,
  enabled: ReadonlySet<string>,
): Promise<void> {
  const targets = skillTargets(home);
  await Promise.all(
    targets.map((target) => mkdir(target, { recursive: true, mode: 0o700 })),
  );
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const targetRoot of targets) {
      const target = join(targetRoot, basename(entry.name));
      await rm(target, { recursive: true, force: true });
      if (enabled.has(`skill:${entry.name}`))
        await cp(join(source, entry.name), target, { recursive: true });
    }
  }
}
/** Seed image defaults exactly once into the durable home volume. */
export async function prepareDefaultBundle(
  source: string,
  home: string,
): Promise<DefaultBundle> {
  const parsed = manifest.parse(
    JSON.parse(await readFile(join(source, "manifest.json"), "utf8")),
  );
  const root = join(home, ".workspace-harness", "defaults");
  const pinned = join(root, "pinned.json");
  const existing = await readFile(pinned, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  const selected = existing ? manifest.parse(JSON.parse(existing)) : parsed;
  const destination = join(root, selected.version);
  if (!existing) {
    const pending = `${destination}.pending`;
    await rm(pending, { recursive: true, force: true });
    await mkdir(dirname(pending), { recursive: true, mode: 0o700 });
    await cp(source, pending, { recursive: true, errorOnExist: true });
    await rename(pending, destination);
    const marker = `${pinned}.pending`;
    await writeFile(marker, `${JSON.stringify(selected)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(marker, pinned);
  }
  const skills = join(destination, "skills");
  const enabledFile = join(root, "enabled.json");
  const configured = await readFile(enabledFile, "utf8").catch(() => "");
  const allItems = [
    ...selected.skills.map((item) => ({ ...item, kind: "skill" as const })),
    ...selected.mcp.map((item) => ({ ...item, kind: "mcp" as const })),
  ];
  const enabled = configured
    ? new Set(z.array(z.string()).parse(JSON.parse(configured)))
    : new Set(allItems.map(({ id }) => id));
  await installSkills(skills, home, enabled);
  await installCustomSkills(home);
  const customItems = await readCustomSkills(home);
  return {
    version: selected.version,
    skillsDirectory: skills,
    mcpFile: await writeEnabledMcp(destination, enabled),
    source,
    home,
    availableVersion: parsed.version,
    extensions: {
      pinnedVersion: selected.version,
      availableVersion: parsed.version,
      updateAvailable: selected.version !== parsed.version,
      items: [
        ...allItems.map((item) => ({
          ...item,
          source: "bundle" as const,
          enabled: enabled.has(item.id),
        })),
        ...customItems,
      ],
    },
    rollbackVersion: null,
  };
}

export async function configureDefaultBundle(
  bundle: DefaultBundle,
  enabledIds: string[],
): Promise<ManagedExtensions> {
  const known = new Set(
    bundle.extensions.items
      .filter(({ source }) => source !== "custom")
      .map(({ id }) => id),
  );
  if (enabledIds.some((id) => !known.has(id)))
    throw new Error("Unknown managed extension.");
  const enabled = new Set(enabledIds);
  const root = join(bundle.home, ".workspace-harness", "defaults");
  await writeFile(
    join(root, "enabled.json"),
    `${JSON.stringify(enabledIds)}\n`,
    {
      mode: 0o600,
    },
  );
  const sourceSkills = join(root, bundle.version, "skills");
  await installSkills(sourceSkills, bundle.home, enabled);
  bundle.mcpFile = await writeEnabledMcp(join(root, bundle.version), enabled);
  await installCustomSkills(bundle.home);
  const customItems = bundle.extensions.items.filter(
    ({ source }) => source === "custom",
  );
  const extensions = {
    ...bundle.extensions,
    items: [
      ...bundle.extensions.items
        .filter(({ source }) => source !== "custom")
        .map((item) => ({ ...item, enabled: enabled.has(item.id) })),
      ...customItems,
    ],
  };
  bundle.extensions = extensions;
  return extensions;
}

function extensionItems(value: z.infer<typeof manifest>) {
  return [
    ...value.skills.map((item) => ({ ...item, kind: "skill" as const })),
    ...value.mcp.map((item) => ({ ...item, kind: "mcp" as const })),
  ];
}

export async function defaultBundleUpgrade(bundle: DefaultBundle) {
  const available = manifest.parse(
    JSON.parse(await readFile(join(bundle.source, "manifest.json"), "utf8")),
  );
  const currentRoot = join(
    bundle.home,
    ".workspace-harness",
    "defaults",
    bundle.version,
  );
  const current = manifest.parse(
    JSON.parse(await readFile(join(currentRoot, "manifest.json"), "utf8")),
  );
  const previous = new Map(
    extensionItems(current).map((item) => [item.id, item]),
  );
  const next = new Map(
    extensionItems(available).map((item) => [item.id, item]),
  );
  const changes: { id: string; kind: "added" | "removed" | "changed" }[] = [];
  for (const [id, item] of next) {
    const old = previous.get(id);
    if (!old) changes.push({ id, kind: "added" });
    else if (JSON.stringify(old) !== JSON.stringify(item))
      changes.push({ id, kind: "changed" });
  }
  for (const id of previous.keys())
    if (!next.has(id)) changes.push({ id, kind: "removed" });
  return {
    currentVersion: bundle.version,
    availableVersion: available.version,
    changes,
    backupAvailable: bundle.rollbackVersion !== null,
    rollbackVersion: bundle.rollbackVersion,
  };
}

export async function upgradeDefaultBundle(bundle: DefaultBundle) {
  const preview = await defaultBundleUpgrade(bundle);
  if (preview.currentVersion === preview.availableVersion) return preview;
  const root = join(bundle.home, ".workspace-harness", "defaults");
  const destination = join(root, preview.availableVersion);
  const backup = join(root, "backup", bundle.version);
  await rm(backup, { recursive: true, force: true });
  await mkdir(dirname(backup), { recursive: true, mode: 0o700 });
  await cp(join(root, bundle.version), backup, { recursive: true });
  const pending = `${destination}.pending`;
  await rm(pending, { recursive: true, force: true });
  await cp(bundle.source, pending, { recursive: true });
  await rename(pending, destination);
  const selected = manifest.parse(
    JSON.parse(await readFile(join(destination, "manifest.json"), "utf8")),
  );
  const pin = join(root, "pinned.json");
  await writeFile(`${pin}.pending`, `${JSON.stringify(selected)}\n`, {
    mode: 0o600,
  });
  await rename(`${pin}.pending`, pin);
  bundle.rollbackVersion = bundle.version;
  bundle.version = preview.availableVersion;
  bundle.skillsDirectory = join(destination, "skills");
  bundle.extensions = {
    pinnedVersion: bundle.version,
    availableVersion: bundle.version,
    updateAvailable: false,
    items: [
      ...extensionItems(selected).map((item) => ({
        ...item,
        source: "bundle" as const,
        enabled: true,
      })),
      ...(await readCustomSkills(bundle.home)),
    ],
  };
  await configureDefaultBundle(
    bundle,
    bundle.extensions.items
      .filter(({ source }) => source !== "custom")
      .map(({ id }) => id),
  );
  const probe = await testDefaultBundle(bundle);
  if (!probe.ok) {
    await rollbackDefaultBundle(bundle);
    throw new Error("MCP probe failed; the bundle upgrade was rolled back.");
  }
  return defaultBundleUpgrade(bundle);
}

export async function rollbackDefaultBundle(bundle: DefaultBundle) {
  if (!bundle.rollbackVersion)
    throw new Error("No bundle backup is available.");
  const root = join(bundle.home, ".workspace-harness", "defaults");
  const version = bundle.rollbackVersion;
  const backup = join(root, "backup", version);
  const destination = join(root, version);
  await rm(destination, { recursive: true, force: true });
  await cp(backup, destination, { recursive: true });
  const restored = manifest.parse(
    JSON.parse(await readFile(join(destination, "manifest.json"), "utf8")),
  );
  await writeFile(join(root, "pinned.json"), `${JSON.stringify(restored)}\n`, {
    mode: 0o600,
  });
  bundle.version = version;
  bundle.skillsDirectory = join(destination, "skills");
  bundle.rollbackVersion = null;
  bundle.extensions = {
    pinnedVersion: version,
    availableVersion: bundle.availableVersion,
    updateAvailable: version !== bundle.availableVersion,
    items: [
      ...extensionItems(restored).map((item) => ({
        ...item,
        source: "bundle" as const,
        enabled: true,
      })),
      ...(await readCustomSkills(bundle.home)),
    ],
  };
  await configureDefaultBundle(
    bundle,
    bundle.extensions.items
      .filter(({ source }) => source !== "custom")
      .map(({ id }) => id),
  );
  return defaultBundleUpgrade(bundle);
}

export async function testDefaultBundle(
  bundle: DefaultBundle,
  timeoutMs = 5_000,
): Promise<ManagedExtensionsTest> {
  const enabled = new Set(
    bundle.extensions.items
      .filter(({ enabled }) => enabled)
      .map(({ id }) => id),
  );
  const entries = mcpEntries.parse(
    JSON.parse(
      await readFile(
        join(
          bundle.home,
          ".workspace-harness",
          "defaults",
          bundle.version,
          "mcp.json",
        ),
        "utf8",
      ),
    ),
  );
  const results = await Promise.all(
    entries
      .filter(({ name }) => enabled.has(`mcp:${name}`))
      .map(async (entry) => {
        const id = `mcp:${entry.name}`;
        try {
          await testMcpEntry(entry, timeoutMs);
          return { id, status: "connected" as const, error: null };
        } catch (error) {
          return {
            id,
            status: "failed" as const,
            error:
              error instanceof Error
                ? error.message.slice(0, 500)
                : "Connection failed.",
          };
        }
      }),
  );
  return {
    ok: results.every(({ status }) => status === "connected"),
    checked: results.length,
    results,
  };
}

async function testMcpEntry(
  entry: z.infer<typeof mcpEntries>[number],
  timeoutMs: number,
): Promise<void> {
  if ("url" in entry && typeof entry.url === "string") {
    const url = new URL(entry.url);
    const client = url.protocol === "https:" ? secureRequest : request;
    const result = Promise.withResolvers<void>();
    const call = client(
      url,
      { method: "HEAD", timeout: timeoutMs },
      (response) => {
        response.resume();
        if ((response.statusCode ?? 500) < 500) result.resolve();
        else
          result.reject(new Error(`Server returned ${response.statusCode}.`));
      },
    );
    call.once("timeout", () =>
      call.destroy(new Error("Connection timed out.")),
    );
    call.once("error", result.reject);
    call.end();
    await result.promise;
    return;
  }
  if (!("command" in entry) || typeof entry.command !== "string")
    throw new Error("MCP preset has no command or URL.");
  const result = Promise.withResolvers<void>();
  const child = spawn(
    entry.command,
    "args" in entry && Array.isArray(entry.args)
      ? entry.args.filter((value): value is string => typeof value === "string")
      : [],
    { stdio: "ignore" },
  );
  const timer = setTimeout(() => {
    child.kill();
    result.resolve();
  }, 250);
  child.once("error", (error) => {
    clearTimeout(timer);
    result.reject(error);
  });
  child.once("exit", (code) => {
    clearTimeout(timer);
    if (code === 0) result.resolve();
    else result.reject(new Error(`MCP process exited with code ${code}.`));
  });
  await result.promise;
}
