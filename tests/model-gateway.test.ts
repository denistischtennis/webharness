import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import Fastify from "fastify";
import { prepareClaudeEnvironment } from "../src/runner/claude-config.ts";
import { ClaudeSession } from "../src/runner/claude-session.ts";
import { prepareCodexHome } from "../src/runner/codex-config.ts";
import { CodexSession } from "../src/runner/codex-session.ts";
import { registerGateway } from "../src/server/gateway.ts";
import type { GatewayConfig } from "../src/server/model-config.ts";
import { ModelAccounts } from "../src/server/models.ts";
import type { Postgres } from "../src/server/postgres.ts";
import { secretBox } from "../src/server/secrets.ts";
import type { SessionSnapshot } from "../src/shared/session.ts";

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

test("routes Claude workspaces only through Anthropic Messages providers", async (t) => {
  const requests: {
    path: string;
    apiKey: string | undefined;
    version: string | undefined;
    body: Record<string, unknown>;
  }[] = [];
  const provider = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push({
      path: request.url ?? "",
      apiKey: request.headers["x-api-key"] as string | undefined,
      version: request.headers["anthropic-version"] as string | undefined,
      body: JSON.parse(raw),
    });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-upstream",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
    );
  });
  const listening = once(provider, "listening");
  provider.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closed = once(provider, "close");
    provider.close();
    await closed;
  });
  const catalog: GatewayConfig = {
    providers: [
      ...gateway.providers,
      {
        id: "anthropic",
        name: "Anthropic fixture",
        baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
        apiFormat: "anthropic",
        auth: "api_key",
        models: [
          {
            id: "claude",
            name: "Claude fixture",
            upstream: "claude-upstream",
            reasoning: true,
            efforts: ["low", "high"],
            imageInput: true,
            inputUsdPerMillion: 1,
            outputUsdPerMillion: 2,
          },
        ],
      },
    ],
  };
  const models = new ModelAccounts(
    postgres(new PGlite()),
    catalog,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  t.after(() => models.close());
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.connectProvider(
    account,
    "anthropic",
    "api_key",
    "anthropic-secret",
  );
  await models.connectProvider(account, "fixture", "api_key", "fixture-secret");
  await models.configure(account, { model: "fixture/model" });
  await models.registerWorkspace(account, workspace, "claude");
  const access = await models.authenticate(models.workspaceKey(workspace));
  assert.equal(access.model, "anthropic/claude");
  assert.deepEqual(access.models, ["anthropic/claude"]);

  const app = Fastify();
  registerGateway(app, models, catalog);
  const response = await app.inject({
    method: "POST",
    url: "/model-gateway/v1/messages",
    headers: {
      "x-api-key": models.workspaceKey(workspace),
      "anthropic-version": "2023-06-01",
    },
    payload: {
      model: "anthropic/claude",
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
    },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().content[0].text, "ok");
  assert.deepEqual(requests, [
    {
      path: "/v1/messages",
      apiKey: "anthropic-secret",
      version: "2023-06-01",
      body: {
        model: "claude-upstream",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      },
    },
  ]);
  await app.close();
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

test("does not bill messages/count_tokens requests", async (t) => {
  const provider = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request before replying with a token count.
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ input_tokens: 42 }));
  });
  const listening = once(provider, "listening");
  provider.listen(0, "127.0.0.1");
  await listening;
  t.after(async () => {
    const closed = once(provider, "close");
    provider.close();
    await closed;
  });
  const address = provider.address() as AddressInfo;
  const catalog: GatewayConfig = {
    providers: [
      {
        id: "anthropic-count",
        name: "Anthropic count fixture",
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiFormat: "anthropic",
        auth: "none",
        models: [
          {
            id: "claude",
            name: "Claude fixture",
            upstream: "claude-upstream",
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
  const db = new PGlite();
  const models = new ModelAccounts(
    postgres(db),
    catalog,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  await models.migrate();
  t.after(() => models.close());
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.configure(account, { model: "anthropic-count/claude" });
  await models.setBudget(account, 0.25);
  await models.registerWorkspace(account, workspace, "claude");
  const app = Fastify();
  registerGateway(app, models, catalog);
  const response = await app.inject({
    method: "POST",
    url: "/model-gateway/v1/messages/count_tokens",
    headers: {
      "x-api-key": models.workspaceKey(workspace),
      "anthropic-version": "2023-06-01",
    },
    payload: {
      model: "anthropic-count/claude",
      messages: [{ role: "user", content: "hi" }],
    },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { input_tokens: 42 });
  const report = await models.usageReport(account, { limit: 10 });
  assert.equal(report.entries.length, 0);
  assert.equal(report.spendUsd, 0);
  assert.equal((await models.profile(account)).spendUsd, 0);
  assert.equal(await models.reserve(account, 0.25), true);
  await app.close();
});

test("real Codex streams through the model gateway and resumes the native thread", {
  skip: process.env.WH_CODEX_SMOKE !== "1",
  timeout: 60_000,
}, async (t) => {
  assert.equal(
    execFileSync("codex", ["--version"], { encoding: "utf8" }).trim(),
    "codex-cli 0.172.0",
  );
  const dir = await mkdtemp(join(tmpdir(), "wh-real-codex-"));
  const begin = "Hello from ";
  const end = "the local Codex fixture.";
  const answer = begin + end;
  const release = Promise.withResolvers<void>();
  const received: {
    path: string | undefined;
    model: string;
    stream: boolean;
  }[] = [];
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { model, stream } = JSON.parse(raw);
    received.push({ path: request.url, model, stream });
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }],
    };
    const result = {
      id: "resp_fixture",
      status: "completed",
      output: [message],
      usage: {
        input_tokens: 14,
        output_tokens: 6,
        total_tokens: 20,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (type: string, fields: object) =>
      response.write(`data: ${JSON.stringify({ type, ...fields })}\n\n`);
    send("response.created", {
      response: { ...result, status: "in_progress", output: [] },
    });
    send("response.output_item.added", {
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    });
    send("response.output_text.delta", {
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: begin,
    });
    if (received.length === 1) await release.promise;
    send("response.output_text.delta", {
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: end,
    });
    send("response.output_item.done", { output_index: 0, item: message });
    send("response.completed", { response: result });
    response.end();
  });
  const listening = once(provider, "listening");
  provider.listen(0, "127.0.0.1");
  await listening;
  const catalog: GatewayConfig = {
    providers: [
      {
        id: "fixture",
        name: "Local Codex fixture",
        auth: "none",
        baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
        apiFormat: "openai",
        models: [
          {
            id: "codex",
            name: "Coding fixture",
            upstream: "gpt-5.4",
            reasoning: false,
            efforts: [],
            imageInput: false,
            inputUsdPerMillion: 0,
            outputUsdPerMillion: 0,
          },
        ],
      },
    ],
  };
  const models = new ModelAccounts(
    postgres(new PGlite()),
    catalog,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  const app = Fastify();
  const sessions: CodexSession[] = [];
  t.after(async () => {
    release.resolve();
    for (const session of sessions) session.close();
    const closed = once(provider, "close");
    provider.close();
    provider.closeAllConnections();
    await app.close();
    await closed;
    await models.close();
    await rm(dir, { recursive: true, force: true });
  });
  await models.migrate();
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.configure(account, { model: "fixture/codex" });
  await models.registerWorkspace(account, workspace);
  const key = models.workspaceKey(workspace);
  registerGateway(app, models, catalog);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const {
    home,
    model,
    models: allowed,
  } = await prepareCodexHome(dir, url, key);

  const openSession = async () => {
    const session = new CodexSession({
      cwd: dir,
      stateFile: join(dir, "thread"),
      command: "codex",
      codexHome: home,
      model,
      models: allowed,
      environment: {
        PATH: process.env.PATH,
        WH_MODEL_GATEWAY_KEY: key,
        XDG_CONFIG_HOME: dir,
        XDG_CACHE_HOME: dir,
        XDG_DATA_HOME: dir,
      },
    });
    sessions.push(session);
    assert.equal(
      await session.start(),
      true,
      session.snapshot().notice ?? "Native Codex startup failed",
    );
    return session;
  };
  async function waitFor(
    session: CodexSession,
    predicate: (snapshot: SessionSnapshot) => boolean,
  ) {
    if (predicate(session.snapshot())) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const unsubscribe = session.subscribe(() => {
      const snapshot = session.snapshot();
      if (predicate(snapshot)) resolve();
      else if (
        snapshot.status === "interrupted" ||
        (snapshot.status === "ready" && snapshot.notice)
      )
        reject(new Error(snapshot.notice ?? "Codex disconnected"));
    });
    try {
      await promise;
    } finally {
      unsubscribe();
    }
  }
  const firstPrompt = "Please reply with the fixture text";
  const first = await openSession();
  assert.equal(
    await first.prompt({ id: randomUUID(), text: firstPrompt, files: [] }),
    "accepted",
  );
  await waitFor(
    first,
    (snapshot) =>
      snapshot.status === "running" &&
      snapshot.entries.some(
        (entry) => entry.kind === "assistant" && entry.text === begin,
      ),
  );
  release.resolve();
  await waitFor(
    first,
    (snapshot) =>
      snapshot.status === "ready" &&
      snapshot.entries.some(
        (entry) => entry.kind === "assistant" && entry.text === answer,
      ),
  );
  const threadId = first.nativeSessionId;
  assert.ok(threadId);
  first.close();

  const resumed = await openSession();
  assert.equal(resumed.nativeSessionId, threadId);
  const history = await resumed.history({ direction: "backward", limit: 10 });
  assert.ok(
    history?.entries.some(
      (entry) => entry.kind === "user" && entry.text === firstPrompt,
    ),
  );
  assert.ok(
    history?.entries.some(
      (entry) => entry.kind === "assistant" && entry.text === answer,
    ),
  );
  assert.deepEqual(received, [
    { path: "/v1/responses", model: "gpt-5.4", stream: true },
  ]);
});

test("real Claude Code streams through the model gateway and resumes the native session", {
  skip: process.env.WH_CLAUDE_SMOKE !== "1",
  timeout: 60_000,
}, async (t) => {
  assert.match(
    execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
    /^2\.1\.332\b/,
  );
  const dir = await mkdtemp(join(tmpdir(), "wh-real-claude-"));
  const begin = "Hello from ";
  const end = "the local Claude fixture.";
  const answer = begin + end;
  const release = Promise.withResolvers<void>();
  const received: {
    path: string | undefined;
    model: string;
    stream: boolean;
  }[] = [];
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/messages") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { model, stream } = JSON.parse(raw);
    received.push({ path: request.url, model, stream });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (event: string, data: object) => {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("message_start", {
      type: "message_start",
      message: {
        id: "msg_claude_fixture",
        type: "message",
        role: "assistant",
        model: "claude-upstream",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 14, output_tokens: 0 },
      },
    });
    send("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: begin },
    });
    await release.promise;
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: end },
    });
    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 6 },
    });
    send("message_stop", { type: "message_stop" });
    response.end();
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  const catalog: GatewayConfig = {
    providers: [
      {
        id: "anthropic",
        name: "Local Claude fixture",
        auth: "none",
        baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
        apiFormat: "anthropic",
        models: [
          {
            id: "claude",
            name: "Claude fixture",
            upstream: "claude-upstream",
            reasoning: false,
            efforts: [],
            imageInput: false,
            inputUsdPerMillion: 0,
            outputUsdPerMillion: 0,
          },
        ],
      },
    ],
  };
  const models = new ModelAccounts(
    postgres(new PGlite()),
    catalog,
    "fixture-gateway-secret-with-at-least-32-bytes",
    secretBox("fixture-credential-key-with-at-least-32-bytes"),
  );
  const app = Fastify();
  const sessions: ClaudeSession[] = [];
  t.after(async () => {
    release.resolve();
    for (const session of sessions) session.close();
    const closed = once(provider, "close");
    provider.close();
    provider.closeAllConnections();
    await app.close();
    await closed;
    await models.close();
    await rm(dir, { recursive: true, force: true });
  });
  await models.migrate();
  const account = randomUUID();
  const workspace = randomUUID();
  await models.ensureAccount(account);
  await models.configure(account, { model: "anthropic/claude" });
  await models.registerWorkspace(account, workspace, "claude");
  const key = models.workspaceKey(workspace);
  registerGateway(app, models, catalog);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const prepared = await prepareClaudeEnvironment(dir, url, key);

  const openSession = async () => {
    const session = new ClaudeSession({
      cwd: dir,
      stateFile: join(dir, "claude.session"),
      configDir: prepared.configDir,
      executable: "claude",
      model: prepared.model,
      models: prepared.models,
      environment: {
        ...prepared.environment,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        XDG_CACHE_HOME: dir,
        XDG_DATA_HOME: dir,
      },
      mcpServers: [],
    });
    sessions.push(session);
    assert.equal(
      await session.start(),
      true,
      session.snapshot().notice ?? "Native Claude startup failed",
    );
    return session;
  };
  async function waitFor(
    session: ClaudeSession,
    predicate: (snapshot: SessionSnapshot) => boolean,
  ) {
    if (predicate(session.snapshot())) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const unsubscribe = session.subscribe(() => {
      const snapshot = session.snapshot();
      if (predicate(snapshot)) resolve();
      else if (
        snapshot.status === "interrupted" ||
        (snapshot.status === "ready" && snapshot.notice)
      )
        reject(new Error(snapshot.notice ?? "Claude Code disconnected"));
    });
    try {
      await promise;
    } finally {
      unsubscribe();
    }
  }
  const firstPrompt = "Reply with only the fixture text.";
  const first = await openSession();
  assert.equal(
    await first.prompt({ id: randomUUID(), text: firstPrompt, files: [] }),
    "accepted",
  );
  await waitFor(
    first,
    (snapshot) =>
      snapshot.status === "running" &&
      snapshot.entries.some(
        (entry) => entry.kind === "assistant" && entry.text === begin,
      ),
  );
  release.resolve();
  await waitFor(
    first,
    (snapshot) =>
      snapshot.status === "ready" &&
      snapshot.entries.some(
        (entry) => entry.kind === "assistant" && entry.text === answer,
      ),
  );
  const sessionId = first.nativeSessionId;
  assert.ok(sessionId);
  first.close();

  const resumed = await openSession();
  assert.equal(resumed.nativeSessionId, sessionId);
  const history = await resumed.history({ direction: "backward", limit: 10 });
  assert.ok(
    history?.entries.some(
      (entry) => entry.kind === "user" && entry.text === firstPrompt,
    ),
  );
  assert.ok(
    history?.entries.some(
      (entry) => entry.kind === "assistant" && entry.text === answer,
    ),
  );
  assert.ok(received.length > 0);
  assert.ok(
    received.every(
      (request) =>
        request.path === "/v1/messages" &&
        request.model === "claude-upstream" &&
        request.stream,
    ),
  );
});
