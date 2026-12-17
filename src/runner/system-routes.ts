import { runnerDiagnostic } from "../shared/session.ts";
import {
  harnessSettingInput,
  harnessSettingsResponse,
} from "../shared/settings.ts";
import { testDefaultBundle } from "./defaults.ts";
import { type RunnerContext, sendError } from "./route-context.ts";

export function registerSystemRoutes(ctx: RunnerContext) {
  const { app, sessions, defaults, harness, preparedHarness } = ctx;
  app.get("/api/diagnostic", async () => {
    const mcp = defaults ? await testDefaultBundle(defaults, 2_000) : null;
    return runnerDiagnostic.parse({
      status: "ok",
      nodeVersion: process.version,
      harness,
      harnessVersion: preparedHarness.version,
      bundleVersion: defaults?.version ?? null,
      mcp: mcp ? (mcp.ok ? "ok" : "degraded") : null,
    });
  });

  app.get("/api/settings", async (_request, reply) => {
    try {
      return harnessSettingsResponse.parse(
        await preparedHarness.readSettings(),
      );
    } catch {
      return reply
        .code(502)
        .send(sendError("Harness settings are unavailable."));
    }
  });
  app.post("/api/setting", async (request, reply) => {
    const input = harnessSettingInput.safeParse(request.body);
    if (!preparedHarness.writeSetting)
      return reply
        .code(400)
        .send(sendError(`${preparedHarness.id} exposes no harness settings.`));
    if (!input.success)
      return reply.code(400).send(sendError("Invalid harness setting."));
    if ([...sessions.values()].some((session) => session.busy))
      return reply
        .code(409)
        .send(
          sendError(
            "Wait for active sessions before changing harness settings.",
          ),
        );
    try {
      if (!(await preparedHarness.writeSetting(input.data)))
        return reply.code(400).send(sendError("Unsupported harness setting."));
      await Promise.all(
        [...sessions.values()].map((session) => session.restart()),
      );
      return reply.code(204).send();
    } catch {
      return reply
        .code(502)
        .send(sendError("Harness settings could not be saved."));
    }
  });
}
