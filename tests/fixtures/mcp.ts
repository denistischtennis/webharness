import { createInterface } from "node:readline";

const TOOL = {
  name: "greeting",
  description: "Return a greeting",
  inputSchema: { type: "object", properties: {} },
};
const SERVER_INFO = { name: "fixture", version: "1.0.0" };

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result: unknown;
  switch (message.method) {
    case "initialize":
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
      break;
    case "server/discover":
      result = {
        resultType: "complete",
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/protocolVersion":
            message.params._meta?.["io.modelcontextprotocol/protocolVersion"] ??
            "2026-07-28",
          "io.modelcontextprotocol/serverInfo": SERVER_INFO,
        },
      };
      break;
    case "tools/list":
      result = { tools: [TOOL] };
      break;
    case "tools/call":
      if (message.params.name === "greeting")
        result = { content: [{ type: "text", text: "fixture greeting" }] };
      break;
  }
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result === undefined ? { error: { code: -32601, message: "Method not found" } } : { result }) })}\n`,
  );
}
