import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { HarnessId } from "../shared/harness.ts";
import { terminalId } from "../shared/terminal.ts";
import type { DefaultBundle } from "./defaults.ts";
import type { PreparedHarness } from "./harness-registry.ts";
import type { HarnessSession } from "./harness-session.ts";
import type { TerminalManager } from "./terminals.ts";

export const sendError = (error: string) => ({ error });

export const sessionParams = z.object({ sessionId: z.uuid() });
export const terminalParams = z.object({ terminalId });

const pair = z.object({ name: z.string().min(1), value: z.string() });
const remote = z.object({
  type: z.enum(["http", "sse"]),
  name: z.string().min(1),
  url: z.url({ protocol: /^https?$/ }),
  headers: z.array(pair).default([]),
});
export const mcpConfig = z.array(
  z.union([
    remote,
    z.object({
      name: z.string().min(1),
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      env: z.array(pair).default([]),
    }),
  ]),
);
export type McpServerConfig = z.infer<typeof mcpConfig>[number];

/** Everything route registrations need from the runner bootstrap in main.ts. */
export interface RunnerContext {
  app: FastifyInstance;
  cwd: string;
  stateDir: string;
  workspaceKey: string;
  sessions: Map<string, HarnessSession>;
  sessionFor: (id: string) => Promise<HarnessSession>;
  folderFileFor: (id: string) => string;
  terminals: TerminalManager;
  defaults: DefaultBundle | undefined;
  harness: HarnessId;
  preparedHarness: PreparedHarness;
  mcpServers: McpServerConfig[];
}
