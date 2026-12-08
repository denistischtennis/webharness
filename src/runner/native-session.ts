import {
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { SessionEntry } from "../shared/session.ts";
import {
  historyPage,
  type NativeHistoryInput,
  type NativeHistoryResponse,
} from "../shared/session-lifecycle.ts";

const sessionFilePattern = /_([0-9a-f-]{36})\.jsonl$/;
// Keep only the most recently read projection. The native file is authoritative.
let cachedHistory:
  | {
      file: string;
      version: string;
      entries: SessionEntry[];
      usage: NativeSessionUsage | null;
    }
  | undefined;

async function findSessionFile(
  root: string,
  sessionId: string,
): Promise<string | null> {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = await findSessionFile(path, sessionId);
      if (found) return found;
    } else if (
      entry.isFile() &&
      sessionFilePattern.exec(entry.name)?.[1] === sessionId
    ) {
      return path;
    }
  }
  return null;
}

/**
 * Whether a name matching the session exists but is not a regular file (a
 * symlink, directory, or other special file). Deletion must refuse those but
 * treat a genuinely missing transcript as already deleted.
 */
async function findBlockedSessionFile(
  root: string,
  sessionId: string,
): Promise<boolean> {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (
      sessionFilePattern.exec(entry.name)?.[1] === sessionId &&
      !entry.isFile()
    )
      return true;
    if (
      entry.isDirectory() &&
      (await findBlockedSessionFile(join(root, entry.name), sessionId))
    )
      return true;
  }
  return false;
}

type NativeBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
};
type NativeUsage = {
  totalTokens?: number;
  cost?: { total?: number };
};
type NativeMessage = {
  role?: string;
  content?: NativeBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: NativeUsage;
};
type NativeLine = {
  type?: string;
  id?: string;
  timestamp?: string;
  summary?: string;
  message?: NativeMessage;
};
export type NativeSessionUsage = { used: number; cost: number | null };

const historyTextLimit = 48_000;
const clip = (text: string) =>
  text.length <= historyTextLimit
    ? text
    : `${text.slice(0, historyTextLimit)}\n[Display limit reached]`;

/** Parse the native omp session file into transcript entries (newest last). */
export function parseOmpSession(
  fileContent: string,
  nativeSessionId: string,
): SessionEntry[] | null {
  return parseOmpSessionDetails(fileContent, nativeSessionId)?.entries ?? null;
}

export interface OmpSessionDetails {
  entries: SessionEntry[];
  usage: NativeSessionUsage | null;
}

export function parseOmpSessionDetails(
  fileContent: string,
  nativeSessionId: string,
): OmpSessionDetails | null {
  const lines = fileContent.split("\n");
  const lastContentLine = lines.findLastIndex((line) => line.trim() !== "");
  let headerMatched = false;
  let usage: NativeSessionUsage | null = null;
  const entries: SessionEntry[] = [];
  const tools = new Map<string, Extract<SessionEntry, { kind: "tool" }>>();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let parsed: NativeLine;
    try {
      parsed = JSON.parse(line) as NativeLine;
    } catch {
      // A live turn appends one line at a time. An incomplete trailing line is
      // expected and must not hide the rest of the transcript.
      if (index === lastContentLine) break;
      return null;
    }
    if (!headerMatched) {
      if (parsed.type === "title") continue;
      if (parsed.type !== "session" || parsed.id !== nativeSessionId)
        return null;
      headerMatched = true;
      continue;
    }
    if (parsed.type === "session") return null;
    if (parsed.type === "compaction") {
      if (parsed.summary)
        entries.push({
          id: parsed.id ?? `compaction-${entries.length}`,
          kind: "assistant",
          text: clip(parsed.summary),
          ...(parsed.timestamp ? { timestamp: parsed.timestamp } : {}),
        });
      continue;
    }
    const message = parsed.message;
    if (parsed.type !== "message" || !message) continue;
    const entryId = parsed.id ?? `entry-${entries.length}`;
    if (message.role === "user") {
      const text = (message.content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");
      const files = (message.content ?? []).flatMap((block, index) => {
        if (block.type !== "image" || !block.mimeType) return [];
        const extension = block.mimeType.split("/").at(-1) || "bin";
        return [
          { name: `image-${index + 1}.${extension}`, mime: block.mimeType },
        ];
      });
      const entry: SessionEntry = {
        id: entryId,
        kind: "user",
        text: clip(text),
        ...(files.length ? { files } : {}),
        ...(parsed.timestamp ? { timestamp: parsed.timestamp } : {}),
      };
      entries.push(entry);
    } else if (message.role === "assistant") {
      if (message.usage) {
        const total = message.usage.totalTokens;
        if (typeof total === "number" && Number.isFinite(total) && total > 0) {
          const cost = message.usage.cost?.total;
          usage = {
            used: Math.round(total),
            cost:
              typeof cost === "number" && Number.isFinite(cost) && cost >= 0
                ? cost
                : null,
          };
        }
      }
      const blocks = message.content ?? [];
      const thinking = blocks
        .filter((block) => block.type === "thinking")
        .map((block) => block.thinking ?? "")
        .join("");
      const stamp = parsed.timestamp ? { timestamp: parsed.timestamp } : {};
      if (thinking)
        entries.push({
          id: `${entryId}-thinking`,
          kind: "thinking",
          text: clip(thinking),
          ...stamp,
        });
      const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");
      if (text)
        entries.push({
          id: entryId,
          kind: "assistant",
          text: clip(text),
          ...stamp,
        });
      for (const block of blocks) {
        if (block.type !== "toolCall" || !block.id || !block.name) continue;
        const tool: Extract<SessionEntry, { kind: "tool" }> = {
          id: block.id,
          kind: "tool",
          title: block.name,
          name: block.name,
          status: "pending",
          input: clip(JSON.stringify(block.arguments ?? {}, null, 2)),
          text: "",
          locations: [],
          ...(parsed.timestamp ? { timestamp: parsed.timestamp } : {}),
        };
        tools.set(block.id, tool);
        entries.push(tool);
      }
    } else if (message.role === "toolResult") {
      const text = clip(
        (message.content ?? [])
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join(""),
      );
      const tool = message.toolCallId
        ? tools.get(message.toolCallId)
        : undefined;
      if (tool) {
        tool.status = message.isError ? "failed" : "completed";
        tool.text = text;
        if (message.toolName) {
          tool.title = message.toolName;
          tool.name = message.toolName;
        }
      } else {
        entries.push({
          id: entryId,
          kind: "tool",
          title: message.toolName ?? "Tool call",
          name: message.toolName ?? "tool",
          status: message.isError ? "failed" : "completed",
          input: "",
          text,
          locations: [],
          ...(parsed.timestamp ? { timestamp: parsed.timestamp } : {}),
        });
      }
    }
  }
  return headerMatched ? { entries, usage } : null;
}

/** Locate the native transcript for a session id, rejecting outside paths. */
async function locateOmpSession(
  agentDir: string,
  nativeSessionId: string,
): Promise<string | null> {
  const root = resolve(agentDir, "sessions");
  const file = await findSessionFile(root, nativeSessionId);
  if (!file) return null;
  const canonicalRoot = await realpath(root);
  const canonicalFile = await realpath(file);
  if (!canonicalFile.startsWith(`${canonicalRoot}${sep}`)) return null;
  return canonicalFile;
}

/** Read one page of the native transcript, optionally filtered by query. */
export async function readOmpSessionPage(
  agentDir: string,
  nativeSessionId: string,
  input: NativeHistoryInput,
): Promise<NativeHistoryResponse | null> {
  const file = await locateOmpSession(agentDir, nativeSessionId);
  if (file === null) return null;
  const info = await stat(file, { bigint: true });
  const version = `${info.ino}:${info.size}:${info.ctimeNs}`;
  let cached =
    cachedHistory?.file === file && cachedHistory.version === version
      ? cachedHistory
      : null;
  if (!cached) {
    const parsed = parseOmpSessionDetails(
      await readFile(file, "utf8"),
      nativeSessionId,
    );
    if (!parsed) return null;
    cached = { file, version, ...parsed };
    cachedHistory = cached;
  }
  const needle = input.query?.toLocaleLowerCase();
  const matches = needle
    ? cached.entries.filter((entry) =>
        [
          entry.kind === "tool"
            ? `${entry.title} ${entry.text} ${entry.input}`
            : entry.text,
        ]
          .join(" ")
          .toLocaleLowerCase()
          .includes(needle),
      )
    : cached.entries;
  return { ...historyPage(matches, input), usage: cached.usage };
}

export async function deleteOmpSession(
  agentDir: string,
  nativeSessionId: string,
): Promise<boolean> {
  const root = resolve(agentDir, "sessions");
  const file = await locateOmpSession(agentDir, nativeSessionId);
  if (file === null) {
    // A genuinely missing transcript is already deleted; only a matching
    // symlink or special file must block deletion.
    return !(await findBlockedSessionFile(root, nativeSessionId));
  }
  if (!parseOmpSession(await readFile(file, "utf8"), nativeSessionId))
    return false;
  if (cachedHistory?.file === file) cachedHistory = undefined;
  await unlink(file);
  await rm(file.slice(0, -".jsonl".length), { recursive: true, force: true });
  const parent = dirname(file);
  await rmdir(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
  });
  return true;
}
