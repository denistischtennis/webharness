import assert from "node:assert/strict";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { configureGlobalTools } from "../src/runner/tools.ts";
import { GlobalTools } from "../src/server/global-tools.ts";
import { inspectToolArchive } from "../src/shared/tool-package.ts";

const metadata = {
  id: "fixture",
  name: "Fixture Tool",
  description: "Fixture executable",
  version: "1.0.0",
  commands: [{ name: "fixture", path: "bin/fixture" }],
};

async function source(root: string) {
  const directory = join(root, "fixture");
  await mkdir(join(directory, "bin"), { recursive: true });
  await writeFile(join(directory, "tool.json"), JSON.stringify(metadata));
  await writeFile(
    join(directory, "bin", "fixture"),
    "#!/bin/sh\necho fixture\n",
  );
}

async function optionalSource(root: string) {
  const directory = join(root, "optional");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "tool.json"),
    JSON.stringify({
      ...metadata,
      id: "optional",
      name: "Optional Tool",
      commands: [{ name: "optional", path: "bin/optional" }],
    }),
  );
  await writeFile(
    join(directory, "preload.json"),
    JSON.stringify({
      optional: true,
      requiredFiles: ["payload/private-installer.run"],
    }),
  );
}

async function archive(
  value = metadata,
  extra: Record<string, string> = {
    "bin/fixture": "#!/bin/sh\necho fixture\n",
  },
) {
  const zip = new JSZip();
  zip.file("tool.json", JSON.stringify(value));
  for (const [path, content] of Object.entries(extra)) zip.file(path, content);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("validates Tool ZIP manifests and command paths", async () => {
  const parsed = await inspectToolArchive(await archive());
  assert.equal(parsed.metadata.id, "fixture");
  await assert.rejects(
    inspectToolArchive(await archive(metadata, {})),
    /command file does not exist/,
  );
  await assert.rejects(
    inspectToolArchive(
      await archive({
        ...metadata,
        commands: [{ name: "fixture", path: "../x" }],
      }),
    ),
  );
});

test("preloads image Tools and installs removable custom ZIPs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = join(root, "packages");
  await source(packages);
  await optionalSource(packages);
  const storeRoot = join(root, "state");
  const store = new GlobalTools(storeRoot, packages);
  const [first, concurrent] = await Promise.all([
    store.read("account", 2),
    store.read("account", 2),
  ]);
  assert.deepEqual(concurrent, first);
  assert.deepEqual(first, {
    workspaceCount: 2,
    items: [
      {
        id: "fixture",
        name: "Fixture Tool",
        description: "Fixture executable",
        version: "1.0.0",
        commands: ["fixture"],
        preloaded: true,
        enabled: true,
      },
    ],
  });
  const custom = {
    ...metadata,
    id: "custom",
    name: "Custom Tool",
    commands: [{ name: "custom", path: "bin/custom" }],
  };
  await store.install(
    "account",
    await archive(custom, { "bin/custom": "#!/bin/sh\necho custom\n" }),
  );
  const downloaded = await store.download("account", "custom");
  assert.ok(downloaded);
  assert.ok((await JSZip.loadAsync(downloaded)).file("tool.json"));
  const preloaded = await store.download("account", "fixture");
  assert.ok(preloaded);
  assert.ok((await JSZip.loadAsync(preloaded)).file("tool.json"));
  assert.equal((await store.enabledPackages("account")).length, 2);
  assert.equal(await store.remove("account", "custom"), true);
  assert.equal(
    (await store.read("account", 0)).items.some(({ id }) => id === "custom"),
    false,
  );
});

test("extracts Tool ZIPs, runs setup once, and links commands", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-runner-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const archives = "/opt/workspace-harness/tool-archives";
  await mkdir(archives, { recursive: true });
  const custom = {
    ...metadata,
    id: "setup-tool",
    name: "Setup Tool",
    setup: "setup.sh",
    commands: [{ name: "setup-tool", path: "bin/setup-tool" }],
  };
  const bytes = await archive(custom, {
    "setup.sh":
      "#!/bin/sh\nmkdir -p bin\nprintf '#!/bin/sh\\n' > bin/setup-tool\n",
  });
  const archiveFile = join(archives, "setup-tool.zip");
  await writeFile(archiveFile, bytes);
  t.after(() => rm(archiveFile, { force: true }));
  await configureGlobalTools(state, [custom]);
  assert.match(await readlink(join(state, "bin", "setup-tool")), /setup-tool/);
});
