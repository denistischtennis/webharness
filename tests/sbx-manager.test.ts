import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type SbxConfig, SbxWorkspaceManager } from "../src/runtime/sbx.ts";
import { workspaceRegistrationInput } from "../src/shared/runtime.ts";

const templateDigest = `sha256:${"d".repeat(64)}`;

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "wh-sbx-"));
  const state = join(root, "state");
  const fake = join(root, "fake-sbx.mjs");
  const busyFile = join(root, "runner-busy");
  await writeFile(
    fake,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
const stateFile = ${JSON.stringify(join(state, "sandboxes.json"))};
const policyFile = ${JSON.stringify(join(state, "policy.json"))};
const busyFile = ${JSON.stringify(busyFile)};
mkdirSync(dirname(stateFile), { recursive: true });
const readJson = (file, fallback) => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; }
};
const sandboxes = () => readJson(stateFile, {});
const save = (value) => writeFileSync(stateFile, JSON.stringify(value));
const args = process.argv.slice(2);
const out = (value) => process.stdout.write(JSON.stringify(value));
const ruleFor = (name) => (readJson(policyFile, [])).filter((rule) => rule.applies_to === "sandbox:" + name);
if (args[0] === "--version") process.stdout.write("sbx fake\\n");
else if (args[0] === "template" && args[1] === "ls") {
  out([{ repository: "workspace-harness-sbx", tag: "local", digest: ${JSON.stringify(templateDigest)} }]);
} else if (args[0] === "policy" && args[1] === "ls") {
  out({ rules: [
    { id: "deny-all", decision: "deny", applies_to: "all", resource_type: "network", resources: ["**"] },
    ...readJson(policyFile, []),
  ] });
} else if (args[0] === "policy" && args[1] === "allow") {
  const name = args[args.indexOf("--sandbox") + 1];
  const targets = args[args.length - 1].split(",");
  const rules = readJson(policyFile, []).filter((rule) => rule.applies_to !== "sandbox:" + name);
  rules.push({
    id: "allow-" + name,
    decision: "allow",
    applies_to: "sandbox:" + name,
    resource_type: "network",
    resources: targets,
    actions: ["net:connect:tcp", "net:connect:udp"],
  });
  writeFileSync(policyFile, JSON.stringify(rules));
} else if (args[0] === "policy" && args[1] === "rm") {
  const name = args[args.indexOf("--sandbox") + 1];
  const id = args[args.indexOf("--id") + 1];
  writeFileSync(policyFile, JSON.stringify(readJson(policyFile, []).filter((rule) => rule.applies_to !== "sandbox:" + name || rule.id !== id)));
} else if (args[0] === "inspect") {
  const entry = sandboxes()[args[1]];
  if (!entry) process.exit(1);
  out({ name: args[1], state: entry.state, image: "workspace-harness-sbx:local", image_digest: ${JSON.stringify(templateDigest)} });
} else if (args[0] === "create") {
  const name = args[args.indexOf("--name") + 1];
  const current = sandboxes();
  current[name] = { state: "running", detached: true, published: [] };
  save(current);
} else if (args[0] === "ls") {
  out(Object.entries(sandboxes()).map(([name, entry]) => ({ name, detached: entry.detached })));
} else if (args[0] === "run") {
  const name = args[args.indexOf("--name") + 1];
  const current = sandboxes();
  if (!current[name]) current[name] = { published: [] };
  current[name].state = "running";
  current[name].detached = true;
  save(current);
} else if (args[0] === "stop") {
  const current = sandboxes();
  if (current[args[1]]) current[args[1]].state = "stopped", current[args[1]].detached = false;
  save(current);
} else if (args[0] === "rm") {
  const current = sandboxes();
  delete current[args[args.length - 1]];
  save(current);
} else if (args[0] === "port") {
  const name = args[2];
  const current = sandboxes();
  const entry = current[name];
  if (!entry) process.exit(1);
  if (args[1] === "ls") out(entry.published ?? []);
  else if (args[1] === "publish") {
    const [address, host, sandbox, protocol = "tcp"] = args[3].split(/[:/]/);
    entry.published.push({ host_ip: address ?? "0.0.0.0", host_port: Number(host), sandbox_port: Number(sandbox), protocol });
    save(current);
  } else if (args[1] === "unpublish") {
    entry.published = (entry.published ?? []).filter((port) => !args[3].endsWith(port.host_port + ":" + port.sandbox_port + "/" + port.protocol));
    save(current);
  }
} else if (args[0] === "exec") {
  const joined = args.join(" ");
  try { appendFileSync(${JSON.stringify(join(state, "execs.log"))}, joined + "\\n"); } catch {}
  if (joined.includes("/api/busy")) {
    let busy = false;
    try {
      const mode = readFileSync(busyFile, "utf8").trim();
      if (mode === "flip") {
        let count = 0;
        try { count = Number(readFileSync(busyFile + ".count", "utf8")); } catch {}
        count += 1;
        writeFileSync(busyFile + ".count", String(count));
        busy = count > 1;
      } else {
        busy = mode !== "";
      }
    } catch {}
    process.stdout.write(JSON.stringify({ busy }));
  } else if (!joined.includes("/api/diagnostic")) {
    // Shell setup, VPN probes, and tool copies are no-ops in this fixture.
  }
} else if (args[0] === "cp") {
  // No filesystem is mounted in the fixture.
} else process.exit(2);
`,
    "utf8",
  );
  await chmod(fake, 0o755);
  return { root, state, fake, busyFile };
}

function config(fake: string, idleStopMs = 0): SbxConfig {
  return {
    socketPath: "/tmp/unused-runtime.sock",
    sbxBin: fake,
    template: "workspace-harness-sbx:local",
    defaultBundle: "/opt/workspace-harness/defaults/v2",
    cpus: 2,
    memory: "1g",
    vpnDns: "10.98.0.1",
    baseDns: "1.1.1.1",
    idleStopMs,
    harnesses: new Map(),
    accounts: new Map(),
    workspacePorts: new Map(),
    workspaceVpn: new Map(),
  };
}

test("sbx manager starts, publishes ports, stops, and removes a workspace", async (t) => {
  const fixture = await createFixture();
  const manager = new SbxWorkspaceManager(config(fixture.fake));
  t.after(async () => {
    manager.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  await manager.verify();
  const id = randomUUID();
  await manager.register(
    workspaceRegistrationInput.parse({
      id,
      accountId: randomUUID(),
      harness: "omp",
      autoStop: true,
      ports: ["8080:80", "5353:53/udp"],
      vpnEnabled: false,
      vpnConfig: "",
      vpnAuth: "",
    }),
  );
  assert.equal(await manager.status(id), "stopped");
  assert.equal(await manager.start(id), "running");
  const started = JSON.parse(
    await readFile(join(fixture.state, "sandboxes.json"), "utf8"),
  ) as Record<string, { published: unknown[] }>;
  assert.deepEqual(started[`wh-${id}`]?.published, [
    { host_ip: "0.0.0.0", host_port: 8080, sandbox_port: 80, protocol: "tcp" },
    {
      host_ip: "0.0.0.0",
      host_port: 5353,
      sandbox_port: 53,
      protocol: "udp",
    },
  ]);
  assert.deepEqual(await manager.diagnostic(id), {
    status: "running",
    runner: "ok",
    image: "workspace-harness-sbx:local",
    baseImage: templateDigest,
    harness: "omp",
  });
  assert.equal(await manager.stop(id), "stopped");
  assert.equal(await manager.status(id), "stopped");
  await manager.delete(id);
  const remaining = JSON.parse(
    await readFile(join(fixture.state, "sandboxes.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(remaining[`wh-${id}`], undefined);
});

test("kill switch without a profile blocks egress and can be disabled", async (t) => {
  const fixture = await createFixture();
  const manager = new SbxWorkspaceManager(config(fixture.fake));
  t.after(async () => {
    manager.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  await manager.verify();
  const id = randomUUID();
  const register = (enabled: boolean) =>
    manager.register(
      workspaceRegistrationInput.parse({
        id,
        accountId: randomUUID(),
        harness: "omp",
        autoStop: true,
        ports: [],
        vpnEnabled: enabled,
        vpnConfig: "",
        vpnAuth: "",
      }),
    );
  const scopedRules = async () => {
    let rules: {
      applies_to?: string;
      decision?: string;
      resources?: string[];
    }[] = [];
    try {
      rules = JSON.parse(
        await readFile(join(fixture.state, "policy.json"), "utf8"),
      ) as typeof rules;
    } catch {}
    return rules.filter(
      (rule) =>
        rule.applies_to === `sandbox:wh-${id}` && rule.decision === "allow",
    );
  };

  await register(true);
  await manager.start(id);
  assert.deepEqual(await scopedRules(), []);

  await manager.stop(id);
  await register(false);
  await manager.start(id);
  assert.deepEqual(
    (await scopedRules()).map(({ resources }) => resources),
    [["**"]],
  );
  const execs = await readFile(join(fixture.state, "execs.log"), "utf8");
  assert.match(
    execs,
    /printf 'nameserver %s\n' '1\.1\.1\.1' > \/etc\/resolv\.conf/,
  );

  await manager.stop(id);
  await register(true);
  await manager.start(id);
  assert.deepEqual(await scopedRules(), []);
  await manager.delete(id);
});

test("a VPN profile allows every destination through the tunnel", async (t) => {
  const fixture = await createFixture();
  const manager = new SbxWorkspaceManager(config(fixture.fake));
  t.after(async () => {
    manager.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  await manager.verify();
  const id = randomUUID();
  await manager.register(
    workspaceRegistrationInput.parse({
      id,
      accountId: randomUUID(),
      harness: "omp",
      autoStop: true,
      ports: [],
      vpnEnabled: true,
      vpnConfig: "client\nremote 203.0.113.9 1194 tcp\n",
      vpnAuth: "user\npass\n",
    }),
  );
  await manager.start(id);
  let rules: {
    applies_to?: string;
    decision?: string;
    resources?: string[];
  }[] = [];
  try {
    rules = JSON.parse(
      await readFile(join(fixture.state, "policy.json"), "utf8"),
    ) as typeof rules;
  } catch {}
  assert.deepEqual(
    rules
      .filter(
        (rule) =>
          rule.applies_to === `sandbox:wh-${id}` && rule.decision === "allow",
      )
      .map(({ resources }) => resources),
    [["**"]],
  );
  await manager.delete(id);
});

test("idle sweep does not stop a busy runner and stops an idle one", async (t) => {
  const fixture = await createFixture();
  let now = Date.now();
  const realNow = Date.now;
  Date.now = () => now;
  t.after(async () => {
    Date.now = realNow;
    manager.close();
    await rm(fixture.root, { recursive: true, force: true });
  });
  const manager = new SbxWorkspaceManager(config(fixture.fake, 10));
  const id = randomUUID();
  await manager.register(
    workspaceRegistrationInput.parse({
      id,
      accountId: randomUUID(),
      harness: "omp",
      autoStop: true,
      ports: [],
      vpnEnabled: false,
      vpnConfig: "",
      vpnAuth: "",
    }),
  );
  await manager.start(id);
  // The first busy probe reports idle, but the runner becomes busy before the
  // lock is acquired. The sweep must re-probe and leave it running.
  await writeFile(fixture.busyFile, "flip");
  await writeFile(`${fixture.busyFile}.count`, "0");
  now += 100;
  assert.deepEqual(await manager.sweepIdle(), []);
  assert.equal(await manager.status(id), "running");
  await rm(fixture.busyFile, { force: true });
  now += 100;
  assert.deepEqual(await manager.sweepIdle(), [id]);
  assert.equal(await manager.status(id), "stopped");
});
