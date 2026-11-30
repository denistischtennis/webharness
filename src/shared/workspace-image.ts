import { z } from "zod";

const imageId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const workspaceDockerfile = z
  .string()
  .min(1)
  .max(64 * 1024);
const contextArchive = z
  .string()
  .base64()
  .max(8 * 1024 * 1024);

export const workspaceImageBuildInput = z
  .object({
    dockerfile: workspaceDockerfile,
    contextZip: contextArchive.nullable().optional(),
    contextName: z.string().trim().min(1).max(200).nullable().optional(),
    activate: z.boolean().default(true),
  })
  .strict();

export const workspaceImageActivationInput = z
  .object({ imageId: imageId.nullable() })
  .strict();

export const workspaceImageBuildResult = z
  .object({
    imageId,
    log: z.string().max(128 * 1024),
  })
  .strict();

export const workspaceImageBuildStatus = z
  .object({
    status: z.enum(["idle", "building", "failed"]),
    log: z.string().max(128 * 1024),
  })
  .strict();

export const workspaceImageHistoryEntry = z
  .object({
    id: z.uuid(),
    imageId,
    createdAt: z.string().datetime(),
    log: z.string().max(128 * 1024),
  })
  .strict();

export const workspaceImageSettings = z
  .object({
    baseImageId: imageId,
    defaultDockerfile: workspaceDockerfile,
    dockerfile: workspaceDockerfile,
    contextName: z.string().max(200).nullable(),
    activeBuildId: z.uuid().nullable(),
    history: z.array(workspaceImageHistoryEntry).max(20),
  })
  .strict();

export const workspaceImageRollbackInput = z
  .object({ buildId: z.uuid() })
  .strict();

export type WorkspaceImageSettings = z.infer<typeof workspaceImageSettings>;
export type WorkspaceImageBuildRequest = z.input<
  typeof workspaceImageBuildInput
>;
