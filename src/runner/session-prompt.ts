import { basename } from "node:path";
import type {
  ContentBlock,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { fileUri } from "../shared/files.ts";
import {
  isTextFile,
  type PromptInput,
  type SessionSnapshot,
} from "../shared/session.ts";

export function configOptions(
  options: SessionConfigOption[] | null | undefined,
): SessionSnapshot["configOptions"] {
  return (options ?? []).map((option) =>
    option.type === "boolean"
      ? {
          type: "boolean" as const,
          id: option.id,
          name: option.name,
          category: option.category ?? null,
          currentValue: option.currentValue,
        }
      : {
          type: "select" as const,
          id: option.id,
          name: option.name,
          category: option.category ?? null,
          currentValue: option.currentValue,
          options: option.options.flatMap((entry) =>
            "options" in entry ? entry.options : [entry],
          ),
        },
  );
}

export function commands(
  available: {
    name: string;
    description: string;
    input?: { hint: string } | null;
    _meta?: Record<string, unknown> | null;
  }[],
  categories: ReadonlyMap<string, string>,
): SessionSnapshot["commands"] {
  return available.map(({ name, description, input, _meta }) => {
    const candidate = _meta?.category ?? _meta?.source ?? _meta?.kind;
    return {
      name,
      description,
      inputHint: input?.hint ?? null,
      category:
        (typeof candidate === "string" && candidate.trim()
          ? candidate.trim()
          : categories.get(name)) ?? "Commands",
    };
  });
}

/**
 * Builds ACP content for a prompt whose attachments were already written to
 * disk (one path per file, same order). Images stay inline for vision, text
 * files embed their content plus the real URI, other files become links.
 */
export function promptBlocks(
  input: PromptInput,
  paths: readonly string[],
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (input.text) blocks.push({ type: "text", text: input.text });
  input.files.forEach((file, index) => {
    const uri = fileUri(paths[index] ?? file.name);
    if (file.mime.startsWith("image/")) {
      blocks.push({ type: "image", data: file.data, mimeType: file.mime });
    } else if (isTextFile(file)) {
      blocks.push({
        type: "resource",
        resource: {
          uri,
          mimeType: file.mime || "text/plain",
          text: Buffer.from(file.data, "base64").toString("utf8"),
        },
      });
    } else {
      blocks.push({
        type: "resource_link",
        name: basename(file.name),
        uri,
        mimeType: file.mime || "application/octet-stream",
      });
    }
  });
  return blocks;
}
