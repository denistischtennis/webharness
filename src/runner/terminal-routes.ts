import {
  terminalCloseInput,
  terminalInput,
  terminalOpenInput,
  terminalOpenResponse,
  terminalResizeInput,
} from "../shared/terminal.ts";
import {
  type RunnerContext,
  sendError,
  terminalParams,
} from "./route-context.ts";

export function registerTerminalRoutes(ctx: RunnerContext) {
  const { app, terminals } = ctx;
  app.post("/api/terminals", async (request, reply) => {
    if (!terminalOpenInput.safeParse(request.body).success)
      return reply.code(400).send(sendError("Invalid terminal request."));
    const terminal = terminals.open();
    if (!terminal)
      return reply.code(409).send(sendError("Terminal limit reached."));
    return reply.code(201).send(terminalOpenResponse.parse(terminal));
  });
  app.get("/api/terminals/:terminalId/events", async (request, reply) => {
    const parsed = terminalParams.safeParse(request.params);
    if (!parsed.success)
      return reply.code(400).send(sendError("Invalid terminal ID."));
    const stream = reply.raw;
    reply.hijack();
    stream.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const unsubscribe = terminals.subscribe(parsed.data.terminalId, (event) => {
      stream.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    if (!unsubscribe) {
      stream.end(
        `data: ${JSON.stringify({ type: "exit", exitCode: 127, signal: null })}\n\n`,
      );
      return;
    }
    stream.once("close", unsubscribe);
  });
  app.post("/api/terminals/:terminalId/input", async (request, reply) => {
    const params = terminalParams.safeParse(request.params);
    const input = terminalInput.safeParse(request.body);
    if (!params.success || !input.success)
      return reply.code(400).send(sendError("Invalid terminal input."));
    if (!terminals.write(params.data.terminalId, input.data.data))
      return reply.code(404).send(sendError("Terminal not found."));
    return reply.code(204).send();
  });
  app.post("/api/terminals/:terminalId/resize", async (request, reply) => {
    const params = terminalParams.safeParse(request.params);
    const input = terminalResizeInput.safeParse(request.body);
    if (!params.success || !input.success)
      return reply.code(400).send(sendError("Invalid terminal size."));
    if (
      !terminals.resize(
        params.data.terminalId,
        input.data.cols,
        input.data.rows,
      )
    )
      return reply.code(404).send(sendError("Terminal not found."));
    return reply.code(204).send();
  });
  app.post("/api/terminals/:terminalId/close", async (request, reply) => {
    const params = terminalParams.safeParse(request.params);
    if (!params.success || !terminalCloseInput.safeParse(request.body).success)
      return reply.code(400).send(sendError("Invalid terminal request."));
    if (!terminals.close(params.data.terminalId))
      return reply.code(404).send(sendError("Terminal not found."));
    return reply.code(204).send();
  });
}
