import { Readable, Transform, type TransformCallback } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { StringDecoder } from "node:string_decoder";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type GatewayConfig, providerUrl } from "./model-config.ts";
import type { ModelAccounts, WorkspaceModelAccess } from "./models.ts";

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

type StreamUsage = { inputTokens: number; outputTokens: number };

function asUsage(value: unknown): StreamUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const number = (key: string): number | undefined => {
    const candidate = record[key];
    return typeof candidate === "number" && Number.isFinite(candidate)
      ? Math.max(0, candidate)
      : undefined;
  };
  const inputTokens = number("input_tokens") ?? number("prompt_tokens");
  const outputTokens = number("output_tokens") ?? number("completion_tokens");
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 };
}

function deny(reply: FastifyReply, status: number, message: string) {
  return reply
    .code(status)
    .send({ error: { message, type: "workspace_harness" } });
}

class StreamUsageMeter extends Transform {
  #decoder = new StringDecoder("utf8");
  #buffer = "";
  #inputTokens = 0;
  #outputTokens = 0;
  #seen = false;
  readonly #settle: () => Promise<void>;

  constructor(settle: () => Promise<void>) {
    super();
    this.#settle = settle;
  }

  usage(): StreamUsage | undefined {
    return this.#seen
      ? { inputTokens: this.#inputTokens, outputTokens: this.#outputTokens }
      : undefined;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.#buffer += this.#decoder.write(chunk);
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      this.#line(this.#buffer.slice(0, newline));
      this.#buffer = this.#buffer.slice(newline + 1);
      newline = this.#buffer.indexOf("\n");
    }
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    this.#buffer += this.#decoder.end();
    if (this.#buffer) this.#line(this.#buffer);
    this.#buffer = "";
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      callback();
    };
    // A stalled database must not keep the response open forever.
    const timer = setTimeout(done, 5_000);
    timer.unref();
    this.#settle().then(done, done);
  }

  #line(line: string) {
    const body = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!body || body === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object") return;
    const record = payload as Record<string, unknown>;
    const response = record.response;
    this.#apply(
      asUsage(record.usage) ??
        (response && typeof response === "object"
          ? asUsage((response as Record<string, unknown>).usage)
          : undefined) ??
        (record.message && typeof record.message === "object"
          ? asUsage((record.message as Record<string, unknown>).usage)
          : undefined),
    );
  }

  #apply(usage: StreamUsage | undefined) {
    if (!usage) return;
    this.#seen = true;
    this.#inputTokens = Math.max(this.#inputTokens, usage.inputTokens);
    this.#outputTokens = Math.max(this.#outputTokens, usage.outputTokens);
  }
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
              reasoning: configured?.model.reasoning ?? false,
              efforts: configured?.model.efforts ?? [],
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
      const rawBody = request.body;
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody))
        return deny(reply, 400, "A JSON request body is required.");
      const body = rawBody as Record<string, unknown>;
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
      const metered = route !== "messages/count_tokens";
      const reservationUsd =
        configured.model.inputUsdPerMillion === 0 &&
        configured.model.outputUsdPerMillion === 0
          ? 0
          : 0.25;
      if (
        metered &&
        !(await models.reserve(access.accountId, reservationUsd))
      ) {
        return deny(
          reply,
          402,
          "The account model budget is exhausted or revoked.",
        );
      }
      const upstreamBody: Record<string, unknown> = {
        ...body,
        model: configured.model.upstream,
      };
      if (body.stream === true && route === "chat/completions") {
        upstreamBody.stream_options = {
          ...(typeof body.stream_options === "object" &&
          body.stream_options !== null
            ? (body.stream_options as Record<string, unknown>)
            : {}),
          include_usage: true,
        };
      }
      const providerAbort = new AbortController();
      const providerDeadline = setTimeout(() => providerAbort.abort(), 30_000);
      providerDeadline.unref();
      let response: Response;
      try {
        response = await fetch(
          providerUrl(configured.provider.baseUrl, route),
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
            body: JSON.stringify(upstreamBody),
            signal: AbortSignal.any([request.signal, providerAbort.signal]),
          },
        );
        clearTimeout(providerDeadline);
      } catch {
        clearTimeout(providerDeadline);
        if (metered)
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
        if (metered)
          await models.settle(
            access.accountId,
            access.workspaceId,
            body.model,
            reservationUsd,
            0,
          );
        return reply.send();
      }
      if (contentType.includes("text/event-stream") && response.ok) {
        const source = Readable.fromWeb(
          response.body as NodeReadableStream<Uint8Array>,
        );
        if (!metered) return reply.send(source);
        let settled = false;
        const settle = async () => {
          if (settled) return;
          settled = true;
          const usage = meter.usage();
          const actual = usage
            ? (usage.inputTokens * configured.model.inputUsdPerMillion +
                usage.outputTokens * configured.model.outputUsdPerMillion) /
              1_000_000
            : reservationUsd;
          await models
            .settle(
              access.accountId,
              access.workspaceId,
              body.model as string,
              reservationUsd,
              actual,
              usage,
            )
            .catch(() => undefined);
        };
        const meter = new StreamUsageMeter(settle);
        meter.once("end", settle);
        meter.once("close", settle);
        meter.once("error", settle);
        // Fastify destroys only the meter on client disconnect; propagate that
        // to the web stream so the provider fetch body is actually cancelled.
        meter.once("close", () => source.destroy());
        source.on("error", () => meter.destroy());
        source.pipe(meter);
        return reply.send(meter);
      }
      const bodyDeadline = setTimeout(() => providerAbort.abort(), 30_000);
      bodyDeadline.unref();
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await response.arrayBuffer());
        clearTimeout(bodyDeadline);
      } catch {
        clearTimeout(bodyDeadline);
        if (metered)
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
      let actual = response.ok ? reservationUsd : 0;
      let usage: StreamUsage | undefined;
      if (response.ok) {
        try {
          const payload = JSON.parse(bytes.toString("utf8")) as unknown;
          const record =
            payload && typeof payload === "object"
              ? (payload as Record<string, unknown>)
              : undefined;
          const responseUsage =
            record?.response && typeof record.response === "object"
              ? (record.response as Record<string, unknown>).usage
              : undefined;
          usage = asUsage(record?.usage) ?? asUsage(responseUsage);
          if (usage) {
            actual =
              (usage.inputTokens * configured.model.inputUsdPerMillion +
                usage.outputTokens * configured.model.outputUsdPerMillion) /
              1_000_000;
          }
        } catch {
          actual = reservationUsd;
        }
      }
      if (metered)
        await models.settle(
          access.accountId,
          access.workspaceId,
          body.model,
          reservationUsd,
          actual,
          usage,
        );
      return reply.send(bytes);
    });
  }
}
