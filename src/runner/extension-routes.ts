import { readFile } from "node:fs/promises";
import {
  customSkillInstallInput,
  customSkillRemoveInput,
  globalMcpSyncInput,
  globalToolSyncInput,
  managedExtensions,
  managedExtensionsInput,
} from "../shared/session.ts";
import { toolSyncBodyLimit } from "../shared/tool-package.ts";
import {
  configureDefaultBundle,
  configureGlobalMcps,
  defaultBundleUpgrade,
  installCustomSkill,
  removeCustomSkill,
  rollbackDefaultBundle,
  testDefaultBundle,
  upgradeDefaultBundle,
} from "./defaults.ts";
import { mcpConfig, type RunnerContext, sendError } from "./route-context.ts";
import { configureGlobalTools } from "./tools.ts";

export function registerExtensionRoutes(ctx: RunnerContext) {
  const { app, stateDir, sessions, defaults, mcpServers } = ctx;
  app.get("/api/extensions", async (_request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    return managedExtensions.parse(defaults.extensions);
  });
  app.post("/api/extensions-update", async (request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    const input = managedExtensionsInput.safeParse(request.body);
    if (!input.success)
      return reply
        .code(400)
        .send(sendError("Invalid managed extensions request."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(
          sendError("Wait for active sessions before changing extensions."),
        );
    defaults.extensions = await configureDefaultBundle(
      defaults,
      input.data.enabled,
    );
    mcpServers.splice(
      0,
      mcpServers.length,
      ...mcpConfig.parse(JSON.parse(await readFile(defaults.mcpFile, "utf8"))),
    );
    return managedExtensions.parse(defaults.extensions);
  });
  app.post("/api/custom-skill-install", async (request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    const input = customSkillInstallInput.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send(sendError("Invalid custom Skill ZIP."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(sendError("Wait for active sessions before installing a Skill."));
    try {
      const extensions = await installCustomSkill(defaults, input.data.archive);
      await Promise.all(
        [...sessions.values()].map((session) => session.restart()),
      );
      return managedExtensions.parse(extensions);
    } catch (error) {
      return reply
        .code(400)
        .send(
          sendError(
            error instanceof Error
              ? error.message
              : "Skill installation failed.",
          ),
        );
    }
  });
  app.post("/api/custom-skill-remove", async (request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    const input = customSkillRemoveInput.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send(sendError("Invalid custom Skill."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(sendError("Wait for active sessions before removing a Skill."));
    const extensions = await removeCustomSkill(defaults, input.data.id);
    await Promise.all(
      [...sessions.values()].map((session) => session.restart()),
    );
    return managedExtensions.parse(extensions);
  });
  app.post("/api/global-mcps-sync", async (request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    const input = globalMcpSyncInput.safeParse(request.body);
    if (!input.success)
      return reply
        .code(400)
        .send(sendError("Invalid global MCP configuration."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(
          sendError("Wait for active sessions before changing global MCPs."),
        );
    await configureGlobalMcps(defaults, input.data.archives);
    mcpServers.splice(
      0,
      mcpServers.length,
      ...mcpConfig.parse(JSON.parse(await readFile(defaults.mcpFile, "utf8"))),
    );
    return reply.code(204).send();
  });
  app.post(
    "/api/global-tools-sync",
    { bodyLimit: toolSyncBodyLimit() },
    async (request, reply) => {
      const input = globalToolSyncInput.safeParse(request.body);
      if (!input.success)
        return reply
          .code(400)
          .send(sendError("Invalid global Tool configuration."));
      if ([...sessions.values()].some(({ busy }) => busy))
        return reply
          .code(409)
          .send(
            sendError("Wait for active sessions before changing global Tools."),
          );
      try {
        await configureGlobalTools(stateDir, input.data.tools);
        return reply.code(204).send();
      } catch (error) {
        return reply
          .code(400)
          .send(
            sendError(
              error instanceof Error
                ? error.message
                : "Global Tool configuration failed.",
            ),
          );
      }
    },
  );
  app.post("/api/extensions-test", async (_request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    return testDefaultBundle(defaults);
  });
  app.get("/api/extensions-upgrade-preview", async (_request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    return defaultBundleUpgrade(defaults);
  });
  app.post("/api/extensions-upgrade", async (_request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(sendError("Wait for active sessions before upgrading."));
    return upgradeDefaultBundle(defaults);
  });
  app.post("/api/extensions-rollback", async (_request, reply) => {
    if (!defaults)
      return reply
        .code(404)
        .send(sendError("Managed extensions are unavailable."));
    if ([...sessions.values()].some(({ busy }) => busy))
      return reply
        .code(409)
        .send(sendError("Wait for active sessions before rollback."));
    return rollbackDefaultBundle(defaults);
  });
}
