import { randomUUID } from "node:crypto";
import {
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
import { type HarnessId, harnessId } from "../shared/harness.ts";
import {
  archiveMcpDirectory,
  inspectMcpArchive,
  type McpPackageMetadata,
} from "../shared/mcp-archive.ts";
import {
  type GlobalMcps as GlobalMcpsResponse,
  globalMcp,
} from "../shared/session.ts";

// Metadata stored before the Codex/Claude harnesses were removed can still
// name them. Keep those rows readable and drop harnesses that no longer exist.
const storedHarnesses = z
  .array(z.enum(["omp", "codex", "claude", "grok"]))
  .min(1)
  .transform((ids) => {
    const supported = ids.filter(
      (id): id is HarnessId => harnessId.safeParse(id).success,
    );
    return supported.length ? supported : (["omp"] as HarnessId[]);
  });

const storedPackage = z.object({
  metadata: z.object({
    id: globalMcp.shape.id,
    name: globalMcp.shape.name,
    description: globalMcp.shape.description,
    harnesses: storedHarnesses,
    entry: z.string(),
  }),
  preloaded: z.boolean(),
});
type StoredPackage = z.infer<typeof storedPackage>;

export class GlobalMcps {
  readonly #root: string;
  readonly #source: string;
  readonly #ensures = new Map<string, Promise<void>>();

  constructor(
    root = join(stateDir, "global-mcps"),
    source = process.env.WH_GLOBAL_MCPS_SOURCE ??
      join(process.cwd(), "defaults", "v2", "mcps"),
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
    await mkdir(root, { recursive: true, mode: 0o700 });
    const marker = join(root, ".preloaded-v1");
    if (await readFile(marker, "utf8").catch(() => "")) return;
    for (const entry of await readdir(this.#source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      await this.#store(
        accountId,
        await archiveMcpDirectory(join(this.#source, entry.name)),
        true,
        false,
      );
    }
    await writeFile(`${marker}.pending`, "ok\n", { mode: 0o600 });
    await rename(`${marker}.pending`, marker);
  }

  async read(
    accountId: string,
    workspaceCount: number,
  ): Promise<GlobalMcpsResponse> {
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
        globalMcp.parse({
          id: metadata.id,
          name: metadata.name,
          description: metadata.description,
          harnesses: metadata.harnesses,
          preloaded,
          enabled: enabled.has(metadata.id),
        }),
      ),
    };
  }

  async install(accountId: string, archive: string): Promise<void> {
    const { metadata } = await inspectMcpArchive(archive);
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
      throw new Error("Unknown global MCP.");
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const file = join(root, "enabled.json");
    const pending = `${file}.${randomUUID()}.pending`;
    await writeFile(pending, `${JSON.stringify(enabled)}\n`, {
      mode: 0o600,
    });
    await rename(pending, file);
  }

  async enabledPackages(
    accountId: string,
  ): Promise<{ archive: string; metadata: McpPackageMetadata }[]> {
    const selected = await this.read(accountId, 0);
    const enabled = new Set(
      selected.items.filter((item) => item.enabled).map((item) => item.id),
    );
    const packages = await this.#packages(accountId);
    return Promise.all(
      packages
        .filter(({ metadata }) => enabled.has(metadata.id))
        .map(async ({ metadata }) => ({
          metadata,
          archive: await readFile(
            join(this.#root, accountId, `${metadata.id}.zip`),
            "base64",
          ),
        })),
    );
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
    archive: string,
    preloaded: boolean,
    replace: boolean,
  ): Promise<void> {
    const { metadata } = await inspectMcpArchive(archive);
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const target = join(root, `${metadata.id}.zip`);
    if (!replace && (await readFile(target).catch(() => null))) {
      const metadataFile = join(root, `${metadata.id}.json`);
      if (!(await readFile(metadataFile, "utf8").catch(() => "")))
        await writeFile(
          metadataFile,
          `${JSON.stringify({ metadata, preloaded })}\n`,
          { mode: 0o600 },
        );
      return;
    }
    const pending = `${target}.${randomUUID()}.pending`;
    const metadataFile = join(root, `${metadata.id}.json`);
    const metadataPending = `${metadataFile}.${randomUUID()}.pending`;
    await writeFile(pending, Buffer.from(archive, "base64"), {
      mode: 0o600,
    });
    await writeFile(
      metadataPending,
      `${JSON.stringify({ metadata, preloaded })}\n`,
      {
        mode: 0o600,
      },
    );
    await rename(pending, target);
    await rename(metadataPending, metadataFile);
  }
}
