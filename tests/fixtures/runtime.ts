import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sessionSnapshot } from "../../src/shared/session.ts";
import { testProvider } from "./provider.ts";

const runnerEntry = fileURLToPath(
  new URL("../../src/runner/main.ts", import.meta.url),
);
const apiEntry = fileURLToPath(
  new URL("../../src/server/api.ts", import.meta.url),
);

async function stop(child: ChildProcess | undefined) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(deadline);
  }
}

export async function createRuntime(
  options: {
    fixtureAgent?: boolean;
    fixtureToolDelayMs?: number;
    turnStallMs?: number;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "wh-"));
  const workspace = join(root, "fixture-project");
  const agent = join(root, "agent");
  const provider = await testProvider();
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const { port } = portProbe.address() as AddressInfo;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  const url = `http://127.0.0.1:${port}`;
  const fixtureMcp = fileURLToPath(new URL("./mcp.ts", import.meta.url));
  const fixtureAgent = fileURLToPath(
    new URL("./acp-agent.ts", import.meta.url),
  );
  await mkdir(workspace);
  await mkdir(agent);
  await writeFile(
    join(agent, "models.yml"),
    `providers:\n  fixture:\n    baseUrl: ${provider.url}\n    api: openai-completions\n    auth: none\n    models:\n      - id: test\n`,
  );
  await writeFile(
    join(agent, "config.yml"),
    "modelRoles:\n  default: fixture/test\ntools:\n  commands: false\n",
  );
  const mcpFile = join(root, "mcp.json");
  await writeFile(
    mcpFile,
    JSON.stringify([
      { name: "fixture", command: process.execPath, args: [fixtureMcp] },
    ]),
  );

  const env = {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: root,
    CI: "1",
    WH_STATE_DIR: join(root, "state"),
    WH_AGENT_DIR: agent,
    WH_WORKSPACE: workspace,
    WH_OMP_BIN: options.fixtureAgent ? fixtureAgent : process.env.WH_OMP_BIN,
    WH_API_PORT: `${port}`,
    WH_MCP_FILE: mcpFile,
    WH_FIXTURE_TOOL_DELAY_MS: `${options.fixtureToolDelayMs ?? 75}`,
    ...(options.turnStallMs
      ? { WH_TURN_STALL_MS: `${options.turnStallMs}` }
      : {}),
  };
  let api: ChildProcess | undefined;
  let runner: ChildProcess | undefined;
  let output = "";
  async function launch(entry: string, marker: string) {
    const child = spawn(process.execPath, [entry], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const wait = Promise.withResolvers<void>();
    const timeout = setTimeout(
      () => wait.reject(new Error(`Timed out starting ${entry}\n${output}`)),
      10_000,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) wait.resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once("error", wait.reject);
    child.once("exit", (code) =>
      wait.reject(new Error(`${entry} exited: ${code}\n${output}`)),
    );
    try {
      await wait.promise;
    } catch (error) {
      await stop(child);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
    return child;
  }

  const snapshot = async () =>
    sessionSnapshot.parse(await (await fetch(`${url}/api/session`)).json());
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      const state = await snapshot();
      if (state.status === "ready") return;
      if (state.notice && !state.notice.startsWith("Connecting"))
        throw new Error(`${state.notice}\n${output}`);
      await delay(100);
    }
    throw new Error(`omp never became ready\n${output}`);
  };
  const close = async () => {
    await Promise.all([stop(api), stop(runner)]);
    provider.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    runner = await launch(runnerEntry, "private socket.");
    api = await launch(apiEntry, "Workspace API listening");
    await ready();
  } catch (error) {
    await close();
    throw error;
  }

  return {
    url,
    workspace,
    snapshot,
    close,
    async restartApi() {
      await stop(api);
      output = "";
      api = await launch(apiEntry, "Workspace API listening");
    },
    async restartRunner() {
      await stop(runner);
      output = "";
      runner = await launch(runnerEntry, "private socket.");
      await ready();
    },
    action(method: string, body: object, origin = url) {
      return fetch(`${url}/api/${method}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  };
}
