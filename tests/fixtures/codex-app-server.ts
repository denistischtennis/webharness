#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const threads = new Map<string, { turns: object[]; model: string }>();
const approval = new Map<
  number | string,
  { threadId: string; turnId: string }
>();
let experimentalApi = false;
const send = (value: object) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);

for await (const line of lines) {
  const message = JSON.parse(line) as {
    id?: number | string;
    method?: string;
    params?: Record<string, unknown>;
    result?: { decision?: string };
  };
  if (message.id !== undefined && !message.method) {
    const pending = approval.get(message.id);
    if (!pending) continue;
    approval.delete(message.id);
    complete(
      pending.threadId,
      pending.turnId,
      message.result?.decision ?? "cancel",
    );
    continue;
  }
  if (message.id === undefined || !message.method) continue;
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      send({
        id: message.id,
        result: {
          userAgent: "fixture",
          codexHome: process.cwd(),
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
      experimentalApi =
        params.capabilities !== null &&
        typeof params.capabilities === "object" &&
        "experimentalApi" in params.capabilities &&
        params.capabilities.experimentalApi === true;
      break;
    case "thread/start": {
      const threadId = randomUUID();
      const model = String(params.model ?? "fixture/model");
      threads.set(threadId, { turns: [], model });
      await saveModel(threadId, model);
      send({ id: message.id, result: thread(threadId) });
      break;
    }
    case "thread/resume": {
      const threadId = String(params.threadId);
      if (!threads.has(threadId))
        threads.set(threadId, {
          turns: historyTurns(threadId),
          model: await loadModel(threadId),
        });
      send({ id: message.id, result: thread(threadId) });
      break;
    }
    case "thread/read": {
      const threadId = String(params.threadId);
      send({
        id: message.id,
        result: {
          thread: {
            ...thread(threadId).thread,
            turns: threads.get(threadId)?.turns ?? historyTurns(threadId),
          },
        },
      });
      break;
    }
    case "turn/start": {
      const threadId = String(params.threadId);
      const turnId = randomUUID();
      send({
        id: message.id,
        result: { turn: { id: turnId, items: [], status: "inProgress" } },
      });
      send({
        method: "turn/started",
        params: {
          threadId,
          turn: { id: turnId, items: [], status: "inProgress" },
        },
      });
      send({
        method: "turn/plan/updated",
        params: {
          threadId,
          turnId,
          explanation: null,
          plan: [
            { step: "Inspect the fixture", status: "completed" },
            { step: "Finish the turn", status: "inProgress" },
          ],
        },
      });
      send({
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            type: "collabAgentToolCall",
            id: "collab-agent",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: threadId,
            receiverThreadIds: ["subagent-thread"],
            prompt: "Inspect the Codex adapter",
            agentsStates: {
              "subagent-thread": { status: "running", message: null },
            },
          },
        },
      });
      send({
        method: "warning",
        params: { threadId, message: "Fixture warning" },
      });
      approval.set(77, { threadId, turnId });
      send({
        id: 77,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "command",
          command: `echo ${threadId}`,
          startedAtMs: Date.now(),
        },
      });
      break;
    }
    case "thread/compact/start": {
      const threadId = String(params.threadId);
      const turnId = randomUUID();
      await recordCommand(threadId, "compact");
      send({ id: message.id, result: {} });
      finishCommand(threadId, turnId, "Compacted fixture conversation");
      break;
    }
    case "review/start": {
      const threadId = String(params.threadId);
      const turnId = randomUUID();
      await recordCommand(threadId, "review");
      send({
        id: message.id,
        result: {
          reviewThreadId: threadId,
          turn: { id: turnId, items: [], status: "inProgress" },
        },
      });
      finishCommand(threadId, turnId, "Fixture review complete");
      break;
    }
    case "thread/settings/update": {
      if (!experimentalApi) {
        send({
          id: message.id,
          error: { code: -32601, message: "Experimental API disabled" },
        });
        break;
      }
      const threadId = String(params.threadId);
      const current = threads.get(threadId);
      const model = String(params.model ?? current?.model ?? "fixture/model");
      threads.set(threadId, { turns: current?.turns ?? [], model });
      await saveModel(threadId, model);
      send({ id: message.id, result: {} });
      break;
    }
    case "turn/interrupt": {
      const threadId = String(params.threadId);
      const turnId = String(params.turnId);
      for (const [id, pending] of approval)
        if (pending.threadId === threadId && pending.turnId === turnId)
          approval.delete(id);
      send({ id: message.id, result: {} });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "interrupted", items: [] },
        },
      });
      break;
    }
    case "thread/delete":
      threads.delete(String(params.threadId));
      send({ id: message.id, result: {} });
      break;
    default:
      send({
        id: message.id,
        error: { code: -32601, message: "Method not found" },
      });
  }
}

function complete(threadId: string, turnId: string, decision: string) {
  const item = {
    type: "agentMessage",
    id: `assistant-${turnId}`,
    text: `${threadId}:${decision}`,
  };
  const user = {
    type: "userMessage",
    id: `user-${turnId}`,
    clientId: null,
    content: [{ type: "text", text: "fixture prompt", text_elements: [] }],
  };
  const turn = { id: turnId, status: "completed", items: [user, item] };
  const thread = threads.get(threadId) ?? {
    turns: [],
    model: "fixture/model",
  };
  thread.turns.push(turn);
  threads.set(threadId, thread);
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: item.id, delta: item.text },
  });
  send({ method: "turn/completed", params: { threadId, turn } });
}

function finishCommand(threadId: string, turnId: string, text: string) {
  const item = { type: "agentMessage", id: `assistant-${turnId}`, text };
  send({
    method: "turn/started",
    params: {
      threadId,
      turn: { id: turnId, items: [], status: "inProgress" },
    },
  });
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: item.id, delta: item.text },
  });
  send({
    method: "turn/completed",
    params: {
      threadId,
      turn: { id: turnId, status: "completed", items: [item] },
    },
  });
}

async function recordCommand(threadId: string, command: string): Promise<void> {
  const home = process.env.CODEX_HOME ?? process.cwd();
  await mkdir(home, { recursive: true });
  await appendFile(`${home}/commands.log`, `${threadId}:${command}\n`, "utf8");
}

function historyTurns(threadId: string) {
  return [
    {
      id: randomUUID(),
      status: "completed",
      items: [
        {
          type: "userMessage",
          id: "stored-user",
          clientId: null,
          content: [{ type: "text", text: "stored prompt", text_elements: [] }],
        },
        {
          type: "agentMessage",
          id: "stored-agent",
          text: `stored:${threadId}`,
        },
      ],
    },
  ];
}

function thread(threadId: string) {
  const value = threads.get(threadId);
  return {
    thread: { id: threadId, turns: value?.turns ?? [] },
    model: value?.model ?? "fixture/model",
    modelProvider: "workspace_harness",
    reasoningEffort: "high",
  };
}

async function saveModel(threadId: string, model: string): Promise<void> {
  const home = process.env.CODEX_HOME ?? process.cwd();
  await mkdir(home, { recursive: true });
  await writeFile(`${home}/${threadId}.model`, model, "utf8");
}

async function loadModel(threadId: string): Promise<string> {
  const home = process.env.CODEX_HOME ?? process.cwd();
  return readFile(`${home}/${threadId}.model`, "utf8").catch(
    () => "fixture/model",
  );
}
