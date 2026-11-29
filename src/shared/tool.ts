import { z } from "zod";

export const toolPackageId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const commandName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const relativeEntry = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((part) => part && part !== "." && part !== ".."),
    "Tool entry must be a safe relative path.",
  );

export const toolCommand = z
  .object({ name: commandName, path: relativeEntry })
  .strict();
export const toolPackageMetadata = z
  .object({
    id: toolPackageId,
    name: z.string().min(1).max(200),
    description: z.string().min(1).max(2_000),
    version: z.string().min(1).max(64),
    commands: z.array(toolCommand).min(1).max(50),
    setup: relativeEntry.optional(),
  })
  .strict()
  .superRefine(({ commands }, context) => {
    const names = new Set<string>();
    for (const command of commands) {
      if (names.has(command.name))
        context.addIssue({
          code: "custom",
          message: `Duplicate tool command: ${command.name}`,
          path: ["commands"],
        });
      names.add(command.name);
    }
  });
export type ToolPackageMetadata = z.infer<typeof toolPackageMetadata>;
