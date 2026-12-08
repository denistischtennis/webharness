import { z } from "zod";

export const terminalId = z.uuid();
export const terminalOpenInput = z.object({}).strict();
export const terminalOpenResponse = z.object({
  id: terminalId,
  status: z.enum(["running", "exited"]),
});
export const terminalInput = z
  .object({ data: z.string().min(1).max(1_048_576) })
  .strict();
export const terminalResizeInput = z
  .object({
    cols: z.number().int().min(20).max(2_000),
    rows: z.number().int().min(5).max(600),
  })
  .strict();
export const terminalCloseInput = z.object({}).strict();
export const terminalEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reset") }),
  z.object({ type: z.literal("data"), data: z.string() }),
  z.object({
    type: z.literal("exit"),
    exitCode: z.number().int(),
    signal: z.number().int().nullable(),
  }),
]);

export type TerminalEvent = z.infer<typeof terminalEvent>;
