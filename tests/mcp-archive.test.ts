import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  archiveMcpDirectory,
  inspectMcpArchive,
} from "../src/shared/mcp-archive.ts";

test("normalizes archived MCP metadata that names removed harnesses", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-mcp-archive-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "mcp.json"),
    `${JSON.stringify({
      id: "legacy",
      name: "Legacy",
      description: "Preloaded before harness removal",
      harnesses: ["omp", "claude"],
      entry: "server.mjs",
    })}\n`,
  );
  await writeFile(join(root, "server.mjs"), "");
  const { metadata } = await inspectMcpArchive(await archiveMcpDirectory(root));
  assert.deepEqual(metadata.harnesses, ["omp"]);
});
