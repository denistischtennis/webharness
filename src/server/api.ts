import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import serveStatic from "@fastify/static";
import Fastify from "fastify";
import { apiHost, apiPort, socketPath } from "../shared/config.ts";
import { harnessById } from "../shared/harness.ts";
import { workspaceUploadBodyLimit } from "../shared/session.ts";
import { forward } from "./forward.ts";
import { readGatewayConfig } from "./model-config.ts";
import { ModelAccounts } from "./models.ts";
import { registerPortal } from "./portal.ts";
import { openPostgres } from "./postgres.ts";
import { sendPwaManifest } from "./pwa.ts";
import { secretBox } from "./secrets.ts";

const port = apiPort();
const bindHost = apiHost();
const wildcard = bindHost === "0.0.0.0" || bindHost === "::";
const app = Fastify({
  bodyLimit: 12 * 1024 * 1024,
  forceCloseConnections: true,
});
const accountsMode = process.env.WH_ACCOUNTS === "1";
if (process.env.WH_ACCOUNTS && !["0", "1"].includes(process.env.WH_ACCOUNTS))
  throw new Error("WH_ACCOUNTS must be 0 or 1.");
const trustedHosts = new Set([`127.0.0.1:${port}`, `${bindHost}:${port}`]);
if (!accountsMode) trustedHosts.add("127.0.0.1:5173");
app.addContentTypeParser(
  "application/zip",
  { parseAs: "buffer" },
  (_request, body, done) => done(null, body),
);

app.addHook("onRequest", async (request, reply) => {
  const { host, origin, "sec-fetch-site": site } = request.headers;
  if (
    !host ||
    (!wildcard && !trustedHosts.has(host)) ||
    (origin !== undefined && origin !== `http://${host}`) ||
    (site && site !== "same-origin" && site !== "none")
  ) {
    return reply.code(403).send({
      error: "This server accepts only local requests from the workspace UI.",
    });
  }
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("X-Frame-Options", "DENY");
  reply.header(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self' blob:; form-action 'self'; img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'",
  );
  reply.header(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim();
  const validBody =
    (request.method === "POST" && contentType === "application/json") ||
    (request.method === "PUT" && contentType === "application/zip");
  if (
    (request.method === "POST" || request.method === "PUT") &&
    (!origin || !validBody)
  ) {
    return reply
      .code(403)
      .send({ error: "A same-origin supported request is required." });
  }
});

app.addHook("onSend", async (request, reply, payload) => {
  if (
    request.raw.url === "/" ||
    request.raw.url === "/index.html" ||
    request.raw.url === "/sw.js"
  )
    reply.header("Cache-Control", "no-store");
  return payload;
});

if (accountsMode) {
  const gateway = await readGatewayConfig(process.env);
  const secret = process.env.WH_GATEWAY_SECRET;
  const credentialKey = process.env.WH_CREDENTIAL_KEY;
  if (!secret || !credentialKey)
    throw new Error(
      "WH_GATEWAY_SECRET and WH_CREDENTIAL_KEY are required in accounts mode.",
    );
  const models = new ModelAccounts(
    await openPostgres(
      process.env,
      `${process.env.WH_STATE_DIR}/models.pgdata`,
    ),
    gateway,
    secret,
    secretBox(credentialKey),
  );
  await models.migrate();
  await models.resetReservations();
  await registerPortal(app, models, gateway);
} else {
  const localSessionId = "00000000-0000-4000-8000-000000000001";
  app.get("/api/portal", async (_request, reply) => {
    return reply
      .header("Cache-Control", "no-store")
      .send({ mode: "local", harness: harnessById("omp") });
  });
  app.get("/api/manifest.webmanifest", (_request, reply) =>
    sendPwaManifest(reply),
  );
  for (const route of ["session", "events"] as const)
    app.get(`/api/${route}`, (request, reply) =>
      forward(
        socketPath,
        `/api/sessions/${localSessionId}/${route}`,
        request,
        reply,
      ),
    );
  app.get("/api/file-events", (request, reply) =>
    forward(socketPath, "/api/file-events", request, reply),
  );
  app.get("/api/settings", (request, reply) =>
    forward(socketPath, "/api/settings", request, reply),
  );
  app.post("/api/setting", (request, reply) =>
    forward(socketPath, "/api/setting", request, reply),
  );
  app.post("/api/terminals", (request, reply) =>
    forward(socketPath, "/api/terminals", request, reply),
  );
  app.get("/api/terminals/:terminalId/events", (request, reply) => {
    const terminalId = (request.params as { terminalId?: string }).terminalId;
    return forward(
      socketPath,
      `/api/terminals/${encodeURIComponent(terminalId ?? "")}/events`,
      request,
      reply,
    );
  });
  for (const route of ["input", "resize", "close"] as const)
    app.post(`/api/terminals/:terminalId/${route}`, (request, reply) => {
      const terminalId = (request.params as { terminalId?: string }).terminalId;
      return forward(
        socketPath,
        `/api/terminals/${encodeURIComponent(terminalId ?? "")}/${route}`,
        request,
        reply,
      );
    });
  for (const route of [
    "prompt",
    "steer",
    "permission",
    "cancel",
    "subagent",
    "reconnect",
    "config",
    "history",
    "search-files",
  ] as const)
    app.post(`/api/${route}`, (request, reply) =>
      forward(
        socketPath,
        `/api/sessions/${localSessionId}/${route}`,
        request,
        reply,
      ),
    );
  for (const route of [
    "tree",
    "file",
    "download",
    "git-status",
    "git-diff",
    "mkdir",
  ] as const)
    app.post(`/api/${route}`, (request, reply) =>
      forward(socketPath, `/api/${route}`, request, reply),
    );
  app.post(
    "/api/upload",
    { bodyLimit: workspaceUploadBodyLimit },
    (request, reply) => forward(socketPath, "/api/upload", request, reply),
  );
}
const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
if (existsSync(dist)) await app.register(serveStatic, { root: dist });

await app.listen({ port, host: bindHost });
console.log(`Workspace API listening at http://${bindHost}:${port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void app.close());
