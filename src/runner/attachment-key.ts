import { createHash } from "node:crypto";
import type { PromptFileInput } from "../shared/session.ts";

/**
 * Idempotency helpers for submitted prompts. Attachment payloads are hashed
 * instead of embedded so the per-session request map keeps only a digest of up
 * to four base64 files per entry.
 */
export function promptRequestKey(input: {
  readonly text: string;
  readonly files: readonly Pick<PromptFileInput, "name" | "mime" | "data">[];
}): string {
  // Serialize the whole request instead of joining fields with NUL bytes:
  // prompt text, file names, and MIME types are arbitrary strings, so a
  // delimiter can collide two different submissions into one idempotency key.
  const hash = createHash("sha256").update(
    JSON.stringify([
      input.text,
      input.files.map((file) => [file.name, file.mime, file.data]),
    ]),
  );
  return hash.digest("base64url");
}

const maxRememberedRequests = 256;

/** Dedupe retries for a session's lifetime without growing without bound. */
export function rememberRequest(
  requests: Map<string, string>,
  id: string,
  key: string,
): void {
  requests.set(id, key);
  while (requests.size > maxRememberedRequests) {
    const oldest = requests.keys().next().value;
    if (oldest === undefined) return;
    requests.delete(oldest);
  }
}
