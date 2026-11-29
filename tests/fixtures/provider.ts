import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export interface TestProviderOptions {
  host?: string;
  port?: number;
}

export async function testProvider(options: TestProviderOptions = {}) {
  const host = options.host ?? "127.0.0.1";
  let calls = 0;
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const data = JSON.parse(body);
    const last = data.messages.at(-1);
    const user = data.messages.findLast(
      (message: { role: string }) => message.role === "user",
    );
    const text = JSON.stringify(user?.content);
    const bash = data.tools?.find(
      (tool: { function: { name: string } }) => tool.function.name === "bash",
    );
    const mcp = data.tools?.find(
      (tool: { function: { name: string } }) =>
        tool.function.name === "mcp__fixture_greeting",
    );
    const wantsCommand =
      text?.includes("approval check") && last?.role === "user";
    const wantsMcp = text?.includes("MCP check") && last?.role === "user";
    const call = ++calls;
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    function stream(delta: object, finish: string | null = null) {
      response.write(
        `data: ${JSON.stringify({ id: `chatcmpl-${call}`, object: "chat.completion.chunk", created: 1780000000, model: "test", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    }
    stream({ role: "assistant" });
    if (wantsCommand || wantsMcp) {
      stream({
        content: wantsCommand ? "I will request approval." : "I will call MCP.",
      });
      const tool = wantsCommand ? bash : mcp;
      if (tool) {
        stream({
          tool_calls: [
            {
              index: 0,
              id: `call_${call}`,
              type: "function",
              function: {
                name: tool.function.name,
                arguments: wantsCommand
                  ? '{"command":"printf approved > approval.txt"}'
                  : "{}",
              },
            },
          ],
        });
        stream({}, "tool_calls");
        response.end("data: [DONE]\n\n");
        return;
      }
      stream({ content: "Expected tool was not offered." });
    } else if (text?.includes("cancellation check")) {
      stream({ content: "Streaming before cancellation." });
      await once(response, "close");
      return;
    } else if (last?.role === "tool" && text?.includes("MCP check")) {
      stream({
        content: JSON.stringify(last.content).includes("fixture greeting")
          ? "Received the MCP greeting."
          : "MCP greeting missing.",
      });
    } else if (last?.role === "tool") {
      stream({ content: "The approval decision was received." });
    } else {
      stream({ content: "Hello from " });
      await delay(150);
      stream({ content: "the **test provider**." });
    }
    stream({}, "stop");
    response.end("data: [DONE]\n\n");
  });
  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    url: `http://${connectHost}:${address.port}/v1`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
