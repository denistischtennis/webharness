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
import {
  archiveSkillDirectory,
  inspectSkillArchive,
  type SkillMetadata,
  skillMetadata,
} from "../shared/skill-archive.ts";

const storedSkill = skillMetadata.extend({ preloaded: z.boolean() });

const preloadedNames = ["docx", "pdf", "pptx", "xlsx"] as const;
type StoredSkill = SkillMetadata & { preloaded: boolean };

export class GlobalSkills {
  readonly #root: string;
  readonly #source: string;
  readonly #ensures = new Map<string, Promise<void>>();

  constructor(
    root = join(stateDir, "global-skills"),
    source = process.env.WH_GLOBAL_SKILLS_SOURCE ??
      join(process.cwd(), "defaults", "v2", "skills"),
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
    for (const name of preloadedNames) {
      const archive = await archiveSkillDirectory(join(this.#source, name));
      await this.#store(accountId, archive, true, false);
    }
    await writeFile(`${marker}.pending`, "ok\n", { mode: 0o600 });
    await rename(`${marker}.pending`, marker);
  }

  async list(accountId: string): Promise<StoredSkill[]> {
    await this.ensure(accountId);
    const root = join(this.#root, accountId);
    const result: StoredSkill[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      result.push(
        storedSkill.parse(
          JSON.parse(await readFile(join(root, entry.name), "utf8")),
        ),
      );
    }
    return result.sort((left, right) => left.name.localeCompare(right.name));
  }

  async archives(accountId: string): Promise<string[]> {
    const items = await this.list(accountId);
    return Promise.all(
      items.map((item) =>
        readFile(join(this.#root, accountId, `${item.name}.zip`), "base64"),
      ),
    );
  }

  async customArchives(accountId: string): Promise<string[]> {
    const items = (await this.list(accountId)).filter(
      ({ preloaded }) => !preloaded,
    );
    return Promise.all(
      items.map((item) =>
        readFile(join(this.#root, accountId, `${item.name}.zip`), "base64"),
      ),
    );
  }

  async download(accountId: string, name: string): Promise<Buffer | undefined> {
    const item = (await this.list(accountId)).find(
      (candidate) => candidate.name === name,
    );
    if (!item) return;
    return readFile(join(this.#root, accountId, `${name}.zip`));
  }

  async install(accountId: string, archive: string): Promise<StoredSkill> {
    await this.ensure(accountId);
    return this.#store(accountId, archive, false, true);
  }

  async remove(accountId: string, name: string): Promise<boolean> {
    const root = join(this.#root, accountId);
    const metadata = join(root, `${name}.json`);
    if (!(await readFile(metadata, "utf8").catch(() => ""))) return false;
    await Promise.all([
      rm(metadata, { force: true }),
      rm(join(root, `${name}.zip`), { force: true }),
    ]);
    return true;
  }

  async #store(
    accountId: string,
    archive: string,
    preloaded: boolean,
    replace: boolean,
  ): Promise<StoredSkill> {
    const { metadata } = await inspectSkillArchive(archive);
    const root = join(this.#root, accountId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (replace) {
      const existing = await readFile(
        join(root, `${metadata.name}.json`),
        "utf8",
      ).catch(() => "");
      if (existing) {
        const record = storedSkill.safeParse(JSON.parse(existing));
        if (record.success && record.data.preloaded)
          throw new Error("Custom Skill name conflicts with a bundled Skill.");
      }
    }
    const target = join(root, `${metadata.name}.zip`);
    const record = { ...metadata, preloaded };
    if (!replace && (await readFile(target).catch(() => null))) {
      const metadataFile = join(root, `${metadata.name}.json`);
      if (!(await readFile(metadataFile, "utf8").catch(() => "")))
        await writeFile(metadataFile, `${JSON.stringify(record)}\n`, {
          mode: 0o600,
        });
      return record;
    }
    const pending = `${target}.${randomUUID()}.pending`;
    const metadataFile = join(root, `${metadata.name}.json`);
    const metadataPending = `${metadataFile}.${randomUUID()}.pending`;
    await writeFile(pending, Buffer.from(archive, "base64"), {
      mode: 0o600,
    });
    await writeFile(metadataPending, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
    });
    await rename(pending, target);
    await rename(metadataPending, metadataFile);
    return record;
  }
}
