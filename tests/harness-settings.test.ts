import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  readHarnessSettings,
  writeHarnessSetting,
} from "../src/runner/harness-settings.ts";

const command = fileURLToPath(
  new URL("./fixtures/omp-config.ts", import.meta.url),
);
const initial = {
  "tools.approvalMode": "write",
  "tools.approval": { edit: "allow" },
  defaultThinkingLevel: "xhigh",
  "compaction.enabled": true,
  "compaction.autoContinue": true,
  "compaction.methodOrder": [
    "remote",
    "snapcompact",
    "handoff",
    "shake",
    "soft",
  ],
  "compaction.midTurnEnabled": true,
  "memory.backend": "mnemopi",
  "autolearn.enabled": true,
  "autolearn.autoContinue": false,
  "retry.enabled": true,
  "retry.maxRetries": 2,
  "retry.modelFallback": true,
};

test("OMP adapter exposes only declared settings and preserves unrelated tool policy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-harness-settings-"));
  const file = join(root, "settings.json");
  await writeFile(file, JSON.stringify(initial));
  const previous = process.env.OMP_CONFIG_FIXTURE;
  process.env.OMP_CONFIG_FIXTURE = file;
  t.after(async () => {
    if (previous === undefined) delete process.env.OMP_CONFIG_FIXTURE;
    else process.env.OMP_CONFIG_FIXTURE = previous;
    await rm(root, { recursive: true, force: true });
  });

  const settings = await readHarnessSettings(command);
  assert.deepEqual(
    settings.groups.map(({ label }) => label),
    [
      "Tool Safety & Approvals",
      "Reasoning Defaults",
      "Context Compaction",
      "Memory & Auto-Learn",
      "Automatic Retry",
    ],
  );
  assert.equal(
    settings.groups
      .flatMap(({ settings }) => settings)
      .find(({ id }) => id === "reasoning")?.value,
    "xhigh",
  );
  assert.equal(
    await writeHarnessSetting(
      { id: "bash-override", value: "prompt" },
      command,
    ),
    false,
  );
  assert.equal(
    await writeHarnessSetting(
      { id: "memory-backend", value: "local" },
      command,
    ),
    true,
  );
  assert.equal(
    await writeHarnessSetting({ id: "retry-max-attempts", value: 21 }, command),
    false,
  );
  assert.equal(
    await writeHarnessSetting({ id: "unknown", value: true }, command),
    false,
  );
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved["memory.backend"], "local");
  assert.deepEqual(saved["tools.approval"], { edit: "allow" });
});
