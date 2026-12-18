import type { ChangeEvent, ClipboardEvent, DragEvent } from "react";
import {
  type Attachment,
  type DraftStore,
  maxFileBytes,
  maxFiles,
  readFile,
} from "./chat-drafts.ts";
import { browserUuid } from "./uuid.ts";

/**
 * Attachment intake for the composer: validates selection size/count and
 * image support, reads files, and appends them to the draft store. The
 * `attachments` count is the component's current draft attachments.
 */
export function useChatAttachments({
  acceptsImages,
  attachments,
  canAttach,
  draftStore,
  setDragActive,
  setError,
}: {
  acceptsImages: boolean | undefined;
  attachments: Attachment[];
  canAttach: boolean;
  draftStore: DraftStore;
  setDragActive: (active: boolean) => void;
  setError: (error: string | null) => void;
}) {
  async function addFiles(selected: File[]) {
    if (!selected.length) return;
    if (!canAttach) {
      setError("This harness does not support file attachments.");
      return;
    }
    if (
      acceptsImages === false &&
      selected.some((file) => file.type.startsWith("image/"))
    ) {
      setError(
        "The selected model does not accept images. Enable Image input for the model or choose a vision-capable model.",
      );
      return;
    }
    if (attachments.length + selected.length > maxFiles) {
      setError(`Attach at most ${maxFiles} files.`);
      return;
    }
    if (selected.some((file) => file.size > maxFileBytes)) {
      setError("Each attachment must be 2 MB or smaller.");
      return;
    }
    try {
      const next: Attachment[] = [];
      for (const file of selected) {
        const id = browserUuid();
        next.push({
          id,
          file: {
            id,
            name: file.name,
            mime: file.type || "application/octet-stream",
            data: await readFile(file),
          },
        });
      }
      draftStore.update((current) => ({
        ...current,
        attachments: [...current.attachments, ...next].slice(0, maxFiles),
      }));
      setError(null);
    } catch {
      setError("The selected file could not be read.");
    }
  }

  async function attach(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    await addFiles(selected);
  }

  function pasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const selected = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (!selected.length) return;
    event.preventDefault();
    void addFiles(selected);
  }

  function fileDrag(event: DragEvent<HTMLElement>): boolean {
    return Array.from(event.dataTransfer.types).includes("Files");
  }

  function dropFiles(event: DragEvent<HTMLElement>) {
    if (!fileDrag(event)) return;
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length) void addFiles(files);
  }

  return { addFiles, attach, dropFiles, fileDrag, pasteFiles };
}
