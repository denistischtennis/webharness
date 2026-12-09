#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const argsFile = process.env.WH_ACP_ARGS_FILE;
if (argsFile) writeFileSync(argsFile, JSON.stringify(process.argv.slice(2)));
const rpc = process.argv.includes("rpc");
let expiredSteering = false;

for await (const line of lines) {
  if (rpc) {
    const command = JSON.parse(line) as { id?: string; type?: string };
    if (command.type === "get_available_commands")
      process.stdout.write(
        `${JSON.stringify({
          id: command.id,
          type: "response",
          command: command.type,
          success: true,
          data: {
            commands: [
              { name: "review", source: "custom" },
              { name: "skill:pdf", source: "skill" },
            ],
          },
        })}\n`,
      );
    continue;
  }
  const message = JSON.parse(line) as {
    id?: string | number;
    method?: string;
    params?: {
      sessionId?: string;
      prompt?: { type?: string; text?: string }[];
      _meta?: { steering?: { queue?: "steering" | "followUp" } };
    };
  };
  if (message.id === undefined || !message.method) continue;
  let result: object;
  switch (message.method) {
    case "initialize":
      result = {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          ...(process.env.WH_ACP_NO_DELETE
            ? {}
            : { sessionCapabilities: { delete: {} } }),
        },
        _meta: { steering: { supported: true } },
      };
      break;
    case "session/new":
      result = { sessionId: randomUUID() };
      process.nextTick(() =>
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: (result as { sessionId: string }).sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [
                  {
                    name: "review",
                    description: "Review project state",
                    input: { hint: "[scope]" },
                  },
                  {
                    name: "compact",
                    description: "Compact session context",
                  },
                  {
                    name: "skill:pdf",
                    description: "Work with PDF files",
                  },
                ],
              },
            },
          })}\n`,
        ),
      );
      break;
    case "session/load":
      result = {};
      break;
    case "session/prompt": {
      const sessionId = message.params?.sessionId;
      const content = message.params?.prompt;
      const longCommand =
        '$ cd /home/node && bun -e \' const r = await fetch("http://172.19.0.2:4320/model-gateway/v1/models", {headers:{Authorization:"Bearer "+(process.env.WH_MODEL_GATEWAY_KEY||"WH_MODEL_GATEWAY_KEY")}}); console.log("status", r.status); const t = await r.text(); console.log(t.slice(0, 3000));\' 2>&1 | head -60';
      const showLongCommand = content?.some(
        (block) => block.type === "text" && block.text === "run a visible tool",
      );
      const toolTitle = showLongCommand ? longCommand : "Delegate work";
      if (
        content?.some(
          (block) => block.type === "text" && block.text === "/compact",
        )
      ) {
        result = { stopReason: "end_turn" };
        break;
      }
      if (
        content?.some(
          (block) => block.type === "text" && block.text === "stall",
        )
      ) {
        // Stream once but never settle the request: exercises the runner's
        // stalled-turn watchdog.
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "still working" },
              },
            },
          })}\n`,
        );
        continue;
      }
      if (
        content?.some(
          (block) => block.type === "text" && block.text === "steer-expired",
        )
      ) {
        // Keep the runner's turn registered while the agent already considers
        // it finished; steering then reports promptRequired.
        expiredSteering = true;
        setTimeout(() => {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { stopReason: "end_turn" },
            })}\n`,
          );
        }, 500);
        continue;
      }
      for (const update of [
        {
          sessionUpdate: "plan",
          entries: [
            {
              content: "Inspect the fixture",
              priority: "medium",
              status: "completed",
            },
            {
              content: "Finish the turn",
              priority: "medium",
              status: "in_progress",
            },
          ],
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "fixture-task",
          title: toolTitle,
          name: showLongCommand ? "bash" : "task",
          status: "in_progress",
          locations: showLongCommand ? [] : [{ path: "/workspace/summary" }],
          rawInput: { command: longCommand },
          rawOutput: {
            details: {
              progress: Array.from({ length: 4 }, (_, index) => ({
                id: `fixture-subagent-${index}`,
                agent: "scout",
                task: `Inspect task visibility ${index + 1}`,
                status: "running",
                currentTool: "read",
                parentId: null,
                currentStep: "Reading projection code",
                completionPercent: 40,
              })),
            },
          },
        },
        {
          sessionUpdate: "usage_update",
          size: 8_000,
          used: 2_000,
          cost: { amount: 0.125, currency: "USD" },
        },
      ])
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })}\n`,
        );
      setTimeout(
        () => {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "fixture-task",
                  title: toolTitle,
                  name: showLongCommand ? "bash" : "task",
                  status: "completed",
                  rawOutput: { summary: "Delegation completed" },
                },
              },
            })}\n`,
          );
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "fixture-structured-output",
                  content: {
                    type: "text",
                    text: [
                      "## Workspace files\n\n",
                      "\nUnbroken: ",
                      "sessioncontent".repeat(80),
                      "\n\nInline `",
                      "inlinecode".repeat(80),
                      "` must wrap inside the message.\n",
                      "Im Workspace liegen 2 Dateien:\n\n",
                      "| Datei | Bytes |\n",
                      "| --- | ---: |\n",
                      "| AGENTS.md | 6 124 |\n",
                      "| bild.jpg | 43 436 |\n\n",
                      "- **Rules:** `AGENTS.md` enthält Regeln.\n",
                      "- `bild.jpg` ist ein Bild.\n\n",
                      "> Größen sind in Bytes angegeben.\n\n",
                      "```sh\nprintf '%s\\n' this-is-a-deliberately-long-command-line-that-must-scroll-inside-the-code-card-without-moving-the-page-horizontally\n```\n",
                    ].join(""),
                  },
                },
              },
            })}\n`,
          );
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })}\n`,
          );
        },
        Number(process.env.WH_FIXTURE_TOOL_DELAY_MS ?? "75"),
      );
      continue;
    }
    case "_session/steering":
      if (expiredSteering) {
        expiredSteering = false;
        result = { outcome: "promptRequired" };
        break;
      }
      result = {
        outcome: "injected",
        queue:
          message.params?._meta?.steering?.queue === "followUp"
            ? "followUp"
            : "steering",
      };
      break;
    case "session/delete":
      result = {};
      break;
    case "session/set_config_option":
      result = { configOptions: [] };
      break;
    default:
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`,
      );
      continue;
  }
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`,
  );
}
