import { z } from "zod";

const storageKey = "wh.interface-preferences.v1";

export const interfacePreferences = z.object({
  keepToolCallsCollapsed: z.boolean(),
  expandThinking: z.boolean(),
  hideToolActivityWhileWorking: z.boolean(),
  showToolCallsOutsideProcess: z.boolean(),
  neverFoldToolActivity: z.boolean(),
  completionSound: z.boolean(),
  activeRunDelivery: z.enum(["steering", "followUp"]),
});

export type InterfacePreferences = z.infer<typeof interfacePreferences>;

export const defaultInterfacePreferences: InterfacePreferences = {
  keepToolCallsCollapsed: true,
  expandThinking: false,
  hideToolActivityWhileWorking: false,
  showToolCallsOutsideProcess: true,
  neverFoldToolActivity: false,
  completionSound: false,
  activeRunDelivery: "steering",
};

export function readInterfacePreferences(
  storage?: Pick<Storage, "getItem">,
): InterfacePreferences {
  try {
    const stored = (storage ?? window.localStorage).getItem(storageKey);
    if (!stored) return defaultInterfacePreferences;
    return interfacePreferences.parse({
      ...defaultInterfacePreferences,
      ...JSON.parse(stored),
    });
  } catch {
    return defaultInterfacePreferences;
  }
}

export function writeInterfacePreferences(
  value: InterfacePreferences,
  storage?: Pick<Storage, "setItem">,
): boolean {
  try {
    (storage ?? window.localStorage).setItem(
      storageKey,
      JSON.stringify(interfacePreferences.parse(value)),
    );
    return true;
  } catch {
    return false;
  }
}
