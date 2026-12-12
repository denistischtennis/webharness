import { z } from "zod";
import { harnessId } from "./harness.ts";
import {
  workspaceId,
  workspaceIsolation,
  workspacePortMapping,
} from "./portal.ts";

export const runtimeDiagnostic = z.object({
  status: z.enum(["stopped", "running"]),
  runner: z.enum(["ok", "unavailable", "stopped"]),
  image: z.string().nullable(),
  baseImage: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  harness: harnessId,
});
export type RuntimeDiagnostic = z.infer<typeof runtimeDiagnostic>;

/** Trusted account-API registration consumed only over the private runtime socket. */
export const workspaceRegistrationInput = z
  .object({
    id: workspaceId,
    harness: harnessId,
    isolation: workspaceIsolation.default("sandbox"),
    autoStop: z.boolean(),
    accountId: z.uuid(),
    ports: z.array(workspacePortMapping).default([]),
    vpnEnabled: z.boolean().default(false),
    vpnConfig: z.string().default(""),
    vpnAuth: z.string().default(""),
  })
  .strict();

export type WorkspaceRegistrationInput = z.infer<
  typeof workspaceRegistrationInput
>;
