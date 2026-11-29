import { z } from "zod";
import { harnessId } from "./harness.ts";
import { workspaceId } from "./portal.ts";

export const runtimeDiagnostic = z.object({
  status: z.enum(["stopped", "running"]),
  runner: z.enum(["ok", "unavailable", "stopped"]),
  image: z.string().nullable(),
  harness: harnessId,
});
export type RuntimeDiagnostic = z.infer<typeof runtimeDiagnostic>;

/** Trusted account-API registration consumed only over the private runtime socket. */
export const workspaceRegistrationInput = z
  .object({
    id: workspaceId,
    harness: harnessId,
    autoStop: z.boolean(),
    accountId: z.uuid(),
  })
  .strict();

export type WorkspaceRegistrationInput = z.infer<
  typeof workspaceRegistrationInput
>;
