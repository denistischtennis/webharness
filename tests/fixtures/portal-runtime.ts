import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as probePort } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SessionEntry,
  sessionSnapshot,
} from "../../src/shared/session.ts";
import {
  historyPage,
  nativeHistoryInput,
} from "../../src/shared/session-lifecycle.ts";
import {
  harnessSettingInput,
  harnessSettingsResponse,
} from "../../src/shared/settings.ts";

export async function createPortalRuntime(options?: {
  extensionUpdateAvailable?: boolean;
  eventDelayMs?: number;
  provisioningDelayMs?: number;
}) {
  const root = await mkdtemp(join(tmpdir(), "wh-accounts-"));
  const promisePort = probePort().listen(0, "127.0.0.1");
  await once(promisePort, "listening");
  const { port } = promisePort.address() as AddressInfo;
  promisePort.close();
  await once(promisePort, "close");
  const url = `http://127.0.0.1:${port}`;
  const socket = join(root, "test.sock");
  const toolSource = join(root, "global-tools-source");
  await mkdir(toolSource);
  const modelsFile = join(root, "models.json");
  await writeFile(
    modelsFile,
    JSON.stringify({
      providers: [
        {
          id: "fixture",
          name: "Fixture provider",
          baseUrl: "http://127.0.0.1:1",
          auth: "api_key",
          apiFormat: "openai",
          models: [
            {
              id: "model",
              name: "Fixture model",
              upstream: "fixture-upstream",
              reasoning: true,
              efforts: ["low", "high"],
              imageInput: true,
              contextWindow: 131_072,
              maxOutputTokens: 16_384,
              inputUsdPerMillion: 1,
              outputUsdPerMillion: 2,
            },
          ],
        },
      ],
    }),
  );
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "test",
    WH_API_PORT: `${port}`,
    WH_ACCOUNTS: "1",
    WH_STATE_DIR: join(root, "state"),
    WH_RUNTIME_SOCKET: socket,
    WH_MODELS_FILE: modelsFile,
    WH_GATEWAY_SECRET: "fixture-gateway-secret-with-at-least-32-bytes",
    WH_GLOBAL_TOOLS_SOURCE: toolSource,
    WH_CREDENTIAL_KEY: "fixture-credential-key-with-at-least-32-bytes",
  };
  const running = new Set<string>();
  const forwarded: string[] = [];
  const privateText = "Private workspace transcript";
  const streams = new Map<string, ServerResponse>();
  const sessionModels = new Map<string, string>();
  const fileEntries = new Set(["README.md"]);
  const imageFiles = new Set<string>();
  let treeDelayMs = 0;
  let fileDelayMs = 0;
  const registeredWorkspaces = new Set<string>();
  let approvalMode = "write";
  const extensionUpdateAvailable = options?.extensionUpdateAvailable ?? true;
  const provisioningDelayMs = options?.provisioningDelayMs ?? 0;
  const snapshot = sessionSnapshot.parse({
    workspace: "workspace",
    status: "ready",
    turnId: null,
    entries: [
      { id: "thinking", kind: "thinking", text: "Fixture reasoning" },
      {
        id: "tool",
        kind: "tool",
        title: "Read README",
        name: "read",
        status: "completed",
        input: "README.md",
        text: "Fixture tool output",
        locations: ["README.md"],
        fileLocations: [{ path: "README.md", line: 2 }],
      },
      { id: "fixture-user", kind: "user", text: "Fork this request" },
      { id: "fixture", kind: "assistant", text: privateText },
    ],
    permission: null,
    notice: null,
    capabilities: { steer: true },
    configOptions: [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "fixture/model",
        options: [
          { value: "fixture/model", name: "Fixture model" },
          { value: "fixture/second", name: "Fixture second" },
          { value: "local-browser/coder", name: "Local browser / Coder" },
        ],
      },
      {
        type: "select",
        id: "thinking",
        name: "Thinking level",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "off", name: "Off" },
          { value: "high", name: "High" },
        ],
      },
    ],
    commands: [
      {
        name: "review",
        description: "Review project state and changes",
        inputHint: "[scope]",
        category: "Built-in",
      },
      {
        name: "init",
        description: "Generate AGENTS.md for current codebase",
        inputHint: null,
        category: "Prompts",
      },
      {
        name: "skill:pdf",
        description: "Read, create, and edit PDF files",
        inputHint: null,
        category: "Skills",
      },
    ],
    usage: { used: 1_000, size: 2_000, cost: 0.125 },
    turn: {
      startedAt: "2026-01-01T00:00:00.000Z",
      durationMs: 2_500,
      running: false,
    },
    usageTurns: [
      {
        id: "fixture-turn",
        startedAt: "2026-01-01T00:00:00.000Z",
        durationMs: 2_500,
        tokens: 7_000,
        contextTokens: 7_000,
        contextWindow: 8_000,
        cost: 0.125,
      },
    ],
  });
  const historyEntries: SessionEntry[] = Array.from(
    { length: 501 },
    (_, index) =>
      index === 0
        ? { id: "history-0", kind: "assistant", text: "Oldest stored message" }
        : index === 498
          ? {
              id: "history-thinking",
              kind: "thinking",
              text: "Fixture reasoning",
            }
          : index === 499
            ? {
                id: "history-tool",
                kind: "tool",
                title: "Read README",
                name: "read",
                status: "completed",
                input: "README.md",
                text: "Fixture tool output",
                locations: ["README.md"],
                fileLocations: [{ path: "README.md", line: 2 }],
              }
            : index === 500
              ? { id: "history-500", kind: "assistant", text: privateText }
              : {
                  id: `history-${index}`,
                  kind: "assistant",
                  text: `Stored message ${index}`,
                },
  );
  const mock = createServer(async (req, res) => {
    let requestBody = "";
    for await (const chunk of req) requestBody += String(chunk);
    const path = req.url ?? "";
    forwarded.push(path);
    const [, id, sessionId, action] =
      path.match(
        /^\/api\/workspaces\/([\w-]+)(?:\/sessions\/([\w-]+))?(?:\/(.+))?$/,
      ) ?? [];
    if (path === "/api/workspaces/register" && req.method === "POST") {
      forwarded.push(`registration:${requestBody}`);
      const registration = JSON.parse(requestBody) as { id?: unknown };
      if (provisioningDelayMs) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, provisioningDelayMs);
        await promise;
      }
      if (typeof registration.id === "string")
        registeredWorkspaces.add(registration.id);
      return res.writeHead(204).end();
    }
    if (action === "image-build" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          imageId: `sha256:${"1".repeat(64)}`,
          log: "fixture image built",
        }),
      );
    }
    if (action === "image-build" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ status: "idle", log: "" }));
    }
    if (action === "image-activate" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ status: "running" }));
    }
    if (!sessionId && action === "stop" && req.method === "POST") {
      if (id)
        for (const key of running)
          if (key.startsWith(`${id}:`)) running.delete(key);
      return res.writeHead(204).end();
    }
    if (!sessionId && action === "delete" && req.method === "POST") {
      if (id) {
        for (const key of running)
          if (key.startsWith(`${id}:`)) running.delete(key);
        registeredWorkspaces.delete(id);
      }
      return res.writeHead(204).end();
    }
    if (action === "global-mcps-sync" && req.method === "POST")
      return res.writeHead(204).end();
    if (action === "global-tools-sync" && req.method === "POST")
      return res.writeHead(204).end();
    if (
      path === "/api/account/skills/uploaded/download" &&
      req.method === "GET"
    ) {
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="uploaded.zip"',
      );
      return res.end("skill-zip");
    }
    if (path === "/api/account/mcps/pubmed/download" && req.method === "GET") {
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="pubmed.zip"');
      return res.end("mcp-zip");
    }
    if (path === "/api/account/mcps" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "pubmed",
              name: "PubMed",
              description: "Search biomedical literature",
              harnesses: ["omp", "claude"],
              preloaded: true,
              enabled: true,
            },
          ],
        }),
      );
    }
    if (path === "/api/account/mcps" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "pubmed",
              name: "PubMed",
              description: "Search biomedical literature",
              harnesses: ["omp", "claude"],
              preloaded: true,
              enabled: requestBody.includes("pubmed"),
            },
          ],
        }),
      );
    }
    if (path === "/api/account/mcps/install" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "uploaded-mcp",
              name: "Uploaded MCP",
              description: "Uploaded server",
              harnesses: ["omp", "claude"],
              preloaded: false,
              enabled: true,
            },
          ],
        }),
      );
    }
    if (path === "/api/account/mcps/remove" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ workspaceCount: 1, items: [] }));
    }
    if (path === "/api/account/tools/idapro/download" && req.method === "GET") {
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", 'attachment; filename="idapro.zip"');
      return res.end("idapro-zip");
    }
    if (
      path === "/api/account/tools/custom-tool/download" &&
      req.method === "GET"
    ) {
      res.setHeader("Content-Type", "application/zip");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="custom-tool.zip"',
      );
      return res.end("tool-zip");
    }
    if (path === "/api/account/tools" && req.method === "GET") {
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "idapro",
              name: "IDA Pro 9.4",
              description: "Disassembler",
              version: "9.4",
              commands: ["ida", "idat"],
              preloaded: true,
              enabled: true,
            },
          ],
        }),
      );
    }
    if (path === "/api/account/tools" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "idapro",
              name: "IDA Pro 9.4",
              description: "Disassembler",
              version: "9.4",
              commands: ["ida", "idat"],
              preloaded: true,
              enabled: requestBody.includes("idapro"),
            },
          ],
        }),
      );
    }
    if (path === "/api/account/tools/install" && req.method === "PUT") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          workspaceCount: 1,
          items: [
            {
              id: "custom-tool",
              name: "Custom Tool",
              description: "Custom executable",
              version: "1.0.0",
              commands: ["custom-tool"],
              preloaded: false,
              enabled: true,
            },
          ],
        }),
      );
    }
    if (path === "/api/account/tools/remove" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ workspaceCount: 1, items: [] }));
    }
    if (!id) return res.writeHead(404).end();
    const parsedBody: unknown = requestBody ? JSON.parse(requestBody) : null;
    const requestedPath =
      parsedBody &&
      typeof parsedBody === "object" &&
      "path" in parsedBody &&
      typeof parsedBody.path === "string"
        ? parsedBody.path
        : "";
    if (action === "extensions" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          pinnedVersion: "v1",
          availableVersion: extensionUpdateAvailable ? "v2" : "v1",
          updateAvailable: extensionUpdateAvailable,
          items: [
            ...["docx", "pdf", "pptx", "xlsx"].map((id) => ({
              id: `skill:${id}`,
              name: id.toUpperCase(),
              kind: "skill",
              description: `${id.toUpperCase()} documents`,
              harnesses: ["omp", "codex", "claude"],
              enabled: false,
            })),
            {
              id: "skill:review",
              name: "Review",
              kind: "skill",
              description: "Review changes",
              harnesses: ["omp", "codex", "claude"],
              enabled: true,
            },
            {
              id: "mcp:fixture",
              name: "Fixture MCP",
              kind: "mcp",
              description: "Fixture server",
              harnesses: ["omp", "claude"],
              enabled: true,
            },
          ],
        }),
      );
    }
    if (action === "extensions-test" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          ok: true,
          checked: 1,
          results: [{ id: "mcp:fixture", status: "connected", error: null }],
        }),
      );
    }
    if (action === "extensions-update" && req.method === "POST") {
      const enabled = new Set(
        parsedBody &&
          typeof parsedBody === "object" &&
          "enabled" in parsedBody &&
          Array.isArray(parsedBody.enabled) &&
          parsedBody.enabled.every((value) => typeof value === "string")
          ? parsedBody.enabled
          : [],
      );
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          pinnedVersion: "v1",
          availableVersion: "v2",
          updateAvailable: true,
          items: [
            ...["docx", "pdf", "pptx", "xlsx"].map((id) => ({
              id: `skill:${id}`,
              name: id.toUpperCase(),
              kind: "skill",
              description: `${id.toUpperCase()} documents`,
              harnesses: ["omp", "codex", "claude"],
              enabled: enabled.has(`skill:${id}`),
            })),
            {
              id: "skill:review",
              name: "Review",
              kind: "skill",
              description: "Review changes",
              harnesses: ["omp", "codex", "claude"],
              enabled: enabled.has("skill:review"),
            },
            {
              id: "mcp:fixture",
              name: "Fixture MCP",
              kind: "mcp",
              description: "Fixture server",
              harnesses: ["omp", "claude"],
              enabled: enabled.has("mcp:fixture"),
            },
          ],
        }),
      );
    }
    if (action === "custom-skill-install" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          pinnedVersion: "v1",
          availableVersion: "v2",
          updateAvailable: true,
          items: [
            {
              id: "custom:uploaded",
              name: "uploaded",
              kind: "skill",
              description: "Uploaded Skill",
              harnesses: ["omp", "codex", "claude"],
              source: "custom",
              enabled: true,
            },
          ],
        }),
      );
    }
    if (action === "custom-skill-remove" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          pinnedVersion: "v1",
          availableVersion: "v2",
          updateAvailable: true,
          items: [],
        }),
      );
    }
    if (action === "extensions-upgrade-preview" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          currentVersion: "v1",
          availableVersion: "v2",
          changes: [{ id: "skill:review", kind: "changed" }],
          backupAvailable: false,
          rollbackVersion: null,
        }),
      );
    }
    if (action === "extensions-upgrade" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          currentVersion: "v2",
          availableVersion: "v2",
          changes: [],
          backupAvailable: true,
          rollbackVersion: "v1",
        }),
      );
    }
    if (action === "extensions-rollback" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          currentVersion: "v1",
          availableVersion: "v2",
          changes: [{ id: "skill:review", kind: "changed" }],
          backupAvailable: false,
          rollbackVersion: null,
        }),
      );
    }
    if (action === "tasks" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          commands: [{ id: "test", label: "Tests", available: true }],
          latest: [
            {
              id: "fixture-run",
              command: "test",
              startedAt: "2026-01-01T00:00:00.000Z",
              durationMs: 25,
              status: "passed",
              exitCode: 0,
              passed: 2,
              failed: 0,
              skipped: 0,
              output: "2 tests passed",
              locations: [{ path: "README.md", line: 2 }],
              previous: null,
            },
            {
              id: "fixture-previous-run",
              command: "test",
              startedAt: "2025-12-31T23:00:00.000Z",
              durationMs: 50,
              status: "passed",
              exitCode: 0,
              passed: 2,
              failed: 0,
              skipped: 0,
              output: "Earlier test output",
              locations: [],
              previous: null,
            },
          ],
        }),
      );
    }
    if (action === "tasks-run" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          id: "fixture-run",
          command: "test",
          startedAt: new Date().toISOString(),
          durationMs: 25,
          status: "passed",
          exitCode: 0,
          passed: 2,
          failed: 0,
          skipped: 0,
          output: "2 tests passed",
          locations: [{ path: "README.md", line: 2 }],
          previous: null,
        }),
      );
    }
    if (action === "diagnostic" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          status: "running",
          runner: "ok",
          image: null,
          harness: "omp",
          baseImage: `sha256:${"0".repeat(64)}`,
        }),
      );
    }
    if (action === "runner-diagnostic" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          status: "ok",
          nodeVersion: process.version,
          harness: "omp",
          harnessVersion: "19.2.1",
          bundleVersion: "v1",
          mcp: "ok",
        }),
      );
    }
    if (action === "usage" && req.method === "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          budgetUsd: 10,
          spendUsd: 1,
          thresholds: [
            { percent: "50", reached: false },
            { percent: "80", reached: false },
            { percent: "95", reached: false },
          ],
          entries: [
            {
              id: "usage-1",
              at: new Date().toISOString(),
              workspaceId: id,
              model: "fixture/model",
              inputTokens: 100,
              outputTokens: 20,
              costUsd: 0.1,
            },
          ],
        }),
      );
    }
    if (action === "settings" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify(
          harnessSettingsResponse.parse({
            groups: [
              {
                id: "Tool Safety & Approvals",
                label: "Tool Safety & Approvals",
                settings: [
                  {
                    id: "approval-mode",
                    label: "Approval Mode",
                    description: "Choose when OMP asks before tool calls.",
                    scope: "global",
                    type: "select",
                    value: approvalMode,
                    options: [
                      { value: "write", label: "Approve workspace writes" },
                      { value: "yolo", label: "Auto approve (YOLO)" },
                    ],
                  },
                  {
                    id: "bash-override",
                    label: "Bash Override",
                    description: "Override terminal command approvals.",
                    scope: "harness",
                    type: "select",
                    value: "default",
                    options: [
                      { value: "default", label: "Use approval mode" },
                      { value: "prompt", label: "Always ask" },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      );
    }
    if (action === "setting" && req.method === "POST") {
      if (!id || !registeredWorkspaces.has(id)) return res.writeHead(409).end();
      const input = harnessSettingInput.parse(parsedBody);
      if (input.id === "approval-mode" && typeof input.value === "string")
        approvalMode = input.value;
      return res.writeHead(204).end();
    }
    if (action === "busy" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ busy: false }));
    }
    if (action === "git-status") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          repository: true,
          branch: "main",
          head: "0123456789abcdef0123456789abcdef01234567",
          truncated: false,
          changes: [
            { path: "README.md", area: "staged", kind: "modified" },
            { path: "NEW.md", area: "unstaged", kind: "untracked" },
          ],
        }),
      );
    }
    if (action === "git-diff") {
      const area =
        parsedBody &&
        typeof parsedBody === "object" &&
        "area" in parsedBody &&
        parsedBody.area === "staged"
          ? "staged"
          : "unstaged";
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          path: requestedPath,
          area,
          binary: false,
          truncated: false,
          content:
            "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+Fixture workspace\n",
        }),
      );
    }
    if (action === "download") {
      if (imageFiles.has(requestedPath)) {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8ZkWQAAAABJRU5ErkJggg==",
          "base64",
        );
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(png.length),
          "Content-Disposition": "inline",
        });
        return res.end(png);
      }
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Length": "20",
        "Content-Disposition": "attachment; filename*=UTF-8''README.md",
      });
      return res.end("# Fixture workspace\n");
    }
    if (action === "tree") {
      if (treeDelayMs) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, treeDelayMs);
        await promise;
      }
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          path: requestedPath,
          entries:
            requestedPath === ""
              ? [...fileEntries].map((name) => ({
                  name,
                  path: name,
                  kind: "file" as const,
                  size: 16,
                }))
              : [],
        }),
      );
    }
    if (action === "file") {
      if (fileDelayMs) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, fileDelayMs);
        await promise;
      }
      if (imageFiles.has(requestedPath)) {
        res.setHeader("Content-Type", "application/json");
        return res.end(
          JSON.stringify({
            path: requestedPath,
            content: "",
            language: "text",
            mime: "image/png",
            previewKind: "image",
            size: 70,
            truncated: false,
          }),
        );
      }
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          path: requestedPath,
          content:
            "# Fixture workspace\n\n| Feature | Ready |\n| --- | --- |\n| Files | yes |\n\n" +
            `Long source line: ${"x".repeat(500)}\n`,
          language: "markdown",
          mime: "text/plain; charset=utf-8",
          previewKind: "text",
          size: 588,
          truncated: false,
        }),
      );
    }
    if (action === "file-events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      streams.set(`file:${sessionId ?? ""}`, res);
      res.write('data: {"event":"connected","path":""}\n\n');
      res.once("close", () => streams.delete(`file:${sessionId ?? ""}`));
      return;
    }
    const sessionKey = sessionId ? `${id}:${sessionId}` : null;
    const currentSnapshot = sessionKey
      ? sessionSnapshot.parse({
          ...snapshot,
          configOptions: snapshot.configOptions.map((option) =>
            option.id === "model" && option.type === "select"
              ? {
                  ...option,
                  currentValue:
                    sessionModels.get(sessionKey) ?? option.currentValue,
                }
              : option,
          ),
        })
      : snapshot;
    if ((action === "prompt" || action === "steer") && sessionKey) {
      running.add(sessionKey);
      const text =
        parsedBody &&
        typeof parsedBody === "object" &&
        "text" in parsedBody &&
        typeof parsedBody.text === "string"
          ? parsedBody.text
          : "";
      const stream = streams.get(`events:${sessionKey}`);
      if (stream && text)
        stream.write(
          `data: ${JSON.stringify({
            ...currentSnapshot,
            status: "running",
            turnId:
              parsedBody &&
              typeof parsedBody === "object" &&
              "id" in parsedBody &&
              typeof parsedBody.id === "string"
                ? parsedBody.id
                : crypto.randomUUID(),
            entries: [
              ...currentSnapshot.entries,
              { id: crypto.randomUUID(), kind: "user", text },
            ],
          })}\n\n`,
        );
    }
    if (action === "config" && sessionKey) {
      const id =
        parsedBody && typeof parsedBody === "object" && "id" in parsedBody
          ? parsedBody.id
          : undefined;
      const value =
        parsedBody && typeof parsedBody === "object" && "value" in parsedBody
          ? parsedBody.value
          : undefined;
      if (id !== "model" || typeof value !== "string")
        return res.writeHead(400).end();
      sessionModels.set(sessionKey, value);
      const updated = sessionSnapshot.parse({
        ...currentSnapshot,
        configOptions: currentSnapshot.configOptions.map((option) =>
          option.id === "model" && option.type === "select"
            ? { ...option, currentValue: value }
            : option,
        ),
      });
      streams
        .get(`events:${sessionKey}`)
        ?.write(`data: ${JSON.stringify(updated)}\n\n`);
      return res.writeHead(204).end();
    }
    if (action === "delete" && sessionKey) {
      running.delete(sessionKey);
      return res.writeHead(204).end();
    }
    if (action === "history" && sessionKey) {
      const input = nativeHistoryInput.parse(parsedBody);
      const query = input.query?.toLowerCase();
      const entries = query
        ? historyEntries.filter(({ text }) =>
            text.toLowerCase().includes(query),
          )
        : historyEntries;
      const history = historyPage(entries, input);
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(history));
    }
    if (action === "activity") {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          sessions: [...running]
            .filter((key) => key.startsWith(`${id}:`))
            .map((key) => ({
              sessionId: key.slice(id.length + 1),
              status: currentSnapshot.status,
              tasks: [
                {
                  id: "fixture-task",
                  content: "Review workspace activity",
                  status: "in_progress",
                  priority: "high",
                  phase: "Implementation",
                  agentId: "fixture-subagent",
                  dependsOn: [],
                  blockedBy: null,
                },
              ],
              subagents: [
                {
                  id: "fixture-subagent",
                  agent: "scout",
                  task: "Inspect task visibility",
                  status: "running",
                  parentId: null,
                  currentTool: "read",
                  currentStep: "Reading projections",
                  completionPercent: 40,
                  recentTools: ["grep"],
                  output: null,
                  error: null,
                  model: "fixture/model",
                  tokens: 120,
                  contextTokens: 80,
                  contextWindow: 1000,
                  cost: 0.01,
                  durationMs: 1000,
                  controls: {
                    cancel: false,
                    steer: false,
                    retry: false,
                    priority: false,
                  },
                },
              ],
            })),
        }),
      );
    }
    if (action === "events" && sessionKey) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      streams.set(`events:${sessionKey}`, res);
      const send = () =>
        res.write(`data: ${JSON.stringify(currentSnapshot)}\n\n`);
      if (options?.eventDelayMs) setTimeout(send, options.eventDelayMs);
      else send();
      res.once("close", () => streams.delete(`events:${sessionKey}`));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (action === "session" && sessionKey && running.has(sessionKey))
      return res.end(JSON.stringify(currentSnapshot));
    if ((action === "prompt" || action === "steer") && sessionKey)
      return res.writeHead(202).end();
    const workspaceRunning = [...running].some((key) =>
      key.startsWith(`${id}:`),
    );
    return res.end(
      JSON.stringify({ status: workspaceRunning ? "running" : "stopped" }),
    );
  });

  await once(mock.listen(socket), "listening");
  const bootstrap = spawn(
    process.execPath,
    ["src/server/bootstrap.ts", "admin"],
    { env },
  );
  const chunks: Buffer[] = [];
  bootstrap.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const [exitCode] = await once(bootstrap, "close");
  const invitation = Buffer.concat(chunks).toString().trim().split("\n").at(-1);
  if (exitCode !== 0 || !invitation || !/^[\w-]{43}$/.test(invitation)) {
    mock.close();
    await rm(root, { recursive: true, force: true });
    throw new Error("Operator bootstrap did not produce an invitation.");
  }
  let api: ReturnType<typeof spawn>;
  const startApi = async () => {
    api = spawn(process.execPath, ["src/server/api.ts"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const ready = Promise.withResolvers<void>();
    api.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("Workspace API listening")) ready.resolve();
    });
    api.stderr?.resume();
    api.once("error", ready.reject);
    api.once("exit", (code) =>
      ready.reject(new Error(`Accounts API exited (${code}).`)),
    );
    await ready.promise;
  };
  const close = async () => {
    const exited = once(api, "exit");
    if (api.kill()) await exited;
    for (const stream of streams.values()) stream.destroy();
    mock.close();
    mock.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await startApi();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    url,
    invitation,
    privateText,
    forwarded,
    close,
    abortStreams(prefix: "events:" | "file:") {
      for (const [key, stream] of streams)
        if (key.startsWith(prefix)) stream.destroy();
    },
    addFile(name: string) {
      fileEntries.add(name);
      for (const [key, stream] of streams)
        if (key.startsWith("file:"))
          stream.write(
            `data: ${JSON.stringify({ event: "rename", path: name })}\n\n`,
          );
    },
    addImage(name: string) {
      imageFiles.add(name);
      fileEntries.add(name);
      for (const [key, stream] of streams)
        if (key.startsWith("file:"))
          stream.write(
            `data: ${JSON.stringify({ event: "rename", path: name })}\n\n`,
          );
    },
    setTurnRunning(turnId: string) {
      for (const [key, stream] of streams) {
        if (!key.startsWith("events:")) continue;
        stream.write(
          `data: ${JSON.stringify({ ...snapshot, status: "running", turnId })}\n\n`,
        );
      }
    },
    setTurnReady() {
      for (const [key, stream] of streams) {
        if (!key.startsWith("events:")) continue;
        stream.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      }
    },
    setApprovalPending(turnId: string) {
      const pending = {
        ...snapshot,
        status: "awaiting_permission" as const,
        turnId,
        permission: {
          id: crypto.randomUUID(),
          title: "Run fixture tool",
          options: [
            { id: "allow", label: "Allow", kind: "allow_once" as const },
          ],
        },
      };
      for (const [key, stream] of streams) {
        if (!key.startsWith("events:")) continue;
        stream.write(`data: ${JSON.stringify(pending)}\n\n`);
      }
    },
    setTreeDelay(delayMs: number) {
      treeDelayMs = delayMs;
    },
    setFileDelay(delayMs: number) {
      fileDelayMs = delayMs;
    },
    openStream(path: string, cookie: string) {
      const opened = Promise.withResolvers<string>();
      const closed = Promise.withResolvers<{
        aborted: boolean;
        complete: boolean;
        error: string | null;
      }>();
      const stream = request(
        `${url}${path}`,
        { headers: { cookie } },
        (response) => {
          if (response.statusCode !== 200)
            opened.reject(new Error(`Stream returned ${response.statusCode}.`));
          response.once("data", (chunk: Buffer) =>
            opened.resolve(chunk.toString()),
          );
          let error: string | null = null;
          let aborted = false;
          response.once("aborted", () => {
            aborted = true;
          });
          response.once("error", (failure: NodeJS.ErrnoException) => {
            error = failure.code ?? failure.message;
            opened.reject(failure);
          });
          response.once("close", () =>
            closed.resolve({ aborted, complete: response.complete, error }),
          );
        },
      );
      stream.on("error", opened.reject);
      stream.end();
      return {
        opened: opened.promise,
        closed: closed.promise,
        close: () => stream.destroy(),
      };
    },
  };
}
