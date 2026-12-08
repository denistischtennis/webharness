import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { GlobalSkills } from "../src/server/global-skills.ts";
import { inspectSkillArchive } from "../src/shared/skill-archive.ts";
import { readZipEntry } from "../src/shared/zip-entry.ts";

async function skill(root: string, name: string, description: string) {
  const directory = join(root, name);
  await mkdir(join(directory, "scripts"), { recursive: true });
  await Promise.all([
    writeFile(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n\nUse it.\n`,
    ),
    writeFile(join(directory, "scripts", "run.sh"), "#!/bin/sh\necho ok\n"),
  ]);
}

test("preloads document Skills as durable account-global ZIPs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  for (const name of ["docx", "pdf", "pptx", "xlsx"])
    await skill(source, name, `${name} workflow`);
  const store = new GlobalSkills(join(root, "state"), source);
  await store.ensure("account");
  assert.deepEqual(
    (await store.list("account")).map(({ name, preloaded }) => ({
      name,
      preloaded,
    })),
    ["docx", "pdf", "pptx", "xlsx"].map((name) => ({ name, preloaded: true })),
  );
  const archives = await store.archives("account");
  assert.equal(archives.length, 4);
  assert.deepEqual(await store.customArchives("account"), []);
  const first = await JSZip.loadAsync(Buffer.from(archives[0] ?? "", "base64"));
  assert.ok(first.file("SKILL.md"));
  assert.match(
    await readFile(join(root, "state", "account", "docx.json"), "utf8"),
    /"preloaded":true/,
  );
});

test("rejects custom Skills that collide with preloaded names", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-skills-conflict-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  for (const name of ["docx", "pdf", "pptx", "xlsx"])
    await skill(source, name, `${name} workflow`);
  const store = new GlobalSkills(join(root, "state"), source);
  const zip = new JSZip();
  zip.file(
    "docx/SKILL.md",
    "---\nname: docx\ndescription: Custom document workflow\n---\n",
  );
  await assert.rejects(
    store.install("account", await zip.generateAsync({ type: "base64" })),
    /conflicts with a bundled Skill/,
  );
});

test("rejects Skill ZIP entries above the expansion limits", async () => {
  const zip = new JSZip();
  zip.file(
    "custom/SKILL.md",
    "---\nname: custom\ndescription: Custom workflow\n---\n",
  );
  zip.file("custom/large.bin", Buffer.alloc(5 * 1024 * 1024));
  await assert.rejects(
    inspectSkillArchive(
      await zip.generateAsync({ type: "base64", compression: "DEFLATE" }),
    ),
    /4 MiB/,
  );
});

test("cuts off a ZIP entry whose metadata understates its size", async () => {
  const zip = new JSZip();
  zip.file("large.bin", Buffer.alloc(2 * 1024 * 1024, 1));
  const archive = await JSZip.loadAsync(
    await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
    { checkCRC32: false, createFolders: false },
  );
  const entry = archive.file("large.bin");
  assert.ok(entry);
  await assert.rejects(
    readZipEntry(
      { nodeStream: (type) => entry.nodeStream(type), _data: undefined },
      1024 * 1024,
      16 * 1024 * 1024,
      "File limit exceeded.",
      "Total limit exceeded.",
    ),
    /File limit exceeded/,
  );
});

test("persists custom global ZIPs and removes them from the library", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-skills-custom-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  for (const name of ["docx", "pdf", "pptx", "xlsx"])
    await skill(source, name, `${name} workflow`);
  const zip = new JSZip();
  zip.file(
    "custom/SKILL.md",
    "---\nname: custom\ndescription: Custom workflow\n---\n",
  );
  const store = new GlobalSkills(join(root, "state"), source);
  await store.install("account", await zip.generateAsync({ type: "base64" }));
  assert.equal((await store.customArchives("account")).length, 1);
  const downloaded = await store.download("account", "custom");
  assert.ok(downloaded);
  assert.ok((await JSZip.loadAsync(downloaded)).file("custom/SKILL.md"));
  const reloaded = new GlobalSkills(join(root, "state"), source);
  assert.equal(
    (await reloaded.list("account")).find(({ name }) => name === "custom")
      ?.preloaded,
    false,
  );
  assert.equal(await reloaded.remove("account", "custom"), true);
  assert.deepEqual(await reloaded.customArchives("account"), []);
  assert.equal(
    (await reloaded.list("account")).some(({ name }) => name === "custom"),
    false,
  );
});
