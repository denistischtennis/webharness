import { gitDiffInput } from "../shared/git.ts";
import { readGitDiff, readGitStatus } from "./git.ts";
import { type RunnerContext, sendError } from "./route-context.ts";

export function registerGitRoutes(ctx: RunnerContext) {
  const { app, cwd } = ctx;
  app.post("/api/git-status", async (_request, reply) => {
    try {
      return await readGitStatus(cwd);
    } catch {
      return reply.code(502).send(sendError("Git status is unavailable."));
    }
  });
  app.post("/api/git-diff", async (request, reply) => {
    const input = gitDiffInput.safeParse(request.body);
    if (!input.success)
      return reply.code(400).send(sendError("Invalid Git change request."));
    try {
      return await readGitDiff(cwd, input.data);
    } catch {
      return reply.code(404).send(sendError("Git change not found."));
    }
  });
}
