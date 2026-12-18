import type { PromptFileInput } from "../shared/session.ts";

export const maxFileBytes = 2 * 1024 * 1024;
export const maxFiles = 4;
export type Attachment = { id: string; file: PromptFileInput };
export type SubmittedPrompt = {
  id: string;
  text: string;
  files: PromptFileInput[];
};
export type ComposerDraft = {
  text: string;
  attachments: Attachment[];
  sentAttachments: Map<string, PromptFileInput[]>;
};

export interface DraftStore {
  read(): ComposerDraft;
  subscribe(listener: () => void): () => void;
  update(edit: (draft: ComposerDraft) => ComposerDraft): void;
}

export function createDraft(storageKey?: string): DraftStore {
  let restored = "";
  if (storageKey)
    try {
      restored = window.sessionStorage.getItem(storageKey) ?? "";
    } catch {
      // Storage availability never blocks the composer.
    }
  let value: ComposerDraft = {
    text: restored,
    attachments: [],
    sentAttachments: new Map(),
  };
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(edit: (draft: ComposerDraft) => ComposerDraft) {
      value = edit(value);
      if (storageKey)
        try {
          if (value.text) window.sessionStorage.setItem(storageKey, value.text);
          else window.sessionStorage.removeItem(storageKey);
        } catch {
          // Storage availability never blocks the composer.
        }
      for (const listener of listeners) listener();
    },
  };
}

export type ConversationDrafts = Map<string, DraftStore>;
const notificationStorageKey = "wh.notifications";

export function notificationPreference(): string | null {
  try {
    return window.localStorage.getItem(notificationStorageKey);
  } catch {
    return null;
  }
}

export function persistNotificationPreference(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(notificationStorageKey);
    else window.localStorage.setItem(notificationStorageKey, value);
  } catch {
    // The preference only affects this browser; storage is best-effort.
  }
}
export const historyLimit = 200;
export const draftStorageKey = (base: string) => `wh.draft.v1:${base}`;
export function createConversationDraft(base: string, text = ""): DraftStore {
  const store = createDraft(draftStorageKey(base));
  if (text) store.update((draft) => ({ ...draft, text }));
  return store;
}

export function readFile(file: File): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result);
    const separator = result.indexOf(",");
    if (separator < 0) reject(new Error("The file could not be encoded."));
    else resolve(result.slice(separator + 1));
  };
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
  return promise;
}

export function playCompletionTone(): void {
  try {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(660, context.currentTime);
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.22);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.23);
    oscillator.addEventListener("ended", () => void context.close(), {
      once: true,
    });
  } catch {
    // Audio availability never affects the session stream.
  }
}
export const labels = {
  ready: "Ready",
  running: "Running",
  awaiting_permission: "Awaiting approval",
  interrupted: "Interrupted",
};
