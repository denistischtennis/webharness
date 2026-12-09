import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import {
  configureDefaultBundle,
  configureGlobalMcps,
  defaultBundleUpgrade,
  installCustomSkill,
  prepareDefaultBundle,
  removeCustomSkill,
  rollbackDefaultBundle,
  testDefaultBundle,
  upgradeDefaultBundle,
} from "../src/runner/defaults.ts";

async function bundle(root: string, version: string, server: string) {
  const skill = join(root, "skills", "review");
  await mkdir(skill, { recursive: true });
  await Promise.all([
    writeFile(
      join(root, "manifest.json"),
      `${JSON.stringify({
        version,
        skills: [
          { id: "skill:review", name: "Review", description: "Review files" },
        ],
        mcp: [{ id: `mcp:${server}`, name: server, description: "Fixture" }],
      })}\n`,
    ),
    writeFile(
      join(root, "mcp.json"),
      `${JSON.stringify([{ name: server, command: server }])}\n`,
    ),
    writeFile(
      join(skill, "SKILL.md"),
      `---\ndescription: ${version} review.\n---\n`,
    ),
  ]);
}

test("pins the first default bundle and leaves existing workspaces unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const first = join(root, "v1");
  const second = join(root, "v2");
  await bundle(first, "v1", "first");
  await bundle(second, "v2", "second");

  const initial = await prepareDefaultBundle(first, home);
  assert.equal(initial.version, "v1");
  assert.match(await readFile(initial.mcpFile, "utf8"), /first/);
  assert.match(
    await readFile(
      join(home, ".omp", "agent", "skills", "review", "SKILL.md"),
      "utf8",
    ),
    /v1 review/,
  );
  for (const path of [[".workspace-harness", "gateway-agent", "skills"]])
    assert.match(
      await readFile(join(home, ...path, "review", "SKILL.md"), "utf8"),
      /v1 review/,
    );

  const pinned = await prepareDefaultBundle(second, home);
  assert.equal(pinned.version, "v1");
  assert.match(await readFile(pinned.mcpFile, "utf8"), /first/);
  assert.doesNotMatch(await readFile(pinned.mcpFile, "utf8"), /second/);
  assert.equal(pinned.extensions.updateAvailable, true);
  assert.deepEqual(
    pinned.extensions.items.map(({ id, enabled }) => ({ id, enabled })),
    [
      { id: "skill:review", enabled: true },
      { id: "mcp:first", enabled: true },
    ],
  );
  const configured = await configureDefaultBundle(pinned, ["mcp:first"]);
  assert.equal(
    configured.items.find(({ id }) => id === "skill:review")?.enabled,
    false,
  );
  await assert.rejects(
    readFile(join(home, ".omp", "agent", "skills", "review", "SKILL.md")),
    { code: "ENOENT" },
  );
  for (const path of [[".workspace-harness", "gateway-agent", "skills"]])
    await assert.rejects(readFile(join(home, ...path, "review", "SKILL.md")), {
      code: "ENOENT",
    });
  assert.match(await readFile(pinned.mcpFile, "utf8"), /first/);
});

test("normalizes pinned manifests that name removed harnesses", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-defaults-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const source = join(root, "v1");
  await bundle(source, "v1", "first");
  await prepareDefaultBundle(source, home);
  await writeFile(
    join(home, ".workspace-harness", "defaults", "pinned.json"),
    `${JSON.stringify({
      version: "v1",
      skills: [
        {
          id: "skill:review",
          name: "Review",
          description: "Review files",
          harnesses: ["omp", "codex", "claude"],
        },
      ],
      mcp: [
        {
          id: "mcp:first",
          name: "first",
          description: "Legacy fixture",
          harnesses: ["claude"],
        },
      ],
    })}\n`,
  );
  const prepared = await prepareDefaultBundle(source, home);
  assert.deepEqual(
    prepared.extensions.items.map(({ id, harnesses }) => ({ id, harnesses })),
    [
      { id: "skill:review", harnesses: ["omp"] },
      { id: "mcp:first", harnesses: ["omp"] },
    ],
  );
});

test("ignores MCP catalog entries that are not server definitions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-defaults-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "v1");
  await mkdir(join(source, "skills"), { recursive: true });
  await Promise.all([
    writeFile(
      join(source, "manifest.json"),
      `${JSON.stringify({
        version: "v1",
        skills: [],
        mcp: [
          { id: "mcp:PubMed", name: "PubMed", description: "Catalog entry" },
        ],
      })}\n`,
    ),
    writeFile(
      join(source, "mcp.json"),
      `${JSON.stringify([
        {
          id: "pubmed",
          name: "PubMed",
          description: "Package metadata, not an ACP server",
          entry: "server.mjs",
        },
      ])}\n`,
    ),
  ]);
  const prepared = await prepareDefaultBundle(source, join(root, "home"));
  assert.deepEqual(JSON.parse(await readFile(prepared.mcpFile, "utf8")), []);
  assert.equal(
    prepared.extensions.items.some(({ id }) => id === "mcp:PubMed"),
    false,
  );
});

test("installs and removes a bounded custom Skill ZIP in every OMP skill scope", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-custom-skill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "v1");
  await bundle(source, "v1", "fixture");
  const prepared = await prepareDefaultBundle(source, join(root, "home"));
  const zip = new JSZip();
  zip.file(
    "example/SKILL.md",
    "---\nname: example\ndescription: Example custom workflow\n---\n\nDo it.\n",
  );
  zip.file("example/scripts/run.sh", "#!/bin/sh\necho ok\n");
  const installed = await installCustomSkill(
    prepared,
    await zip.generateAsync({ type: "base64" }),
  );
  assert.deepEqual(
    installed.items.find(({ id }) => id === "custom:example"),
    {
      id: "custom:example",
      name: "example",
      kind: "skill",
      description: "Example custom workflow",
      harnesses: ["omp"],
      source: "custom",
      enabled: true,
    },
  );
  for (const path of [
    [".omp", "agent", "skills"],
    [".workspace-harness", "gateway-agent", "skills"],
  ])
    assert.match(
      await readFile(
        join(root, "home", ...path, "example", "SKILL.md"),
        "utf8",
      ),
      /Example custom workflow/,
    );
  const reloaded = await prepareDefaultBundle(source, join(root, "home"));
  assert.equal(
    reloaded.extensions.items.some(({ id }) => id === "custom:example"),
    true,
  );
  await removeCustomSkill(reloaded, "custom:example");
  await assert.rejects(
    stat(join(root, "home", ".omp", "agent", "skills", "example")),
    { code: "ENOENT" },
  );
});

test("rejects unsafe and malformed custom Skill ZIPs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-custom-skill-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "v1");
  await bundle(source, "v1", "fixture");
  const prepared = await prepareDefaultBundle(source, join(root, "home"));
  const missing = new JSZip();
  missing.file("README.md", "missing skill");
  await assert.rejects(
    installCustomSkill(
      prepared,
      await missing.generateAsync({ type: "base64" }),
    ),
    /root SKILL.md/,
  );
  const invalid = new JSZip();
  invalid.file("SKILL.md", "---\nname: Invalid Name\ndescription: no\n---\n");
  await assert.rejects(
    installCustomSkill(
      prepared,
      await invalid.generateAsync({ type: "base64" }),
    ),
  );
});

test("merges synchronized global MCP definitions with the pinned bundle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-mcp-sync-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "v1");
  await bundle(source, "v1", "fixture-command");
  const prepared = await prepareDefaultBundle(source, join(root, "home"));
  const zip = new JSZip();
  zip.file(
    "mcp.json",
    JSON.stringify({
      id: "pubmed",
      name: "PubMed",
      description: "Search PubMed",
      harnesses: ["omp"],
      entry: "server.mjs",
    }),
  );
  zip.file("server.mjs", "console.log('pubmed')\n");
  await configureGlobalMcps(prepared, [
    await zip.generateAsync({ type: "base64" }),
  ]);
  const entries = JSON.parse(await readFile(prepared.mcpFile, "utf8")) as {
    name: string;
  }[];
  assert.deepEqual(
    entries.map(({ name }) => name),
    ["fixture-command", "pubmed"],
  );
  await configureDefaultBundle(prepared, ["mcp:fixture-command"]);
  const kept = JSON.parse(await readFile(prepared.mcpFile, "utf8")) as {
    name: string;
  }[];
  assert.deepEqual(
    kept.map(({ name }) => name),
    ["fixture-command", "pubmed"],
  );
});

test("probes enabled managed MCP presets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-defaults-probe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "v1");
  const skill = join(source, "skills", "review");
  await mkdir(skill, { recursive: true });
  await Promise.all([
    writeFile(
      join(source, "manifest.json"),
      `${JSON.stringify({
        version: "v1",
        mcp: [{ id: "mcp:fixture", name: "fixture", description: "Fixture" }],
      })}\n`,
    ),
    writeFile(
      join(source, "mcp.json"),
      `${JSON.stringify([
        {
          name: "fixture",
          command: process.execPath,
          args: ["-e", "process.stdin.resume()"],
        },
      ])}\n`,
    ),
    writeFile(join(skill, "SKILL.md"), "---\ndescription: Fixture\n---\n"),
  ]);
  const prepared = await prepareDefaultBundle(source, join(root, "home"));
  const result = await testDefaultBundle(prepared, 1_000);
  assert.deepEqual(result, {
    ok: true,
    checked: 1,
    results: [{ id: "mcp:fixture", status: "connected", error: null }],
  });
});

test("previews, upgrades, and rolls back a managed bundle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-defaults-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const first = join(root, "v1");
  const second = join(root, "v2");
  await bundle(first, "v1", process.execPath);
  await bundle(second, "v2", process.execPath);
  const prepared = await prepareDefaultBundle(first, home);
  await configureDefaultBundle(prepared, ["skill:review"]);
  assert.equal(
    prepared.extensions.items.find(({ id }) => id !== "skill:review")?.enabled,
    false,
  );
  prepared.source = second;
  const preview = await defaultBundleUpgrade(prepared);
  assert.equal(preview.availableVersion, "v2");
  assert.equal(preview.changes.length, 0);
  const upgraded = await upgradeDefaultBundle(prepared);
  assert.equal(upgraded.currentVersion, "v2");
  assert.equal(upgraded.rollbackVersion, "v1");
  assert.equal(
    prepared.extensions.items.find(({ id }) => id !== "skill:review")?.enabled,
    false,
  );
  const rolledBack = await rollbackDefaultBundle(prepared);
  assert.equal(rolledBack.currentVersion, "v1");
  assert.equal(
    prepared.extensions.items.find(({ id }) => id !== "skill:review")?.enabled,
    false,
  );
  const reupgraded = await upgradeDefaultBundle(prepared);
  assert.equal(reupgraded.currentVersion, "v2");
});
