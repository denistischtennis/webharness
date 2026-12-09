import { z } from "zod";
import { harnessId } from "./harness.ts";

/** Native reasoning efforts an account-level default may select. */
export const reasoningEffortValues: readonly string[] = [
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const settingValue = z.union([
  z.boolean(),
  z.string().max(256),
  z.number().finite(),
  z.array(z.string().max(64)).max(16),
]);

const settingBase = {
  id: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  description: z.string().max(500),
  scope: z.enum(["global", "harness"]),
};
const settingChoice = z.object({
  value: z.string().max(64),
  label: z.string().min(1).max(100),
});

export const harnessSetting = z.discriminatedUnion("type", [
  z.object({ ...settingBase, type: z.literal("boolean"), value: z.boolean() }),
  z.object({
    ...settingBase,
    type: z.literal("select"),
    value: z.string(),
    options: z.array(settingChoice).min(1).max(32),
  }),
  z.object({
    ...settingBase,
    type: z.literal("number"),
    value: z.number().finite(),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().positive(),
  }),
  z.object({
    ...settingBase,
    type: z.literal("ordered"),
    value: z.array(z.string()).min(1).max(16),
    options: z.array(settingChoice).min(1).max(16),
  }),
]);

export const harnessSettingsResponse = z
  .object({
    groups: z.array(
      z.object({
        id: z.string().min(1).max(100),
        label: z.string().min(1).max(100),
        settings: z.array(harnessSetting),
      }),
    ),
  })
  .strict();

export const harnessSettingInput = z
  .object({ id: z.string().min(1).max(100), value: settingValue })
  .strict();

export const accountSettingInput = harnessSettingInput.extend({
  harness: harnessId.nullable(),
});

export const accountSettingsResponse = z
  .object({
    global: z.array(harnessSettingsResponse.shape.groups.element),
    harnesses: z.array(
      z.object({
        id: z.string().min(1).max(32),
        name: z.string().min(1).max(80),
        groups: z.array(harnessSettingsResponse.shape.groups.element),
      }),
    ),
  })
  .strict();

export type HarnessSetting = z.infer<typeof harnessSetting>;
export type HarnessSettingsResponse = z.infer<typeof harnessSettingsResponse>;
export type HarnessSettingInput = z.infer<typeof harnessSettingInput>;
export type SettingValue = z.infer<typeof settingValue>;
export type AccountSettingsResponse = z.infer<typeof accountSettingsResponse>;

export function settingAccepts(
  setting: HarnessSetting,
  value: SettingValue,
): boolean {
  if (setting.type === "boolean") return typeof value === "boolean";
  if (setting.type === "number")
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= setting.min &&
      value <= setting.max
    );
  if (setting.type === "ordered") {
    if (!Array.isArray(value) || value.length !== setting.options.length)
      return false;
    const allowed = new Set(setting.options.map(({ value: option }) => option));
    return (
      new Set(value).size === value.length &&
      value.every((entry) => allowed.has(entry))
    );
  }
  return (
    typeof value === "string" &&
    setting.options.some(({ value: option }) => option === value)
  );
}

export function updateSettingsResponse(
  response: HarnessSettingsResponse,
  input: HarnessSettingInput,
): HarnessSettingsResponse | null {
  const setting = response.groups
    .flatMap(({ settings }) => settings)
    .find(({ id }) => id === input.id);
  if (!setting || !settingAccepts(setting, input.value)) return null;
  return {
    groups: response.groups.map((group) => ({
      ...group,
      settings: group.settings.map((candidate) =>
        candidate.id === input.id
          ? ({ ...candidate, value: input.value } as HarnessSetting)
          : candidate,
      ),
    })),
  };
}
