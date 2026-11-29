import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GatewayConfig } from "./model-config.ts";
import type { ModelAccounts, WorkspaceModelAccess } from "./models.ts";

const maxBody = 12 * 1024 * 1024;

function workspaceCredential(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  return typeof request.headers["x-api-key"] === "string"
    ? request.headers["x-api-key"]
    : undefined;
}

function anthropicHeaders(request: FastifyRequest): Record<string, string> {
  return Object.fromEntries(
    Object.entries(request.headers).flatMap(([name, value]) =>
      name.startsWith("anthropic-") && typeof value === "string"
        ? [[name, value]]
        : [],
    ),
  );
}

function deny(reply: FastifyReply, status: number, message: string) {
  return reply
    .code(status)
    .send({ error: { message, type: "workspace_harness" } });
}

/** Private OpenAI- and Anthropic-compatible gateway for workspace harnesses. */
export function registerGateway(
  app: FastifyInstance,
  models: ModelAccounts,
  _config: GatewayConfig,
): void {
  app.get("/model-gateway/v1/models", async (request, reply) => {
    try {
      const access = await models.authenticate(
        workspaceCredential(request) ?? "",
      );
      return {
        object: "list",
        data: await Promise.all(
          access.models.map(async (id) => {
            const configured = await models.resolveAccountModel(
              access.accountId,
              id,
            );
            return {
              id,
              object: "model",
              owned_by: "workspace-harness",
              ...(configured?.model.contextWindow
                ? { context_length: configured.model.contextWindow }
                : {}),
              ...(configured?.model.maxOutputTokens
                ? { max_output_tokens: configured.model.maxOutputTokens }
                : {}),
              architecture: {
                input_modalities: configured?.model.imageInput
                  ? ["text", "image"]
                  : ["text"],
              },
            };
          }),
        ),
      };
    } catch {
      return deny(
        reply,
        401,
        "Workspace model credential is invalid or revoked.",
      );
    }
  });

  for (const route of [
    "chat/completions",
    "responses",
    "messages",
    "messages/count_tokens",
  ] as const) {
    app.post(`/model-gateway/v1/${route}`, async (request, reply) => {
      let access: WorkspaceModelAccess;
      try {
        access = await models.authenticate(workspaceCredential(request) ?? "");
      } catch {
        return deny(
          reply,
          401,
          "Workspace model credential is invalid or revoked.",
        );
      }
      const body = request.body as Record<string, unknown>;
      if (
        typeof body.model !== "string" ||
        !access.models.includes(body.model)
      ) {
        return deny(reply, 403, "This account cannot use the requested model.");
      }
      const configured = await models.resolveAccountModel(
        access.accountId,
        body.model,
      );
      if (!configured) {
        return deny(reply, 503, "The requested model is unavailable.");
      }
      const anthropic = route.startsWith("messages");
      if (
        configured.provider.apiFormat !== (anthropic ? "anthropic" : "openai")
      ) {
        return deny(
          reply,
          403,
          "This provider does not support the requested API format.",
        );
      }
      const credential =
        configured.provider.auth === "none"
          ? undefined
          : await models.providerCredential(
              access.accountId,
              configured.provider.id,
            );
      if (configured.provider.auth !== "none" && !credential) {
        return deny(reply, 401, "The account provider connection was revoked.");
      }
      const reservationUsd =
        configured.model.inputUsdPerMillion === 0 &&
        configured.model.outputUsdPerMillion === 0
          ? 0
          : 0.25;
      if (!(await models.reserve(access.accountId, reservationUsd))) {
        return deny(
          reply,
          402,
          "The account model budget is exhausted or revoked.",
        );
      }
      const providerAbort = new AbortController();
      const providerDeadline = setTimeout(() => providerAbort.abort(), 30_000);
      providerDeadline.unref();
      let response: Response;
      try {
        response = await fetch(
          new URL(`/v1/${route}`, configured.provider.baseUrl),
          {
            method: "POST",
            headers: {
              ...(anthropic ? anthropicHeaders(request) : {}),
              ...(credential
                ? anthropic
                  ? { "x-api-key": credential.secret }
                  : { Authorization: `Bearer ${credential.secret}` }
                : {}),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ...body, model: configured.model.upstream }),
            signal: AbortSignal.any([request.signal, providerAbort.signal]),
          },
        );
        clearTimeout(providerDeadline);
      } catch {
        clearTimeout(providerDeadline);
        await models.settle(
          access.accountId,
          access.workspaceId,
          body.model,
          reservationUsd,
          0,
        );
        return deny(
          reply,
          502,
          "The configured model provider is unavailable.",
        );
      }
      const contentType =
        response.headers.get("content-type") ?? "application/json";
      reply.code(response.status).header("Content-Type", contentType);
      for (const name of [
        "retry-after",
        "x-should-retry",
        "anthropic-ratelimit-unified-status",
        "anthropic-ratelimit-unified-reset",
        "anthropic-ratelimit-unified-percentage",
      ]) {
        const value = response.headers.get(name);
        if (value) reply.header(name, value);
      }
      if (!response.body) {
        await models.settle(
          access.accountId,
          access.workspaceId,
          body.model,
          reservationUsd,
          0,
        );
        return reply.send();
      }
      if (body.stream === true && response.ok) {
        void models.settle(
          access.accountId,
          access.workspaceId,
          body.model,
          reservationUsd,
          reservationUsd,
        );
        return reply.send(
          Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      let actual = response.ok ? reservationUsd : 0;
      let usage:
        | {
            prompt_tokens?: number;
            completion_tokens?: number;
            input_tokens?: number;
            output_tokens?: number;
          }
        | undefined;
      if (response.ok) {
        try {
          const payload = JSON.parse(bytes.toString("utf8"));
          if (payload && typeof payload === "object" && "usage" in payload) {
            const candidate = payload.usage;
            if (candidate && typeof candidate === "object") usage = candidate;
          }
          const inputTokens = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
          const outputTokens =
            usage?.output_tokens ?? usage?.completion_tokens ?? 0;
          actual =
            (inputTokens * configured.model.inputUsdPerMillion +
              outputTokens * configured.model.outputUsdPerMillion) /
            1_000_000;
        } catch {
          actual = reservationUsd;
        }
      }
      await models.settle(
        access.accountId,
        access.workspaceId,
        body.model,
        reservationUsd,
        actual,
        usage
          ? {
              inputTokens: usage.input_tokens ?? usage.prompt_tokens,
              outputTokens: usage.output_tokens ?? usage.completion_tokens,
            }
          : undefined,
      );
      return reply.send(bytes);
    });
  }
}

export const gatewayBodyLimit = maxBody;
