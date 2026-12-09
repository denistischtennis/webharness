import { spawn } from "node:child_process";
import {
  type HarnessSetting,
  type HarnessSettingInput,
  type HarnessSettingsResponse,
  reasoningEffortValues,
  type SettingValue,
} from "../shared/settings.ts";

const definitions = [
  {
    id: "approval-mode",
    key: "tools.approvalMode",
    group: "Tool Safety & Approvals",
    label: "Approval Mode",
    description: "Choose when OMP asks before tool calls.",
    scope: "global",
    type: "select",
    options: [
      ["always-ask", "Always ask"],
      ["always-ask-cached", "Ask and remember"],
      ["write", "Approve workspace writes"],
      ["yolo", "Auto approve (YOLO)"],
    ],
  },
  {
    id: "bash-override",
    key: "tools.approval",
    group: "Tool Safety & Approvals",
    label: "Bash Override",
    description: "Override the default approval policy for terminal commands.",
    scope: "harness",
    type: "select",
    options: [
      ["default", "Use approval mode"],
      ["allow", "Always allow"],
      ["prompt", "Always ask"],
      ["deny", "Always deny"],
    ],
  },
  {
    id: "reasoning",
    key: "defaultThinkingLevel",
    group: "AI Model Defaults",
    label: "Reasoning",
    description:
      "Default effort level for thinking-capable models. A model without it uses the closest supported level.",
    scope: "global",
    type: "select",
    options: reasoningEffortValues.map((value) => [
      value,
      value === "off" ? "Off" : value,
    ]),
  },
  {
    id: "compaction-enabled",
    key: "compaction.enabled",
    group: "Context Compaction",
    label: "Automatic Compaction",
    description: "Compact context before the model context limit is hit.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "compaction-auto-continue",
    key: "compaction.autoContinue",
    group: "Context Compaction",
    label: "Continue After Compaction",
    description: "Resume task execution after compaction completes.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "compaction-method-order",
    key: "compaction.methodOrder",
    group: "Context Compaction",
    label: "Compaction Method Order",
    description: "Preferred fallback order for automatic context maintenance.",
    scope: "harness",
    type: "ordered",
    options: [
      ["remote", "Server compaction"],
      ["snapcompact", "Snapcompact"],
      ["handoff", "Handoff"],
      ["shake", "Shake"],
      ["soft", "Soft compaction"],
    ],
  },
  {
    id: "compaction-mid-turn",
    key: "compaction.midTurnEnabled",
    group: "Context Compaction",
    label: "Compact Mid-Turn",
    description: "Check context limits between tool execution steps.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "memory-backend",
    key: "memory.backend",
    group: "Memory & Auto-Learn",
    label: "Memory Backend",
    description: "Where durable knowledge is stored across sessions.",
    scope: "harness",
    type: "select",
    options: [
      ["off", "Off"],
      ["local", "Local summary"],
      ["mnemopi", "Mnemopi SQLite"],
      ["hindsight", "Hindsight"],
      ["sharpshooter", "Sharpshooter"],
    ],
  },
  {
    id: "autolearn-enabled",
    key: "autolearn.enabled",
    group: "Memory & Auto-Learn",
    label: "Enable Auto-Learn",
    description: "Capture reusable lessons after completed runs.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "autolearn-private-turn",
    key: "autolearn.autoContinue",
    group: "Memory & Auto-Learn",
    label: "Private Capture Turn",
    description: "Run a private lesson-capture turn at completion.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "retry-enabled",
    key: "retry.enabled",
    group: "Automatic Retry",
    label: "Automatic Retry",
    description: "Retry failed turns automatically.",
    scope: "global",
    type: "boolean",
  },
  {
    id: "retry-max-attempts",
    key: "retry.maxRetries",
    group: "Automatic Retry",
    label: "Max Attempts",
    description: "Retry limit before giving up.",
    scope: "global",
    type: "number",
    min: 0,
    max: 20,
    step: 1,
  },
  {
    id: "retry-model-fallback",
    key: "retry.modelFallback",
    group: "Automatic Retry",
    label: "Model Fallback",
    description:
      "Fall back to configured alternative models when retries exhaust.",
    scope: "global",
    type: "boolean",
  },
] as const;

type Definition = (typeof definitions)[number];
const byId = new Map<string, Definition>(
  definitions.map((definition) => [definition.id, definition]),
);

type OmpSetting = { value?: unknown };

function runOmp(
  command: string,
  args: readonly string[],
  agentDir: string | undefined,
): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(command, [...args], {
    env: agentDir
      ? { ...process.env, PI_CODING_AGENT_DIR: agentDir }
      : process.env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 10_000);
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 512 * 1024) child.kill("SIGKILL");
    else chunks.push(chunk);
  });
  child.once("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once("close", (code) => {
    clearTimeout(timer);
    if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
    else
      reject(
        new Error(
          timedOut
            ? "OMP settings command timed out."
            : "OMP settings command failed.",
        ),
      );
  });
  return promise;
}

function valueFrom(
  definition: Definition,
  settings: Record<string, OmpSetting>,
): SettingValue {
  const result = settings[definition.key];
  if (definition.id === "bash-override") {
    const policy = result?.value;
    if (!policy || typeof policy !== "object" || Array.isArray(policy))
      return "default";
    const value = (policy as Record<string, unknown>).bash;
    return value === "allow" || value === "prompt" || value === "deny"
      ? value
      : "default";
  }
  const value = result?.value;
  if (
    typeof value === "boolean" ||
    typeof value === "string" ||
    typeof value === "number" ||
    (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
  )
    return value;
  throw new Error("OMP returned an invalid setting value.");
}

function present(definition: Definition, value: SettingValue): HarnessSetting {
  const base = {
    id: definition.id,
    label: definition.label,
    description: definition.description,
    scope: definition.scope,
  };
  if (definition.type === "boolean") {
    if (typeof value !== "boolean") throw new Error("Invalid boolean setting.");
    return { ...base, type: "boolean", value };
  }
  if (definition.type === "number") {
    if (typeof value !== "number") throw new Error("Invalid number setting.");
    return {
      ...base,
      type: "number",
      value,
      min: definition.min,
      max: definition.max,
      step: definition.step,
    };
  }
  const options = definition.options.map(([entry, label]) => ({
    value: entry,
    label,
  }));
  if (definition.type === "ordered") {
    if (!Array.isArray(value)) throw new Error("Invalid ordered setting.");
    return { ...base, type: "ordered", value, options };
  }
  if (typeof value !== "string") throw new Error("Invalid select setting.");
  return { ...base, type: "select", value, options };
}

export async function readHarnessSettings(
  command: string,
  agentDir?: string,
): Promise<HarnessSettingsResponse> {
  const settings = JSON.parse(
    await runOmp(command, ["config", "list", "--json"], agentDir),
  ) as Record<string, OmpSetting>;
  const controls = definitions.map((definition) => ({
    group: definition.group,
    setting: present(definition, valueFrom(definition, settings)),
  }));
  const groups: HarnessSettingsResponse["groups"] = [];
  for (const { group, setting } of controls) {
    let current = groups.find(({ id }) => id === group);
    if (!current) {
      current = { id: group, label: group, settings: [] };
      groups.push(current);
    }
    current.settings.push(setting);
  }
  return { groups };
}

function accepts(definition: Definition, value: SettingValue): boolean {
  if (definition.type === "boolean") return typeof value === "boolean";
  if (definition.type === "number")
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= definition.min &&
      value <= definition.max
    );
  if (definition.type === "ordered") {
    if (!Array.isArray(value) || value.length !== definition.options.length)
      return false;
    const allowed = new Set<string>(definition.options.map(([entry]) => entry));
    return (
      new Set(value).size === value.length &&
      value.every((entry) => allowed.has(entry))
    );
  }
  return (
    typeof value === "string" &&
    definition.options.some(([entry]) => entry === value)
  );
}

export async function writeHarnessSetting(
  input: HarnessSettingInput,
  command: string,
  agentDir?: string,
): Promise<boolean> {
  const definition = byId.get(input.id);
  if (!definition || !accepts(definition, input.value)) return false;
  let value: unknown = input.value;
  if (definition.id === "bash-override") {
    const current = JSON.parse(
      await runOmp(
        command,
        ["config", "get", definition.key, "--json"],
        agentDir,
      ),
    ) as OmpSetting;
    const policy =
      current.value &&
      typeof current.value === "object" &&
      !Array.isArray(current.value)
        ? { ...(current.value as Record<string, unknown>) }
        : {};
    if (input.value === "default") delete policy.bash;
    else policy.bash = input.value;
    value = policy;
  }
  await runOmp(
    command,
    ["config", "set", definition.key, JSON.stringify(value)],
    agentDir,
  );
  return true;
}
