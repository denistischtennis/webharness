import type { ServerResponse } from "node:http";

function json(res: ServerResponse, payload: unknown): true {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
  return true;
}

function extensionItems(
  enabled: Record<string, true> = {
    "skill:review": true,
    "mcp:fixture": true,
  },
) {
  return [
    ...["docx", "pdf", "pptx", "xlsx"].map((id) => ({
      id: `skill:${id}`,
      name: id.toUpperCase(),
      kind: "skill",
      description: `${id.toUpperCase()} documents`,
      harnesses: ["omp", "codex", "claude"],
      enabled: enabled[`skill:${id}`] === true,
    })),
    {
      id: "skill:review",
      name: "Review",
      kind: "skill",
      description: "Review changes",
      harnesses: ["omp", "codex", "claude"],
      enabled: enabled["skill:review"] === true,
    },
    {
      id: "mcp:fixture",
      name: "Fixture MCP",
      kind: "mcp",
      description: "Fixture server",
      harnesses: ["omp", "claude"],
      enabled: enabled["mcp:fixture"] === true,
    },
  ];
}

const upgrade = (upgraded: boolean) => ({
  currentVersion: upgraded ? "v2" : "v1",
  availableVersion: "v2",
  changes: upgraded ? [] : [{ id: "skill:review", kind: "changed" }],
  backupAvailable: upgraded,
  rollbackVersion: upgraded ? "v1" : null,
});

export function handleWorkspaceOperationRequest(
  action: string | undefined,
  method: string | undefined,
  body: unknown,
  updateAvailable: boolean,
  res: ServerResponse,
): boolean {
  if (action === "extensions" && method === "GET")
    return json(res, {
      pinnedVersion: "v1",
      availableVersion: updateAvailable ? "v2" : "v1",
      updateAvailable,
      items: extensionItems(),
    });
  if (action === "extensions-test" && method === "POST")
    return json(res, {
      ok: true,
      checked: 1,
      results: [{ id: "mcp:fixture", status: "connected", error: null }],
    });
  if (action === "extensions-update" && method === "POST") {
    const values =
      body &&
      typeof body === "object" &&
      "enabled" in body &&
      Array.isArray(body.enabled) &&
      body.enabled.every((value) => typeof value === "string")
        ? body.enabled
        : [];
    const enabled = Object.fromEntries(
      values.map((value) => [value, true] as const),
    ) as Record<string, true>;
    return json(res, {
      pinnedVersion: "v1",
      availableVersion: "v2",
      updateAvailable: true,
      items: extensionItems(enabled),
    });
  }
  if (action === "custom-skill-install" && method === "POST")
    return json(res, {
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
    });
  if (action === "custom-skill-remove" && method === "POST")
    return json(res, {
      pinnedVersion: "v1",
      availableVersion: "v2",
      updateAvailable: true,
      items: [],
    });
  if (action === "extensions-upgrade-preview" && method === "GET")
    return json(res, upgrade(false));
  if (action === "extensions-upgrade" && method === "POST")
    return json(res, upgrade(true));
  if (action === "extensions-rollback" && method === "POST")
    return json(res, upgrade(false));
  if (action === "tasks" && method === "GET")
    return json(res, {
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
    });
  if (action === "tasks-run" && method === "POST")
    return json(res, {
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
    });
  return false;
}
