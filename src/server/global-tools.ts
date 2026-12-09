import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { stateDir } from "../shared/config.ts";
import {
  type GlobalTools as GlobalToolsResponse,
  globalTool,
} from "../shared/session.ts";
import { toolPackageMetadata } from "../shared/tool.ts";
import {
  archiveToolDirectory,
  inspectToolArchive,
} from "../shared/tool-package.ts";

const storedPackage = z
  .object({
    metadata: toolPackageMetadata,
    preloaded: z.boolean(),
  })
  .strict();
type StoredPackage = z.infer<typeof storedPackage>;

const preloadSource = z
  .object({
    optional: z.boolean().default(false),
    requiredFiles: z
      .array(
        z
          .string()
          .refine(
            (value) =>
              !value.startsWith("/") &&
              !value.includes("\\") &&
              value
                .split("/")
                .every((part) => part && part !== "." && part !== ".."),
            "Preloaded Tool requirement must be a safe relative path.",
          ),
      )
      .max(100),
  })
  .strict();

async function sourceAvailable(root: string): Promise<boolean> {
  const file = join(root, "preload.json");
  const raw = await readFile(file, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (raw === undefined) return true;
  const source = preloadSource.parse(JSON.parse(raw));
  const missing = await Promise.all(
    source.requiredFiles.map(async (relative) => {
      const details = await lstat(join(root, ...relative.split("/"))).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      return details?.isFile() ? undefined : relative;
    }),
  );
  const absent = missing.filter((value) => value !== undefined);
  if (!absent.length) return true;
  if (source.optional) return false;
  throw new Error(
    `Preloaded Tool is missing required files: ${absent.join(", ")}`,
  );
}

export class GlobalTools {
  readonly #root: string;
  readonly #source: string;
  readonly #ensures = new Map<string, Promise<void>>();

  constructor(
    root = join(stateDir, "global-tools"),
    source = process.env.WH_GLOBAL_TOOLS_SOURCE ??
      join(process.cwd(), "defaults", "v2", "tools"),
  ) {
    this.#root = root;
    this.#source = source;
  }

  async ensure(accountId: string): Promise<void> {
    const existing = this.#ensures.get(accountId);
    if (existing) return existing;
    const running = this.#ensure(accountId);
    this.#ensures.set(accountId, running);
    try {
      await running;
    } finally {
      if (this.#ensures.get(accountId) === running)
        this.#ensures.delete(accountId);
    }
  }

  async #ensure(accountId: string): Promise<void> {
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    const marker = join(root, ".preloaded-v4");
    if (await readFile(marker, "utf8").catch(() => "")) {
      await Promise.all(
        (await readdir(root, { withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => chmod(join(root, entry.name), 0o644)),
      );
      return;
    }
    for (const entry of await readdir(this.#source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const source = join(this.#source, entry.name);
      if (!(await sourceAvailable(source))) continue;
      const archive = await archiveToolDirectory(source);
      await this.#store(accountId, archive, true, true);
    }
    await writeFile(`${marker}.pending`, "ok\n", { mode: 0o600 });
    await rename(`${marker}.pending`, marker);
    await Promise.all(
      (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => chmod(join(root, entry.name), 0o644)),
    );
  }

  async read(
    accountId: string,
    workspaceCount: number,
  ): Promise<GlobalToolsResponse> {
    await this.ensure(accountId);
    const packages = await this.#packages(accountId);
    const selectedFile = join(this.#root, accountId, "enabled.json");
    const stored = await readFile(selectedFile, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    const enabled = stored
      ? new Set(z.array(z.string()).parse(JSON.parse(stored)))
      : new Set(packages.map(({ metadata }) => metadata.id));
    if (!stored) await this.write(accountId, [...enabled]);
    return {
      workspaceCount,
      items: packages.map(({ metadata, preloaded }) =>
        globalTool.parse({
          id: metadata.id,
          name: metadata.name,
          description: metadata.description,
          version: metadata.version,
          commands: metadata.commands.map(({ name }) => name),
          preloaded,
          enabled: enabled.has(metadata.id),
        }),
      ),
    };
  }

  async install(accountId: string, archive: Buffer): Promise<void> {
    const { metadata } = await inspectToolArchive(archive);
    const enabled = new Set(
      (await this.read(accountId, 0)).items
        .filter((item) => item.enabled)
        .map((item) => item.id),
    );
    await this.#store(accountId, archive, false, true);
    enabled.add(metadata.id);
    await this.write(accountId, [...enabled]);
  }

  async remove(accountId: string, id: string): Promise<boolean> {
    const root = join(this.#root, accountId);
    const metadataFile = join(root, `${id}.json`);
    if (!(await readFile(metadataFile, "utf8").catch(() => ""))) return false;
    const enabled = new Set(
      (await this.read(accountId, 0)).items
        .filter((item) => item.enabled && item.id !== id)
        .map((item) => item.id),
    );
    await Promise.all([
      rm(metadataFile, { force: true }),
      rm(join(root, `${id}.zip`), { force: true }),
    ]);
    await this.write(accountId, [...enabled]);
    return true;
  }

  async write(accountId: string, enabled: string[]): Promise<void> {
    const packages = await this.#packages(accountId);
    const known = new Set(packages.map(({ metadata }) => metadata.id));
    if (enabled.some((id) => !known.has(id)))
      throw new Error("Unknown global Tool.");
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    const file = join(root, "enabled.json");
    const pending = `${file}.${randomUUID()}.pending`;
    await writeFile(pending, `${JSON.stringify(enabled)}\n`, {
      mode: 0o600,
    });
    await rename(pending, file);
    await chmod(file, 0o644);
  }

  async enabledPackages(accountId: string) {
    const selected = await this.read(accountId, 0);
    const enabled = new Set(
      selected.items.filter((item) => item.enabled).map((item) => item.id),
    );
    const packages = await this.#packages(accountId);
    return packages
      .filter(({ metadata }) => enabled.has(metadata.id))
      .map(({ metadata }) => metadata);
  }

  async download(accountId: string, id: string): Promise<Buffer | undefined> {
    const item = (await this.#packages(accountId)).find(
      ({ metadata }) => metadata.id === id,
    );
    if (!item) return;
    return readFile(join(this.#root, accountId, `${id}.zip`));
  }

  async #packages(accountId: string): Promise<StoredPackage[]> {
    await this.ensure(accountId);
    const root = join(this.#root, accountId);
    const result: StoredPackage[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".json") ||
        entry.name === "enabled.json"
      )
        continue;
      result.push(
        storedPackage.parse(
          JSON.parse(await readFile(join(root, entry.name), "utf8")),
        ),
      );
    }
    return result.sort((left, right) =>
      left.metadata.name.localeCompare(right.metadata.name),
    );
  }

  async #store(
    accountId: string,
    archive: Buffer,
    preloaded: boolean,
    replace: boolean,
  ): Promise<void> {
    const { metadata } = await inspectToolArchive(
      archive,
      Number.POSITIVE_INFINITY,
    );
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    const archiveTarget = join(root, `${metadata.id}.zip`);
    const metadataTarget = join(root, `${metadata.id}.json`);
    if (!replace && (await readFile(archiveTarget).catch(() => null))) {
      // A crash between the two renames leaves the archive without its
      // metadata; rewrite the missing record instead of hiding the package.
      if (!(await readFile(metadataTarget).catch(() => null))) {
        await writeFile(
          metadataTarget,
          `${JSON.stringify({ metadata, preloaded })}\n`,
          { mode: 0o600 },
        );
        await chmod(metadataTarget, 0o644);
      }
      return;
    }
    const archivePending = `${archiveTarget}.${randomUUID()}.pending`;
    const metadataPending = `${metadataTarget}.${randomUUID()}.pending`;
    await writeFile(archivePending, archive, { mode: 0o600 });
    await writeFile(
      metadataPending,
      `${JSON.stringify({ metadata, preloaded })}\n`,
      {
        mode: 0o600,
      },
    );
    await rename(archivePending, archiveTarget);
    await rename(metadataPending, metadataTarget);
    await Promise.all([
      chmod(archiveTarget, 0o644),
      chmod(metadataTarget, 0o644),
    ]);
  }
}
