import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import Fastify from "fastify";
import { registerGateway } from "../src/server/gateway.ts";
import type { GatewayConfig } from "../src/server/model-config.ts";
import { ModelAccounts } from "../src/server/models.ts";
import type { Postgres } from "../src/server/postgres.ts";
import { secretBox } from "../src/server/secrets.ts";

function postgres(db: PGlite): Postgres {
  return {
    async query<T>(text: string, params: unknown[] = []) {
      const value = await db.query<T>(text, params);
      return { rows: value.rows, affectedRows: value.affectedRows ?? 0 };
    },
    transaction: (run) =>
      db.transaction((tx) =>
        run({
          async query<T>(text: string, params: unknown[] = []) {
            const value = await tx.query<T>(text, params);
            return { rows: value.rows, affectedRows: value.affectedRows ?? 0 };
          },
        }),
      ),
    close: () => db.close(),
  };
}

const gateway: GatewayConfig = {
  providers: [
    {
      id: "fixture",
      name: "Fixture provider",
      baseUrl: "http://127.0.0.1:1",
      apiFormat: "openai",
      auth: "api_key",
      models: [
        {
          id: "model",
          name: "Fixture model",
          upstream: "upstream-model",
          reasoning: true,
          efforts: ["low", "high"],
          imageInput: true,
          contextWindow: 131_072,
          maxOutputTokens: 16_384,
          inputUsdPerMillion: 1,
          outputUsdPerMillion: 2,
        },
        {
          id: "other-model",
          name: "Other model",
          upstream: "other-upstream-model",
          reasoning: false,
          efforts: [],
          imageInput: false,
          inputUsdPerMillion: 1,
          outputUsdPerMillion: 2,
        },
      ],
    },
  ],
};

test("atomically enforces one account budget across concurrent workspace credentials", async () => {
  const db = new PGlite();
  const models = new ModelAccounts(
    postgres(db),
    gateway,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  const account = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  await models.ensureAccount(account);
  await models.connectProvider(
    account,
    "fixture",
    "api_key",
    "provider-secret",
  );
  await models.configure(account, {
    model: "fixture/model",
  });
  await models.setBudget(account, 0.25);
  await Promise.all([
    models.registerWorkspace(account, first),
    models.registerWorkspace(account, second),
  ]);

  const access = await models.authenticate(models.workspaceKey(first));
  assert.equal(access.accountId, account);
  assert.equal(access.model, "fixture/model");
  assert.deepEqual(access.models, ["fixture/model", "fixture/other-model"]);
  const app = Fastify();
  registerGateway(app, models, gateway);
  const catalog = await app.inject({
    method: "GET",
    url: "/model-gateway/v1/models",
    headers: { authorization: `Bearer ${models.workspaceKey(first)}` },
  });
  assert.equal(catalog.statusCode, 200);
  assert.deepEqual(
    catalog
      .json()
      .data.map(
        ({
          id,
          architecture,
          reasoning,
          efforts,
          context_length,
          max_output_tokens,
        }: {
          id: string;
          architecture: { input_modalities: string[] };
          reasoning: boolean;
          efforts: string[];
          context_length?: number;
          max_output_tokens?: number;
        }) => ({
          id,
          input_modalities: architecture.input_modalities,
          reasoning,
          efforts,
          context_length,
          max_output_tokens,
        }),
      ),
    [
      {
        id: "fixture/model",
        input_modalities: ["text", "image"],
        reasoning: true,
        efforts: ["low", "high"],
        context_length: 131_072,
        max_output_tokens: 16_384,
      },
      {
        id: "fixture/other-model",
        input_modalities: ["text"],
        reasoning: false,
        efforts: [],
        context_length: undefined,
        max_output_tokens: undefined,
      },
    ],
  );
  await app.close();
  const reservations = await Promise.all([
    models.reserve(account, 0.25),
    models.reserve(account, 0.25),
  ]);
  assert.deepEqual(reservations.sort(), [false, true]);
  await models.settle(account, first, "fixture/model", 0.25, 0.1);
  assert.equal((await models.profile(account)).spendUsd, 0.1);
  assert.equal(await models.workspaceSpend(first), 0.1);
  const report = await models.usageReport(account, { limit: 10 });
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0]?.workspaceId, first);
  assert.equal(report.entries[0]?.model, "fixture/model");
  assert.equal(report.entries[0]?.costUsd, 0.1);
  await models.saveCustomProvider(account, {
    id: "local",
    name: "Local endpoint",
    baseUrl: "http://127.0.0.1:11434/",
    apiFormat: "openai",
    auth: "none",
    models: [
      {
        id: "coder",
        name: "Local coder",
        upstream: "qwen-coder",
        reasoning: true,
        efforts: ["low", "high"],
        imageInput: true,
        contextWindow: 65_536,
        maxOutputTokens: 8_192,
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
      },
    ],
  });
  const custom = await models.resolveAccountModel(account, "local/coder");
  assert.equal(custom?.provider.baseUrl, "http://127.0.0.1:11434/");
  assert.equal(custom?.model.upstream, "qwen-coder");
  assert.equal(custom?.model.contextWindow, 65_536);
  assert.equal(custom?.model.maxOutputTokens, 8_192);
  assert.ok(
    (await models.catalogs(account)).models.some(
      ({ id }) => id === "local/coder",
    ),
  );
  await assert.rejects(
    models.saveCustomProvider(account, {
      id: "fixture",
      name: "Collision",
      baseUrl: "http://localhost:1234/",
      apiFormat: "openai",
      auth: "none",
      models: [],
    }),
    /reserved/,
  );
  assert.equal(await models.reserve(account, 0.25), false);
  assert.equal(await models.reserve(account, 0.1), true);
  await models.resetReservations();
  assert.equal(await models.reserve(account, 0.15), true);
  await models.settle(account, first, "fixture/model", 0.15, 0);
  await models.forgetWorkspace(second);
  await assert.rejects(
    models.authenticate(models.workspaceKey(second)),
    /not active/,
  );
  assert.equal(
    (await models.providerCredential(account, "fixture"))?.secret,
    "provider-secret",
  );

  assert.equal(await models.revoke(account), true);
  await assert.rejects(
    models.authenticate(models.workspaceKey(second)),
    /not active/,
  );
  await models.close();
});

test("streams provider SSE bytes and bills their usage", async (t) => {
  let upstream: Record<string, unknown> = {};
  let upstreamPath = "";
  const provider = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    upstreamPath = request.url ?? "";
    upstream = JSON.parse(raw);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"usage":{"prompt_tokens":1000,"completion_tokens":500}}\n\n',
    );
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  t.after(
    () => new Promise<void>((resolve) => provider.close(() => resolve())),
  );
  const address = provider.address() as AddressInfo;
  const db = new PGlite();
  const models = new ModelAccounts(
    postgres(db),
    gateway,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  t.after(() => models.close());
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.saveCustomProvider(account, {
    id: "stream",
    name: "Streaming fixture",
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    apiFormat: "openai",
    auth: "none",
    models: [
      {
        id: "model",
        name: "Streaming model",
        upstream: "upstream-model",
        reasoning: false,
        efforts: [],
        imageInput: false,
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      },
    ],
  });
  await models.configure(account, { model: "stream/model" });
  await models.registerWorkspace(account, workspace);
  const app = Fastify();
  registerGateway(app, models, gateway);
  const response = await app.inject({
    method: "POST",
    url: "/model-gateway/v1/chat/completions",
    headers: { authorization: `Bearer ${models.workspaceKey(workspace)}` },
    payload: { model: "stream/model", stream: true, messages: [] },
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] ?? "", /text\/event-stream/);
  assert.equal(
    response.body,
    'data: {"usage":{"prompt_tokens":1000,"completion_tokens":500}}\n\n',
  );
  assert.deepEqual(upstream.stream_options, { include_usage: true });
  assert.equal(upstreamPath, "/api/v1/chat/completions");
  const report = await models.usageReport(account, { limit: 10 });
  assert.equal(report.entries[0]?.costUsd, 0.002);
  assert.equal(report.entries[0]?.inputTokens, 1000);
  assert.equal(report.entries[0]?.outputTokens, 500);
  await app.close();
});

test("refunds a reservation when a non-stream body is truncated", async (t) => {
  const provider = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request before truncating the fixture body.
    }
    response.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": "100",
    });
    response.write('{"usage":');
    response.destroy();
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  t.after(
    () => new Promise<void>((resolve) => provider.close(() => resolve())),
  );
  const address = provider.address() as AddressInfo;
  const db = new PGlite();
  const models = new ModelAccounts(
    postgres(db),
    gateway,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  t.after(() => models.close());
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.saveCustomProvider(account, {
    id: "truncate",
    name: "Truncating fixture",
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiFormat: "openai",
    auth: "none",
    models: [
      {
        id: "model",
        name: "Model",
        upstream: "upstream-model",
        reasoning: false,
        efforts: [],
        imageInput: false,
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      },
    ],
  });
  await models.configure(account, { model: "truncate/model" });
  await models.setBudget(account, 0.25);
  await models.registerWorkspace(account, workspace);
  const app = Fastify();
  registerGateway(app, models, gateway);
  const response = await app.inject({
    method: "POST",
    url: "/model-gateway/v1/chat/completions",
    headers: { authorization: `Bearer ${models.workspaceKey(workspace)}` },
    payload: { model: "truncate/model", messages: [] },
  });
  assert.equal(response.statusCode, 502);
  assert.equal(await models.reserve(account, 0.25), true);
  await app.close();
});

test("settles a non-stream JSON response without usage at the reservation", async (t) => {
  const provider = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request before replying without usage metadata.
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl_fixture",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
      }),
    );
  });
  const listening = Promise.withResolvers<void>();
  provider.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  t.after(() => {
    const closed = Promise.withResolvers<void>();
    provider.close(() => closed.resolve());
    return closed.promise;
  });
  const address = provider.address() as AddressInfo;
  const db = new PGlite();
  const models = new ModelAccounts(
    postgres(db),
    gateway,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  t.after(() => models.close());
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.saveCustomProvider(account, {
    id: "nousage",
    name: "Usage-less fixture",
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiFormat: "openai",
    auth: "none",
    models: [
      {
        id: "model",
        name: "Usage-less model",
        upstream: "upstream-model",
        reasoning: false,
        efforts: [],
        imageInput: false,
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      },
    ],
  });
  await models.configure(account, { model: "nousage/model" });
  await models.registerWorkspace(account, workspace);
  const app = Fastify();
  registerGateway(app, models, gateway);
  const response = await app.inject({
    method: "POST",
    url: "/model-gateway/v1/chat/completions",
    headers: { authorization: `Bearer ${models.workspaceKey(workspace)}` },
    payload: { model: "nousage/model", messages: [] },
  });
  assert.equal(response.statusCode, 200);
  const report = await models.usageReport(account, { limit: 10 });
  assert.equal(report.entries[0]?.costUsd, 0.25);
  assert.equal(report.entries[0]?.inputTokens, null);
  assert.equal(report.entries[0]?.outputTokens, null);
  await app.close();
});
