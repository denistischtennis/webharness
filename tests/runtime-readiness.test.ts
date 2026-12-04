import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceManager } from "../src/runtime/lifecycle.ts";

const workspaceId = "67d35b16-4f44-4972-9f5d-2b7a2fc19998";
const sessionId = "c263157a-acc5-4a8c-a018-fd13fcec6f57";

async function managerFor(status: string): Promise<{
  manager: WorkspaceManager;
  root: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "wh-readiness-"));
  const docker = join(root, "docker");
  const snapshot = {
    workspace: "workspace",
    status,
    turnId: status === "running" ? crypto.randomUUID() : null,
    entries: [],
    permission:
      status === "awaiting_permission"
        ? {
            id: crypto.randomUUID(),
            title: "Approval required",
            options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
          }
        : null,
    notice: null,
    capabilities: { steer: false },
    configOptions: [],
    commands: [],
  };
  await writeFile(
    docker,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "container" && args[1] === "ls") process.stdout.write("container-id\\n");
else if (args[0] === "container" && args[1] === "inspect") process.stdout.write(JSON.stringify([{ Id: "container-id", Config: { Labels: { "wh.managed": "true", "wh.workspace": ${JSON.stringify(workspaceId)}, "wh.harness": "omp", "wh.account": "00000000-0000-4000-8000-000000000001" } }, State: { Status: "running" } }]));
else if (args[0] === "exec") process.stdout.write(JSON.stringify({ status: 200, streamed: false, contentType: "application/json" }) + "\\n" + ${JSON.stringify(JSON.stringify(snapshot))});
else process.exitCode = 1;
`,
  );
  await chmod(docker, 0o700);
  return {
    root,
    manager: new WorkspaceManager({
      socketPath: join(root, "runtime.sock"),
      imageId: `sha256:${"0".repeat(64)}`,
      dockerBin: docker,
      network: { mode: "none" },
      shmMb: 1024,
      capAdd: ["ALL"],
      user: "0:0",
      securityOpts: ["no-new-privileges=true", "apparmor=unconfined"],
      devices: ["/dev/net/tun"],
      extraMounts: [],
      idleStopMs: 0,
      harnesses: new Map(),
      workspaceImages: new Map(),
      workspacePorts: new Map(),
      workspaceVpn: new Map(),
      vpnLanSubnets: "192.168.1.0/24",
      accounts: new Map([
        [workspaceId, "00000000-0000-4000-8000-000000000001"],
      ]),
      toolArchivesRoot: root,
    }),
  };
}

for (const status of ["ready", "running", "awaiting_permission"]) {
  test(`runner readiness accepts a valid ${status} session snapshot`, async (t) => {
    const { manager, root } = await managerFor(status);
    t.after(async () => {
      manager.close();
      await rm(root, { recursive: true, force: true });
    });
    await manager.waitUntilReady(workspaceId, sessionId);
  });
}
