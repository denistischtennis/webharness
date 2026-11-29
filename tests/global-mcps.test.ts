import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { GlobalMcps } from "../src/server/global-mcps.ts";

async function source(root: string) {
  const directory = join(root, "pubmed");
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(
      join(directory, "mcp.json"),
      `${JSON.stringify({
        id: "pubmed",
        name: "PubMed",
        description: "Search PubMed",
        harnesses: ["omp", "claude"],
        entry: "server.mjs",
      })}\n`,
    ),
    writeFile(join(directory, "server.mjs"), "console.log('pubmed')\n"),
  ]);
}

test("preloads PubMed as an MCP ZIP and persists selection", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-mcps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = join(root, "packages");
  await source(packages);
  const store = new GlobalMcps(join(root, "state"), packages);
  assert.deepEqual(await store.read("account", 2), {
    workspaceCount: 2,
    items: [
      {
        id: "pubmed",
        name: "PubMed",
        description: "Search PubMed",
        harnesses: ["omp", "claude"],
        preloaded: true,
        enabled: true,
      },
    ],
  });
  const enabled = await store.enabledPackages("account");
  assert.equal(enabled.length, 1);
  const archive = await JSZip.loadAsync(
    Buffer.from(enabled[0]?.archive ?? "", "base64"),
  );
  assert.ok(archive.file("mcp.json"));
  assert.ok(archive.file("server.mjs"));
  await store.write("account", []);
  assert.deepEqual(await store.enabledPackages("account"), []);
  const reloaded = new GlobalMcps(join(root, "state"), packages);
  assert.equal((await reloaded.read("account", 3)).items[0]?.enabled, false);
  await assert.rejects(
    store.write("account", ["unknown"]),
    /Unknown global MCP/,
  );
});

test("installs and removes custom global MCP ZIPs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-global-mcps-custom-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = join(root, "packages");
  await source(packages);
  const zip = new JSZip();
  zip.file(
    "custom/mcp.json",
    JSON.stringify({
      id: "custom",
      name: "Custom MCP",
      description: "Fixture",
      harnesses: ["omp", "claude"],
      entry: "server.mjs",
    }),
  );
  zip.file("custom/server.mjs", "console.log('custom')\n");
  const store = new GlobalMcps(join(root, "state"), packages);
  await store.install("account", await zip.generateAsync({ type: "base64" }));
  const downloaded = await store.download("account", "custom");
  assert.ok(downloaded);
  assert.ok((await JSZip.loadAsync(downloaded)).file("custom/mcp.json"));
  assert.equal(
    (await store.read("account", 1)).items.find(({ id }) => id === "custom")
      ?.preloaded,
    false,
  );
  assert.equal((await store.enabledPackages("account")).length, 2);
  assert.equal(await store.remove("account", "custom"), true);
  assert.equal(
    (await store.read("account", 1)).items.some(({ id }) => id === "custom"),
    false,
  );
});
