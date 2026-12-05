import { z } from "zod";
import { sessionName, workspaceSessionId } from "./portal.ts";
import { sessionEntry, workspacePathInput } from "./session.ts";

export const renameSessionInput = z.object({ name: sessionName }).strict();
export const sessionLifecycleInput = z.object({}).strict();
export const deleteSessionInput = z
  .object({ native: z.boolean().default(true) })
  .strict();

export const sessionCreateInput = z
  .object({ folder: workspacePathInput })
  .strict();

export const sessionLifecycleResult = z
  .object({ id: workspaceSessionId })
  .strict();

export const nativeHistoryInput = z
  .object({
    cursor: z.number().int().min(0).optional(),
    direction: z.enum(["forward", "backward"]).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    query: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export const nativeHistoryResponse = z
  .object({
    total: z.number().int().min(0),
    nextCursor: z.number().int().min(0).nullable(),
    entries: z.array(sessionEntry),
    usage: z
      .object({
        used: z.number().int().nonnegative(),
        cost: z.number().nonnegative().nullable(),
      })
      .nullable()
      .default(null),
  })
  .strict();

export type RenameSessionInput = z.infer<typeof renameSessionInput>;
export type DeleteSessionInput = z.infer<typeof deleteSessionInput>;
export type SessionCreateInput = z.infer<typeof sessionCreateInput>;
export type NativeHistoryInput = z.infer<typeof nativeHistoryInput>;
export type NativeHistoryResponse = z.infer<typeof nativeHistoryResponse>;

/** Entries are chronological. A backward cursor is an exclusive end offset. */
export function historyPage(
  entries: readonly z.infer<typeof sessionEntry>[],
  { cursor, direction, limit }: NativeHistoryInput,
): NativeHistoryResponse {
  const total = entries.length;
  const backward = direction === "backward";
  const boundary = Math.min(cursor ?? (backward ? total : 0), total);
  const start = backward ? Math.max(0, boundary - limit) : boundary;
  const end = backward ? boundary : Math.min(start + limit, total);
  return {
    total,
    entries: entries.slice(start, end),
    nextCursor: backward ? start || null : end < total ? end : null,
    usage: null,
  };
}
