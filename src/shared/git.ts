import { z } from "zod";
import { workspacePathInput } from "./session.ts";

export const gitArea = z.enum(["staged", "unstaged"]);
export const gitChangeKind = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "conflicted",
]);
export const gitChange = z.object({
  path: workspacePathInput,
  previousPath: workspacePathInput.optional(),
  area: gitArea,
  kind: gitChangeKind,
});
export const gitStatusResponse = z.object({
  repository: z.boolean(),
  branch: z.string().max(512).nullable(),
  head: z.string().max(64).nullable(),
  changes: z.array(gitChange).max(2000),
  truncated: z.boolean(),
});
export const gitDiffInput = z
  .object({ path: workspacePathInput, area: gitArea })
  .strict()
  .refine(({ path }) => path.length > 0, {
    message: "A file path is required.",
  });
export const gitDiffResponse = z.object({
  path: workspacePathInput,
  area: gitArea,
  content: z.string().max(512 * 1024),
  binary: z.boolean(),
  truncated: z.boolean(),
});

export type GitChange = z.infer<typeof gitChange>;
export type GitDiffInput = z.infer<typeof gitDiffInput>;
export type GitDiffResponse = z.infer<typeof gitDiffResponse>;
export type GitStatusResponse = z.infer<typeof gitStatusResponse>;
