import { request as upstreamRequest } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";

export function forward(
  socketPath: string,
  path: string,
  request: FastifyRequest,
  reply: FastifyReply,
  onResult?: (status: number) => void,
) {
  const body =
    request.method === "POST" ? JSON.stringify(request.body) : undefined;
  reply.hijack();
  const downstream = reply.raw;
  const upstream = upstreamRequest(
    {
      socketPath,
      path,
      method: request.method,
      headers:
        body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            },
    },
    (response) => {
      const status = response.statusCode ?? 502;
      onResult?.(status);
      if (downstream.destroyed) {
        response.destroy();
        return;
      }
      const contentType = response.headers["content-type"];
      const isEventStream =
        status === 200 &&
        (path.endsWith("/events") || path.endsWith("/file-events")) &&
        contentType?.split(";", 1)[0] === "text/event-stream";
      downstream.writeHead(status, {
        "Content-Type": isEventStream
          ? "text/event-stream"
          : (contentType ?? "application/json"),
        "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
        ...(response.headers["content-length"]
          ? { "Content-Length": response.headers["content-length"] }
          : {}),
        ...(response.headers["content-disposition"]
          ? { "Content-Disposition": response.headers["content-disposition"] }
          : {}),
      });
      response.once("error", () => {
        if (isEventStream) downstream.end();
        else downstream.destroy();
      });
      response.once("aborted", () => {
        if (isEventStream) downstream.end();
        else downstream.destroy();
      });
      downstream.once("close", () => {
        if (!response.complete) response.destroy();
      });
      response.pipe(downstream);
    },
  );
  upstream.once("error", () => {
    if (downstream.headersSent) downstream.destroy();
    else {
      onResult?.(503);
      if (downstream.destroyed) return;
      downstream.writeHead(503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      downstream.end(
        JSON.stringify({ error: "The workspace service is offline." }),
      );
    }
  });
  downstream.once("close", () => {
    // An accepted write may outlive its browser connection; audit its outcome.
    if (request.method === "POST" && onResult && !downstream.headersSent)
      return;
    upstream.destroy();
  });
  upstream.end(body);
}
