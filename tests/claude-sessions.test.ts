import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  CanUseTool,
  Options,
  SDKMessage,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeNative, ClaudeQuery } from "../src/runner/claude-native.ts";
import { ClaudeSession } from "../src/runner/claude-session.ts";

const nativeSessionId = "11111111-1111-4111-8111-111111111111";

type Turn = {
  prompt: Promise<SDKUserMessage>;
  options: Options;
  interrupt: () => void;
};

class FixtureQuery implements ClaudeQuery {
  readonly #messages: Promise<SDKMessage[]>;
  readonly #interrupt: () => void;

  constructor(messages: Promise<SDKMessage[]>, interrupt: () => void) {
    this.#messages = messages;
    this.#interrupt = interrupt;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    for (const message of await this.#messages) yield message;
  }

  async interrupt(): Promise<void> {
    this.#interrupt();
  }

  close(): void {}
}

class FixtureNative implements ClaudeNative {
  readonly turns: Turn[] = [];
  readonly messages: SessionMessage[] = [];
  deleted: string | null = null;
  interrupted = false;
  waitForPermission = false;

  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): ClaudeQuery {
    const received = Promise.withResolvers<SDKUserMessage>();
    void (async () => {
      for await (const message of prompt) {
        received.resolve(message);
        break;
      }
    })();
    const interrupt = () => {
      this.interrupted = true;
    };
    this.turns.push({
      prompt: received.promise,
      options,
      interrupt,
    });
    return new FixtureQuery(this.stream(received.promise, options), interrupt);
  }

  async lastPrompt(): Promise<SDKUserMessage> {
    const turn = this.turns.at(-1);
    if (!turn) throw new Error("No Claude turn was started.");
    return turn.prompt;
  }

  async history(): Promise<SessionMessage[]> {
    return this.messages;
  }

  async delete(sessionId: string): Promise<void> {
    this.deleted = sessionId;
  }

  private async stream(
    promptPromise: Promise<SDKUserMessage>,
    options: Options,
  ): Promise<SDKMessage[]> {
    const prompt = await promptPromise;
    const turn = this.turns.at(-1);
    if (!turn) throw new Error("No Claude turn was started.");
    const content = prompt.message.content;
    const text = Array.isArray(content)
      ? content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n")
      : content;
    this.messages.push({
      type: "user",
      uuid: prompt.uuid ?? randomUUID(),
      session_id: nativeSessionId,
      message: prompt.message,
      parent_tool_use_id: null,
      parent_agent_id: null,
    });
    if (this.waitForPermission) {
      const canUseTool = options.canUseTool as CanUseTool;
      const decision = await canUseTool(
        "Bash",
        { command: "printf fixture" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-fixture",
          requestId: "request-fixture",
          title: "Run fixture command",
          suggestions: [],
        },
      );
      assert.ok(
        decision?.behavior === "allow" || decision?.behavior === "deny",
      );
    }
    const assistant = {
      id: `message-${this.messages.length}`,
      role: "assistant",
      content: [{ type: "text", text: `stored:${text}` }],
    };
    this.messages.push({
      type: "assistant",
      uuid: randomUUID(),
      session_id: nativeSessionId,
      message: assistant,
      parent_tool_use_id: null,
      parent_agent_id: null,
    });
    return [
      {
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        claude_code_version: "fixture",
        cwd: "/workspace",
        tools: [],
        mcp_servers: [],
        model: options.model ?? "anthropic/model",
        permissionMode: "default",
        slash_commands: ["/review"],
        output_style: "default",
        skills: [],
        plugins: [],
        uuid: randomUUID() as `${string}-${string}-${string}-${string}-${string}`,
        session_id: nativeSessionId,
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        parent_tool_use_id: null,
        uuid: randomUUID() as `${string}-${string}-${string}-${string}-${string}`,
        session_id: nativeSessionId,
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: `stored:${text}` },
        },
        parent_tool_use_id: null,
        uuid: randomUUID() as `${string}-${string}-${string}-${string}-${string}`,
        session_id: nativeSessionId,
      },
      {
        type: "result",
        subtype: "success",
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: 1,
        result: `stored:${text}`,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        usage: {
          input_tokens: 2,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: null,
          service_tier: null,
          cache_creation: null,
        },
        modelUsage: {},
        permission_denials: [],
        uuid: randomUUID() as `${string}-${string}-${string}-${string}-${string}`,
        session_id: nativeSessionId,
      },
    ] as SDKMessage[];
  }
}

async function waitFor(
  predicate: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

test("Claude sessions resume native history, isolate approval, cancel, and delete", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wh-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateFile = join(root, "claude.session");
  const native = new FixtureNative();
  native.waitForPermission = true;
  const options = {
    cwd: root,
    stateFile,
    configDir: join(root, "config"),
    model: "anthropic/model",
    models: ["anthropic/model", "anthropic/second"],
    efforts: {
      "anthropic/model": ["low", "medium", "high"],
      "anthropic/second": ["low", "high"],
    },
    environment: { ...process.env },
    mcpServers: [],
    native,
  };
  const first = new ClaudeSession(options);
  assert.equal(await first.start(), true);
  const promptId = randomUUID();
  assert.equal(
    await first.prompt({ id: promptId, text: "first", files: [] }),
    "accepted",
  );
  await waitFor(() => first.snapshot().permission !== null, "Claude approval");
  const permission = first.snapshot().permission;
  assert.ok(permission);
  assert.equal(first.reply({ id: permission.id, optionId: "allow" }), true);
  await waitFor(() => first.snapshot().status === "ready", "Claude completion");
  assert.ok(
    first
      .snapshot()
      .entries.some(
        (entry) => entry.kind === "assistant" && entry.text === "stored:first",
      ),
  );
  assert.equal(
    JSON.parse(await readFile(stateFile, "utf8")).sessionId,
    nativeSessionId,
  );
  const effortOption = first
    .snapshot()
    .configOptions.find(({ id }) => id === "effort");
  assert.equal(effortOption?.type, "select");
  assert.equal(effortOption?.currentValue, "auto");
  assert.equal(await first.configure({ id: "effort", value: "high" }), true);
  assert.equal(
    first.snapshot().configOptions.find(({ id }) => id === "effort")
      ?.currentValue,
    "high",
  );
  assert.equal(
    await first.configure({ id: "model", value: "anthropic/second" }),
    true,
  );
  native.waitForPermission = true;
  assert.equal(
    await first.prompt({ id: randomUUID(), text: "stop", files: [] }),
    "accepted",
  );
  assert.equal(native.turns.at(-1)?.options.effort, "high");
  await waitFor(
    () => first.snapshot().permission !== null,
    "Claude stop approval",
  );
  assert.equal(await first.stop(), true);
  assert.equal(first.busy, false);
  assert.equal(first.snapshot().status, "ready");
  native.waitForPermission = false;
  assert.equal(
    await first.prompt({ id: randomUUID(), text: "cancel", files: [] }),
    "accepted",
  );
  const turnId = first.snapshot().turnId;
  assert.ok(turnId);
  assert.equal(await first.cancel(turnId), true);
  assert.equal(native.interrupted, true);
  await waitFor(
    () => first.snapshot().status === "ready",
    "cancelled completion",
  );
  first.close();

  const resumed = new ClaudeSession(options);
  assert.equal(await resumed.start(), true);
  assert.equal(resumed.nativeSessionId, nativeSessionId);
  assert.equal(
    resumed.snapshot().configOptions.find(({ id }) => id === "model")
      ?.currentValue,
    "anthropic/second",
  );
  assert.equal(
    resumed.snapshot().configOptions.find(({ id }) => id === "effort")
      ?.currentValue,
    "high",
  );
  const history = await resumed.history({ direction: "backward", limit: 20 });
  assert.ok(
    history?.entries.some(
      (entry) => entry.kind === "assistant" && entry.text === "stored:first",
    ),
  );
  assert.equal(await resumed.deleteNative(true), true);
  assert.equal(native.deleted, nativeSessionId);
});
