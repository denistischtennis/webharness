import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  Bell,
  BellOff,
  Bot,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Code2,
  Copy,
  Download,
  FileDiff,
  FilePenLine,
  FilePlus2,
  Files,
  FileText,
  Globe2,
  Layers,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minimize2,
  Paperclip,
  RotateCw,
  Search,
  Shield,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type HarnessDescriptor, harnessRegistry } from "../shared/harness.ts";
import type { ModelCatalog, WorkspaceUsage } from "../shared/portal.ts";
import {
  type PromptFileInput,
  type SessionEntry,
  type SessionSnapshot,
  sessionSnapshot,
  type WorkspaceFileLocation,
  workspaceFileSearchResponse,
} from "../shared/session.ts";
import {
  type NativeHistoryInput,
  nativeHistoryInput,
  nativeHistoryResponse,
} from "../shared/session-lifecycle.ts";
import { conversationNotification } from "./notifications.ts";
import {
  type InterfacePreferences,
  readInterfacePreferences,
} from "./preferences.ts";
import { transcriptRows } from "./process.ts";
import { mergeTranscript, pendingTranscriptEntries } from "./transcript.ts";
import { browserUuid } from "./uuid.ts";

const maxFileBytes = 2 * 1024 * 1024;
const maxFiles = 4;
type Attachment = { id: string; file: PromptFileInput };
type SubmittedPrompt = {
  id: string;
  text: string;
  files: PromptFileInput[];
};
type ComposerDraft = {
  text: string;
  attachments: Attachment[];
  sentAttachments: Map<string, PromptFileInput[]>;
};

interface DraftStore {
  read(): ComposerDraft;
  subscribe(listener: () => void): () => void;
  update(edit: (draft: ComposerDraft) => ComposerDraft): void;
}

function createDraft(storageKey?: string): DraftStore {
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

function notificationPreference(): string | null {
  try {
    return window.localStorage.getItem(notificationStorageKey);
  } catch {
    return null;
  }
}

function persistNotificationPreference(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(notificationStorageKey);
    else window.localStorage.setItem(notificationStorageKey, value);
  } catch {
    // The preference only affects this browser; storage is best-effort.
  }
}
const historyLimit = 200;
const draftStorageKey = (base: string) => `wh.draft.v1:${base}`;
export function createConversationDraft(base: string, text = ""): DraftStore {
  const store = createDraft(draftStorageKey(base));
  if (text) store.update((draft) => ({ ...draft, text }));
  return store;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function downloadText(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ContextControl({
  snapshot,
  usage,
  modelCapacity,
  canCompact,
  compacting,
  onCompact,
}: {
  snapshot: SessionSnapshot;
  usage?: WorkspaceUsage;
  modelCapacity?: { contextWindow?: number; maxOutputTokens?: number };
  canCompact: boolean;
  compacting: boolean;
  onCompact: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const rows = snapshot.usageTurns;
  const sessionCost = rows.reduce((sum, turn) => sum + (turn.cost ?? 0), 0);
  const sessionTokens = rows.reduce((sum, turn) => sum + (turn.tokens ?? 0), 0);
  const sessionDuration = rows.reduce((sum, turn) => sum + turn.durationMs, 0);
  const configuredContextWindow = modelCapacity?.contextWindow;
  // The agent-reported window is authoritative; the model catalog can lag
  // behind a model switch.
  const contextWindow = snapshot.usage?.size ?? configuredContextWindow;
  const contextPercent =
    snapshot.usage && contextWindow
      ? (snapshot.usage.used / contextWindow) * 100
      : null;
  const ringPercent = Math.min(100, Math.max(0, contextPercent ?? 0));
  const ringTone =
    ringPercent > 90
      ? "var(--danger)"
      : ringPercent > 70
        ? "var(--warning)"
        : "var(--muted)";
  const circumference = 2 * Math.PI * 8;
  function exportUsage(format: "json" | "csv") {
    if (format === "json") {
      downloadText(
        "session-usage.json",
        "application/json",
        `${JSON.stringify({ session: { tokens: sessionTokens, cost: sessionCost, durationMs: sessionDuration }, account: usage?.account ?? null, workspace: usage?.workspace ?? null, turns: rows }, null, 2)}\n`,
      );
      return;
    }
    const quote = (value: unknown) =>
      `"${String(value ?? "").replaceAll('"', '""')}"`;
    const csv = [
      [
        "id",
        "startedAt",
        "durationMs",
        "tokens",
        "contextTokens",
        "contextWindow",
        "cost",
      ],
      ...rows.map((turn) => [
        turn.id,
        turn.startedAt,
        turn.durationMs,
        turn.tokens,
        turn.contextTokens,
        turn.contextWindow,
        turn.cost,
      ]),
    ]
      .map((row) => row.map(quote).join(","))
      .join("\n");
    downloadText("session-usage.csv", "text/csv", `${csv}\n`);
  }
  return (
    <div className="context-control">
      <button
        type="button"
        className="context-ring-button"
        aria-label="Context information"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          snapshot.usage
            ? contextWindow
              ? `${Math.round(ringPercent)}% · ${snapshot.usage.used.toLocaleString()} / ${contextWindow.toLocaleString()} tokens`
              : `${snapshot.usage.used.toLocaleString()} tokens used`
            : contextWindow
              ? `Context window · ${contextWindow.toLocaleString()} tokens`
              : "Context information"
        }
        onClick={() => setOpen((value) => !value)}
      >
        {compacting ? (
          <LoaderCircle className="context-ring-spinner" size={17} />
        ) : (
          <span className="context-ring" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 20 20" aria-hidden="true">
              <circle
                cx="10"
                cy="10"
                r="8"
                fill="none"
                stroke="var(--border)"
                strokeWidth="2.5"
              />
              {contextPercent !== null && (
                <circle
                  cx="10"
                  cy="10"
                  r="8"
                  fill="none"
                  stroke={ringTone}
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={circumference * (1 - ringPercent / 100)}
                  transform="rotate(-90 10 10)"
                />
              )}
            </svg>
            <span style={{ color: ringTone }}>
              {contextPercent === null ? "–" : Math.round(ringPercent)}
            </span>
          </span>
        )}
      </button>
      {open && (
        <section
          className="context-popover"
          role="dialog"
          aria-label="Context information"
        >
          <header>
            <strong>Context</strong>
            {contextPercent !== null && (
              <span style={{ color: ringTone }}>
                {Math.round(ringPercent)}%
              </span>
            )}
          </header>
          {snapshot.usage || contextWindow ? (
            <div className="context-usage">
              <strong>
                {snapshot.usage
                  ? contextWindow
                    ? `${snapshot.usage.used.toLocaleString()} / ${contextWindow.toLocaleString()}`
                    : `${snapshot.usage.used.toLocaleString()} tokens used`
                  : contextWindow?.toLocaleString()}
              </strong>
              {snapshot.usage && contextWindow && (
                <span className="context-meter">
                  <span
                    style={{ width: `${ringPercent}%`, background: ringTone }}
                  />
                </span>
              )}
              <small>
                {contextWindow
                  ? `Window ${contextWindow.toLocaleString()} tokens`
                  : "Context window not reported by the agent yet."}
                {modelCapacity?.maxOutputTokens
                  ? ` · Max output ${modelCapacity.maxOutputTokens.toLocaleString()}`
                  : ""}
              </small>
            </div>
          ) : (
            <p className="context-unavailable">
              Live context usage is unavailable.
            </p>
          )}
          <dl className="context-stats">
            <div>
              <dt>Turns</dt>
              <dd>{rows.length.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Session tokens</dt>
              <dd>{sessionTokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Session cost</dt>
              <dd>${sessionCost.toFixed(4)}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{formatDuration(sessionDuration)}</dd>
            </div>
            {usage && (
              <div>
                <dt>Workspace spend</dt>
                <dd>${usage.workspace.spendUsd.toFixed(4)}</dd>
              </div>
            )}
            {usage && (
              <div>
                <dt>Account spend</dt>
                <dd>${usage.account.spendUsd.toFixed(4)}</dd>
              </div>
            )}
            {usage?.account.budgetUsd !== null &&
              usage?.account.budgetUsd !== undefined && (
                <div>
                  <dt>Budget remaining</dt>
                  <dd>
                    $
                    {Math.max(
                      0,
                      usage.account.budgetUsd - usage.account.spendUsd,
                    ).toFixed(4)}
                  </dd>
                </div>
              )}
          </dl>
          {canCompact && (
            <button
              type="button"
              className="context-compact"
              disabled={compacting || snapshot.status !== "ready"}
              onClick={() => {
                setOpen(false);
                void onCompact();
              }}
            >
              {compacting ? "Compacting…" : "Compact context"}
            </button>
          )}
          <div className="context-actions">
            <button type="button" onClick={() => exportUsage("json")}>
              Export JSON
            </button>
            <button type="button" onClick={() => exportUsage("csv")}>
              Export CSV
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function plainMarkdown(value: string): string {
  return value
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|\W)[*_]([^*_\n]+)[*_](?=\W|$)/g, "$1$2");
}

async function fetchHistory(
  base: string,
  input: NativeHistoryInput,
  signal: AbortSignal,
) {
  const response = await fetch(`${base}/history`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(nativeHistoryInput.parse(input)),
    signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(
      typeof result?.error === "string"
        ? result.error
        : "The stored history could not be read.",
    );
  }
  return nativeHistoryResponse.parse(await response.json());
}

function readFile(file: File): Promise<string> {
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

function playCompletionTone(): void {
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
const labels = {
  ready: "Ready",
  running: "Running",
  awaiting_permission: "Awaiting approval",
  interrupted: "Interrupted",
};

const textAttachmentTypes: Record<string, true> = {
  "application/json": true,
  "application/javascript": true,
  "application/xml": true,
  "application/yaml": true,
  "application/x-yaml": true,
};

function attachmentDataUrl(file: PromptFileInput): string {
  const mime = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(file.mime)
    ? file.mime
    : "application/octet-stream";
  return `data:${mime};base64,${file.data}`;
}

function attachmentText(file: PromptFileInput): {
  text: string;
  clipped: boolean;
} {
  const maxBytes = 8_192;
  const encoded = file.data.slice(0, Math.ceil(maxBytes / 3) * 4);
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return {
    text: new TextDecoder().decode(bytes.subarray(0, maxBytes)),
    clipped: file.data.length > encoded.length,
  };
}

function downloadAttachment(file: PromptFileInput): void {
  const link = document.createElement("a");
  link.href = attachmentDataUrl(file);
  link.download = file.name;
  link.click();
}

function MessageAttachments({
  files,
  payloads,
}: {
  files: NonNullable<Extract<SessionEntry, { kind: "user" }>["files"]>;
  payloads?: PromptFileInput[];
}) {
  return (
    <ul className="message-attachments" aria-label="Attachments">
      {files.map((file) => {
        const payload = file.id
          ? payloads?.find(({ id }) => id === file.id)
          : payloads?.find(
              ({ name, mime }) => name === file.name && mime === file.mime,
            );
        const isText =
          file.mime.startsWith("text/") || file.mime in textAttachmentTypes;
        const preview = payload && isText ? attachmentText(payload) : null;
        return (
          <li
            className="message-attachment"
            key={file.id ?? `${file.name}:${file.mime}`}
          >
            {payload?.mime.startsWith("image/") && (
              <img
                className="message-attachment-image"
                src={attachmentDataUrl(payload)}
                alt={file.name}
                loading="lazy"
              />
            )}
            {payload?.mime.startsWith("audio/") && (
              // biome-ignore lint/a11y/useMediaCaption: arbitrary user attachments have no caption track
              <audio controls src={attachmentDataUrl(payload)} />
            )}
            {payload?.mime.startsWith("video/") && (
              // biome-ignore lint/a11y/useMediaCaption: arbitrary user attachments have no caption track
              <video controls src={attachmentDataUrl(payload)} />
            )}
            {payload?.mime === "application/pdf" && (
              <object
                className="message-attachment-document"
                data={attachmentDataUrl(payload)}
                type="application/pdf"
                aria-label={`Preview ${file.name}`}
              >
                PDF preview unavailable.
              </object>
            )}
            {preview && (
              <pre className="message-attachment-text">
                {preview.text}
                {preview.clipped ? "\n[Preview truncated]" : ""}
              </pre>
            )}
            <div className="message-attachment-meta">
              <Paperclip size={13} />
              <span title={file.name}>{file.name}</span>
              <small>{file.mime || "file"}</small>
              {payload ? (
                <button
                  type="button"
                  aria-label={`Download ${file.name}`}
                  title={`Download ${file.name}`}
                  onClick={() => downloadAttachment(payload)}
                >
                  <Download size={14} />
                </button>
              ) : (
                <small title="Attachment data is not retained after reload">
                  Metadata only
                </small>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ActivityOverview({
  tasks,
  subagents,
  onSubagentAction,
}: Pick<SessionSnapshot, "tasks" | "subagents"> & {
  onSubagentAction: (
    action:
      | { action: "cancel"; id: string }
      | { action: "steer"; id: string; message: string },
  ) => Promise<boolean>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [message, setMessage] = useState("");
  const [agentFilter, setAgentFilter] = useState("all");
  if (!tasks.length && !subagents.length) return null;
  const completedTasks = tasks.filter(({ status }) => status === "completed");
  const activeTasks = tasks.filter(({ status }) => status !== "completed");
  const agents = [...new Set(subagents.map(({ agent }) => agent))].sort();
  const visibleAgents = subagents.filter(
    ({ agent, status }) =>
      (agentFilter === "all" || agent === agentFilter) &&
      (statusFilter === "all" ||
        (statusFilter === "running"
          ? status === "running" || status === "pending"
          : statusFilter === "failed"
            ? status === "failed" || status === "aborted"
            : status === statusFilter)),
  );
  const agentGroups = [
    {
      id: "running",
      label: "Running",
      agents: visibleAgents.filter(
        ({ status }) => status === "running" || status === "pending",
      ),
    },
    {
      id: "completed",
      label: "Completed",
      agents: visibleAgents.filter(({ status }) => status === "completed"),
    },
    {
      id: "failed",
      label: "Failed",
      agents: visibleAgents.filter(
        ({ status }) => status === "failed" || status === "aborted",
      ),
    },
  ];
  const selected = subagents.find(({ id }) => id === selectedId) ?? null;
  const agentRow = (subagent: SessionSnapshot["subagents"][number]) => {
    const depth = subagent.parentId ? 1 : 0;
    return (
      <li data-status={subagent.status} data-depth={depth} key={subagent.id}>
        <button
          type="button"
          className="subagent-row"
          onClick={() => setSelectedId(subagent.id)}
        >
          <span className="activity-status" aria-hidden="true" />
          <span className="activity-content">
            <strong>{subagent.agent}</strong>
            <span>{subagent.task}</span>
            {subagent.currentStep && <small>{subagent.currentStep}</small>}
          </span>
          <small>
            {subagent.currentTool ?? subagent.status.replaceAll("_", " ")}
            {subagent.durationMs !== null &&
              ` · ${formatDuration(subagent.durationMs)}`}
          </small>
        </button>
      </li>
    );
  };
  return (
    <div className="activity-overview">
      {!!tasks.length && (
        <section className="activity-panel" aria-label="Tasks">
          <header>
            <strong>Tasks</strong>
            <span>
              {completedTasks.length}/{tasks.length}
            </span>
          </header>
          {!!activeTasks.length && (
            <ul aria-label="Running tasks">
              {activeTasks.map((task) => (
                <li data-status={task.status} key={task.content}>
                  <span className="activity-status" aria-hidden="true" />
                  <span>{task.content}</span>
                </li>
              ))}
            </ul>
          )}
          {!!completedTasks.length && (
            <details className="activity-completed">
              <summary>Completed · {completedTasks.length}</summary>
              <ul>
                {completedTasks.map((task) => (
                  <li data-status={task.status} key={task.content}>
                    <span className="activity-status" aria-hidden="true" />
                    <span>{task.content}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
      {!!subagents.length && (
        <section className="activity-panel" aria-label="Subagents">
          <header className="activity-panel-header">
            <strong>Subagents</strong>
            <span>{subagents.length}</span>
          </header>
          <div className="activity-filters">
            <label>
              <span>Status</span>
              <select
                aria-label="Filter subagents by status"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.currentTarget.value)}
              >
                <option value="all">All</option>
                <option value="running">Running</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
              </select>
            </label>
            <label>
              <span>Agent</span>
              <select
                aria-label="Filter subagents by agent"
                value={agentFilter}
                onChange={(event) => setAgentFilter(event.currentTarget.value)}
              >
                <option value="all">All agents</option>
                {agents.map((agent) => (
                  <option value={agent} key={agent}>
                    {agent}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {agentGroups.map((group) =>
            group.agents.length ? (
              group.id === "completed" ? (
                <details className="activity-group" key={group.id}>
                  <summary>
                    {group.label} · {group.agents.length}
                  </summary>
                  <ul>{group.agents.map(agentRow)}</ul>
                </details>
              ) : (
                <section
                  className={`activity-group activity-group-${group.id}`}
                  aria-label={`${group.label} agents`}
                  key={group.id}
                >
                  <h3>
                    {group.label} · {group.agents.length}
                  </h3>
                  <ul>{group.agents.map(agentRow)}</ul>
                </section>
              )
            ) : null,
          )}
        </section>
      )}
      {selected && (
        <div className="subagent-details">
          <aside
            className="subagent-dialog"
            role="dialog"
            aria-labelledby="subagent-title"
          >
            <header className="subagent-dialog-header">
              <div className="subagent-dialog-heading">
                <strong id="subagent-title">{selected.agent}</strong>
                <span className="subagent-dialog-status">
                  {selected.status.replaceAll("_", " ")}
                </span>
              </div>
              <button
                type="button"
                className="icon"
                aria-label="Close subagent details"
                onClick={() => setSelectedId(null)}
              >
                <X size={17} />
              </button>
            </header>
            <p>{selected.task}</p>
            <dl className="subagent-dialog-details">
              <dt className="subagent-dialog-term">Parent</dt>
              <dd className="subagent-dialog-value">
                {selected.parentId ?? "Main agent"}
              </dd>
              {selected.currentStep && (
                <>
                  <dt className="subagent-dialog-term">Current step</dt>
                  <dd className="subagent-dialog-value">
                    {selected.currentStep}
                  </dd>
                </>
              )}
              {selected.completionPercent !== null && (
                <>
                  <dt className="subagent-dialog-term">Progress</dt>
                  <dd className="subagent-dialog-value">
                    {selected.completionPercent}%
                  </dd>
                </>
              )}
              {selected.model && (
                <>
                  <dt className="subagent-dialog-term">Model</dt>
                  <dd className="subagent-dialog-value">{selected.model}</dd>
                </>
              )}
              {selected.currentTool && (
                <>
                  <dt className="subagent-dialog-term">Current tool</dt>
                  <dd className="subagent-dialog-value">
                    {selected.currentTool}
                  </dd>
                </>
              )}
              {selected.durationMs !== null && (
                <>
                  <dt className="subagent-dialog-term">Duration</dt>
                  <dd className="subagent-dialog-value">
                    {formatDuration(selected.durationMs)}
                  </dd>
                </>
              )}
              {selected.tokens !== null && (
                <>
                  <dt className="subagent-dialog-term">Tokens</dt>
                  <dd className="subagent-dialog-value">
                    {selected.tokens.toLocaleString()}
                  </dd>
                </>
              )}
              {selected.contextTokens !== null &&
                selected.contextWindow !== null && (
                  <>
                    <dt className="subagent-dialog-term">Context</dt>
                    <dd className="subagent-dialog-value">
                      {selected.contextTokens.toLocaleString()} /{" "}
                      {selected.contextWindow.toLocaleString()}
                    </dd>
                  </>
                )}
              {selected.cost !== null && (
                <>
                  <dt className="subagent-dialog-term">Cost</dt>
                  <dd className="subagent-dialog-value">
                    ${selected.cost.toFixed(4)}
                  </dd>
                </>
              )}
            </dl>
            {!!selected.recentTools.length && (
              <section className="subagent-tools" aria-label="Recent tools">
                <strong>Recent tools</strong>
                {[...new Set(selected.recentTools)].map((tool) => (
                  <code key={tool}>{tool}</code>
                ))}
              </section>
            )}
            {selected.output && <pre>{selected.output}</pre>}
            {selected.error && (
              <div className="notice error">{selected.error}</div>
            )}
            {(selected.controls.cancel || selected.controls.steer) && (
              <div className="subagent-controls">
                {selected.controls.steer && (
                  <label>
                    Message
                    <textarea
                      aria-label="Message subagent"
                      value={message}
                      onChange={(event) =>
                        setMessage(event.currentTarget.value)
                      }
                    />
                  </label>
                )}
                <div>
                  {selected.controls.steer && (
                    <button
                      type="button"
                      className="primary"
                      disabled={!message.trim()}
                      onClick={() =>
                        void onSubagentAction({
                          action: "steer",
                          id: selected.id,
                          message: message.trim(),
                        }).then((accepted) => accepted && setMessage(""))
                      }
                    >
                      Send message
                    </button>
                  )}
                  {selected.controls.cancel && (
                    <button
                      type="button"
                      className="danger-action"
                      onClick={() =>
                        void onSubagentAction({
                          action: "cancel",
                          id: selected.id,
                        })
                      }
                    >
                      Cancel subagent
                    </button>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function TranscriptEntryView({
  entry,
  agentName,
  preferences,
  copiedId,
  copyKind,
  onCopy,
  onReuse,
  onFork,
  onRevealFile,
  attachmentPayloads,
}: {
  entry: SessionEntry;
  agentName: string;
  preferences: InterfacePreferences;
  copiedId: string | null;
  copyKind: "markdown" | "plain" | null;
  onCopy: (entry: SessionEntry, kind: "markdown" | "plain") => void;
  onReuse: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
  onFork?: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
  onRevealFile?: (location: WorkspaceFileLocation) => void;
  attachmentPayloads: ReadonlyMap<string, PromptFileInput[]>;
}) {
  const activeTool =
    entry.kind === "tool" &&
    (entry.status === "pending" || entry.status === "in_progress");
  const [open, setOpen] = useState(() =>
    entry.kind === "thinking"
      ? preferences.expandThinking
      : entry.kind === "tool"
        ? !preferences.keepToolCallsCollapsed
        : false,
  );
  const [inputOpen, setInputOpen] = useState(false);
  if (entry.kind === "thinking")
    return (
      <details
        className="activity-row thinking"
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="activity-row-trigger">
          <span className="activity-row-indicator" aria-hidden>
            <Code2 size={12} strokeWidth={1.8} />
          </span>
          <span className="activity-row-tool">Thinking</span>
          <span className="activity-row-preview" />
          <ChevronDown className="activity-row-chevron" size={12} aria-hidden />
        </summary>
        <div className="thinking-details">
          <div className="thinking-output">{entry.text}</div>
        </div>
      </details>
    );
  if (entry.kind === "tool") {
    const preview = toolPreview(entry);
    return (
      <details
        className="activity-row tool"
        data-status={entry.status}
        aria-label={`${toolStatusLabel(entry.status)} tool: ${entry.title}`}
        open={activeTool && !preferences.keepToolCallsCollapsed ? true : open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="activity-row-trigger">
          <span
            className={`activity-row-indicator${entry.status === "failed" ? " activity-row-indicator-error" : ""}`}
            aria-hidden
          >
            {entry.status === "failed" ? (
              <CircleAlert size={12} strokeWidth={1.8} />
            ) : entry.status === "completed" ? (
              <Check size={12} strokeWidth={2} />
            ) : activeTool ? (
              <LoaderCircle
                className="activity-row-spinner tool-running-icon"
                size={12}
                strokeWidth={1.8}
              />
            ) : (
              <CircleSlash size={12} strokeWidth={1.8} />
            )}
          </span>
          <span className="activity-tool-icon" aria-hidden>
            <ToolIcon category={toolCategory(entry)} />
          </span>
          <span
            className={`activity-row-tool${entry.status === "failed" ? " activity-row-tool-error" : ""}`}
          >
            {toolLabel(entry)}
          </span>
          <span className="activity-row-preview" title={preview}>
            {preview}
          </span>
          <span className="sr-only tool-status" aria-live="polite">
            {toolStatusLabel(entry.status)}
          </span>
          <ChevronDown className="activity-row-chevron" size={12} aria-hidden />
        </summary>
        <div className="tool-details">
          {!!entry.locations.length && (
            <div className="tool-locations">
              {entry.locations.map((label, index) => {
                const location = entry.fileLocations?.[index];
                const key = `${label}:${index}`;
                if (location && onRevealFile)
                  return (
                    <button
                      type="button"
                      className="tool-location tool-location-link"
                      key={key}
                      onClick={() => onRevealFile(location)}
                    >
                      <code>
                        {location.path}
                        {location.line ? `:${location.line}` : ""}
                      </code>
                    </button>
                  );
                return (
                  <code className="tool-location" key={key}>
                    {label}
                  </code>
                );
              })}
            </div>
          )}
          {entry.input && (
            <>
              <div className="tool-call-command">
                <span className="tool-call-command-prompt" aria-hidden>
                  $
                </span>
                <code>{toolCommand(entry)}</code>
                <button
                  type="button"
                  className="tool-call-input-toggle"
                  aria-expanded={inputOpen}
                  onClick={() => setInputOpen((value) => !value)}
                >
                  {inputOpen ? "Hide full input" : "Show full input"}
                </button>
              </div>
              {inputOpen && (
                <div className="tool-call-input">
                  <pre>{entry.input}</pre>
                </div>
              )}
            </>
          )}
          {entry.text && (
            <div className="tool-call-output">
              <pre>{entry.text}</pre>
            </div>
          )}
        </div>
      </details>
    );
  }
  return (
    <article
      className={`message ${entry.kind}`}
      aria-label={
        entry.kind === "user" ? "Your message" : `${agentName} response`
      }
    >
      <div className="message-meta">
        <span className="speaker">
          {entry.kind === "user" ? "You" : agentName}
        </span>
        {entry.timestamp && (
          <time dateTime={entry.timestamp}>
            {new Date(entry.timestamp).toLocaleString()}
          </time>
        )}
        <div className="message-actions">
          {entry.kind === "user" && (
            <button
              type="button"
              className="copy-action"
              aria-label="Use message in composer"
              title="Use in composer"
              onClick={() => onReuse(entry)}
            >
              <RotateCw size={13} />
            </button>
          )}
          {entry.kind === "user" && onFork && (
            <button
              type="button"
              className="copy-action"
              aria-label="New session from this message"
              title="New session from this message"
              onClick={() => onFork(entry)}
            >
              <FilePlus2 size={13} />
            </button>
          )}
          <button
            type="button"
            className={`copy-action${copiedId === entry.id && copyKind === "plain" ? " copied" : ""}`}
            aria-label={`Copy ${entry.kind === "user" ? "your message" : `${agentName} response`}`}
            title="Copy rendered text"
            onClick={() => onCopy(entry, "plain")}
          >
            {copiedId === entry.id && copyKind === "plain" ? (
              <Check size={13} />
            ) : (
              <Copy size={13} />
            )}
          </button>
          <button
            type="button"
            className={`copy-action${copiedId === entry.id && copyKind === "markdown" ? " copied" : ""}`}
            aria-label="Copy Markdown"
            title="Copy Markdown"
            onClick={() => onCopy(entry, "markdown")}
          >
            {copiedId === entry.id && copyKind === "markdown" ? (
              <Check size={13} />
            ) : (
              <FileText size={13} />
            )}
          </button>
        </div>
      </div>
      {entry.kind === "user" ? (
        <>
          {entry.text && <p>{entry.text}</p>}
          {!!entry.files?.length && (
            <MessageAttachments
              files={entry.files}
              payloads={
                entry.clientId
                  ? attachmentPayloads.get(entry.clientId)
                  : undefined
              }
            />
          )}
        </>
      ) : (
        <div className="markdown-body assistant-markdown">
          <Markdown
            skipHtml
            remarkPlugins={[remarkGfm]}
            components={{
              img: ({ alt }) => (alt ? <span>[Image: {alt}]</span> : null),
              code: MarkdownCode,
              pre: ({ children }) => <>{children}</>,
              table: ({ children }) => (
                <div className="markdown-table-wrap">
                  <table>{children}</table>
                </div>
              ),
            }}
          >
            {entry.text}
          </Markdown>
        </div>
      )}
    </article>
  );
}
function toolStatusLabel(
  status: Extract<SessionEntry, { kind: "tool" }>["status"],
): string {
  if (status === "pending") return "Starting";
  if (status === "in_progress") return "Running";
  if (status === "completed") return "Completed";
  return "Failed";
}
type ToolCategory =
  | "read"
  | "search"
  | "edit"
  | "terminal"
  | "todo"
  | "task"
  | "code"
  | "web"
  | "other";
function toolCategory(
  entry: Extract<SessionEntry, { kind: "tool" }>,
): ToolCategory {
  const name = entry.name.toLowerCase();
  if (name === "read" || name.endsWith(".read") || name.endsWith("_read"))
    return "read";
  if (
    name === "grep" ||
    name === "glob" ||
    name.includes("search") ||
    name.endsWith(".grep") ||
    name.endsWith(".glob")
  )
    return "search";
  if (["edit", "write", "ast_edit"].includes(name)) return "edit";
  if (["bash", "terminal", "exec", "shell", "cmd"].includes(name))
    return "terminal";
  if (name === "todo" || name.endsWith(".todo")) return "todo";
  if (["task", "agent"].includes(name)) return "task";
  if (name === "eval" || name.endsWith(".eval")) return "code";
  if (name === "web_search" || name.includes("browser")) return "web";
  return "other";
}
function ToolIcon({ category }: { category: ToolCategory }) {
  const icon = { size: 12, strokeWidth: 1.8 };
  if (category === "read") return <FileText {...icon} />;
  if (category === "search") return <Search {...icon} />;
  if (category === "edit") return <FilePenLine {...icon} />;
  if (category === "terminal") return <Terminal {...icon} />;
  if (category === "todo") return <CheckSquare {...icon} />;
  if (category === "task") return <Bot {...icon} />;
  if (category === "code") return <Code2 {...icon} />;
  if (category === "web") return <Globe2 {...icon} />;
  return <Wrench {...icon} />;
}
function toolInput(entry: Extract<SessionEntry, { kind: "tool" }>): unknown {
  try {
    return JSON.parse(entry.input);
  } catch {
    return entry.input.trim();
  }
}
function toolLabel(entry: Extract<SessionEntry, { kind: "tool" }>): string {
  const category = toolCategory(entry);
  if (category === "terminal") return "Run";
  if (category === "read") return "Read";
  if (category === "search") return "Search";
  if (category === "edit")
    return entry.name.toLowerCase().includes("write") ? "Create" : "Edit";
  if (category === "code") return "Eval";
  if (category === "web") return "Search Web";
  return entry.title;
}
function toolCommand(entry: Extract<SessionEntry, { kind: "tool" }>): string {
  const input = toolInput(entry);
  if (input && typeof input === "object") {
    for (const key of ["command", "path", "file_path", "query"])
      if (key in input && typeof input[key as keyof typeof input] === "string")
        return String(input[key as keyof typeof input]);
  }
  return entry.title;
}
function toolPreview(entry: Extract<SessionEntry, { kind: "tool" }>): string {
  if (entry.locations[0]) return entry.locations[0];
  const input = toolInput(entry);
  const preview =
    input && typeof input === "object"
      ? (["command", "path", "file_path", "pattern", "query"]
          .flatMap((key) => {
            if (!(key in input)) return [];
            const value = input[key as keyof typeof input];
            return typeof value === "string" ? [value] : [];
          })
          .at(0) ?? "")
      : typeof input === "string"
        ? input
        : "";
  return preview;
}
function MarkdownCode({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const text = String(children ?? "").replace(/\n$/, "");
  const language = className?.replace(/^language-/, "") ?? "";
  const block = Boolean(language) || text.includes("\n");
  if (!block) return <code className="markdown-inline-code">{children}</code>;
  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">{language || "text"}</span>
        <button
          type="button"
          className={`markdown-code-action${copied ? " is-copied" : ""}`}
          onClick={() => {
            void navigator.clipboard.writeText(text).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1_500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
}

function ProcessView({
  id,
  entries,
  agentName,
  initialOpen,
  preferences,
  copiedId,
  copyKind,
  onCopy,
  onReuse,
  onFork,
  onRevealFile,
  attachmentPayloads,
}: {
  id: string;
  entries: SessionEntry[];
  agentName: string;
  initialOpen: boolean;
  preferences: InterfacePreferences;
  copiedId: string | null;
  copyKind: "markdown" | "plain" | null;
  onCopy: (entry: SessionEntry, kind: "markdown" | "plain") => void;
  onReuse: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
  onFork?: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
  onRevealFile?: (location: WorkspaceFileLocation) => void;
  attachmentPayloads: ReadonlyMap<string, PromptFileInput[]>;
}) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <details
      className="process"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="process-details-toggle">
        <Layers className="process-details-icon" size={12} strokeWidth={1.8} />
        <ChevronDown
          className="process-details-chevron"
          size={12}
          strokeWidth={1.8}
        />
        <span className="process-details-label">
          Completed {entries.length} {entries.length === 1 ? "step" : "steps"}
          {entries.some(({ kind }) => kind === "tool") && (
            <>
              {" · "}
              {entries.filter(({ kind }) => kind === "tool").length} tool
              {entries.filter(({ kind }) => kind === "tool").length === 1
                ? " call"
                : " calls"}
            </>
          )}
        </span>
      </summary>
      <div className="process-entries" data-process-id={id}>
        {entries.map((entry) => (
          <TranscriptEntryView
            key={entry.id}
            entry={entry}
            agentName={agentName}
            preferences={preferences}
            copiedId={copiedId}
            onCopy={onCopy}
            copyKind={copyKind}
            onReuse={onReuse}
            onFork={onFork}
            onRevealFile={onRevealFile}
            attachmentPayloads={attachmentPayloads}
          />
        ))}
      </div>
    </details>
  );
}

export interface ConversationProps {
  /** API prefix, e.g. "/api" or a workspace session route. */
  base: string;
  /** Workspace name shown in the breadcrumb. */
  workspace: string | null;
  /** Public harness metadata and capabilities; never transport configuration. */
  harness: HarnessDescriptor;
  /** Account-local, in-memory drafts keyed by session API prefix. */
  drafts?: ConversationDrafts;
  /** Whether the account-selected model accepts image input. */
  imageInput?: boolean;
  /** Account model IDs that accept images; omitted in local mode. */
  imageModels?: readonly string[];
  /** Account model catalog used for selected-model token capacities. */
  models?: ModelCatalog;
  /** Account default model used before a native session reports selection. */
  accountModel?: string | null;
  /** Optional mobile navigation toggle rendered first in the top bar. */
  menuButton?: ReactNode;
  /** Opens the workspace file panel. */
  onOpenFiles?: () => void;
  /** Opens the workspace Git changes panel. */
  onOpenChanges?: () => void;
  onOpenTerminal?: () => void;
  /** Reveals a workspace file, optionally at a 1-based line number. */
  onRevealFile?: (location: WorkspaceFileLocation) => void;
  /** Called when the event stream closes, e.g. after sign-out or revocation. */
  onStreamClosed?: () => void;
  /** Allows a stopped account workspace to accept a prompt that starts it. */
  startOnSend?: boolean;
  /** Account workspace sessions rendered as open-session tabs. */
  sessionTabs?: readonly { id: string; name: string; folder?: string }[];
  activeSessionId?: string;
  onSelectSession?: (id: string) => void;
  /** Creates a native empty session and seeds its browser draft from one message. */
  onForkMessage?: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
  usage?: WorkspaceUsage;
  extensionsPanel?: ReactNode;
}

/** The M0 conversation surface: status header, transcript, permission and composer. */
export function Conversation({
  base,
  workspace,
  harness,
  menuButton,
  imageInput,
  imageModels,
  models,
  accountModel,
  onOpenFiles,
  onOpenChanges,
  onOpenTerminal,
  onRevealFile,
  onStreamClosed,
  startOnSend = false,
  sessionTabs = [],
  activeSessionId,
  onSelectSession,
  onForkMessage,
  usage,
  extensionsPanel,
  drafts,
}: ConversationProps) {
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [contextExpanded, setContextExpanded] = useState(true);
  const [draftStore] = useState(
    () => drafts?.get(base) ?? createDraft(draftStorageKey(base)),
  );
  // A normal subscription keeps keystrokes as regular updates. React's
  // useSyncExternalStore forces synchronous re-renders, which can hit the
  // nested-update limit while a long transcript is still rendering.
  const [draftState, setDraftState] = useState(draftStore.read);
  const { text: draft, attachments, sentAttachments } = draftState;
  const historyEnabled = harness.capabilities.includes("history");
  useEffect(
    () => draftStore.subscribe(() => setDraftState(draftStore.read())),
    [draftStore],
  );
  const [pending, setPending] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [submitted, setSubmitted] = useState<SubmittedPrompt | null>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0);
  const [fileMatches, setFileMatches] = useState<string[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [newMessages, setNewMessages] = useState(0);
  const [copyKind, setCopyKind] = useState<"markdown" | "plain" | null>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const fileSearch = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preferences] = useState<InterfacePreferences>(
    readInterfacePreferences,
  );
  const [steerQueue, setSteerQueue] = useState(preferences.activeRunDelivery);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const sending = useRef(false);
  const closedRef = useRef(onStreamClosed);
  const notificationEnabledRef = useRef(false);
  const [history, setHistory] = useState<SessionEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [olderCursor, setOlderCursor] = useState<number | null>(null);
  const olderRequest = useRef<AbortController | null>(null);
  const forwardCursor = useRef<number | null>(null);
  const scrollAnchor = useRef<{ top: number; height: number } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{
    entries: SessionEntry[];
    nextCursor: number | null;
  } | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchRequest = useRef<AbortController | null>(null);
  const previousSnapshot = useRef<SessionSnapshot | null>(null);
  const preferencesRef = useRef(preferences);
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    () =>
      harness.capabilities.includes("notifications") &&
      "Notification" in window &&
      Notification.permission === "granted" &&
      notificationPreference() === "enabled",
  );
  useLayoutEffect(() => {
    drafts?.set(base, draftStore);
  }, [base, draftStore, drafts]);
  useEffect(() => {
    notificationEnabledRef.current = notificationsEnabled;
  }, [notificationsEnabled]);

  useEffect(() => {
    closedRef.current = onStreamClosed;
  });
  useEffect(() => {
    sending.current = false;
    previousSnapshot.current = null;
    setConnected(false);
    setStreamError(null);
    let events: EventSource;
    let retry = 0;
    let failures = 0;
    function open() {
      events = new EventSource(`${base}/events`);
      events.onmessage = (event) => {
        try {
          const data = sessionSnapshot.safeParse(JSON.parse(event.data));
          if (!data.success) throw new Error("Invalid session update.");
          const notification = conversationNotification(
            previousSnapshot.current,
            data.data,
            workspace ?? data.data.workspace,
            notificationEnabledRef.current &&
              Notification.permission === "granted",
            document.visibilityState,
          );
          if (
            preferencesRef.current.completionSound &&
            previousSnapshot.current?.turnId &&
            !data.data.turnId &&
            data.data.status === "ready"
          )
            playCompletionTone();
          if (
            !atBottom.current &&
            data.data.entries.length >
              (previousSnapshot.current?.entries.length ?? 0)
          )
            setNewMessages((count) => count + 1);
          previousSnapshot.current = data.data;
          if (notification) {
            try {
              new Notification(notification.title, {
                body: notification.body,
                tag: `${base}:${notification.title}`,
              });
            } catch {
              // OS notification failures do not invalidate the live SSE snapshot.
            }
          }
          startTransition(() => setSnapshot(data.data));
          setConnected(true);
          setStreamError(null);
          failures = 0;
          setSubmitted((current) => {
            if (!current) return null;
            const entries = data.data.entries;
            if (
              entries.some(
                (entry) =>
                  entry.kind === "user" &&
                  (entry.id === current.id || entry.clientId === current.id),
              )
            )
              return null;
            // A runner restart replays the native transcript without client
            // ids. Recognise the replayed prompt so the composer is not stuck
            // busy forever once no turn is live.
            if (
              data.data.turnId ||
              data.data.status === "running" ||
              data.data.status === "awaiting_permission"
            )
              return current;
            const last = entries.findLast(
              (entry): entry is Extract<SessionEntry, { kind: "user" }> =>
                entry.kind === "user",
            );
            return last?.text === current.text ? null : current;
          });
        } catch {
          setConnected(false);
        }
      };
      events.onerror = () => {
        setConnected(false);
        setStreamError("Live updates interrupted. Reconnecting…");
        if (events.readyState !== EventSource.CLOSED) return;
        closedRef.current?.();
        retry = window.setTimeout(
          open,
          Math.min(15_000, 1_000 * 2 ** failures),
        );
        failures += 1;
      };
    }
    open();
    return () => {
      clearTimeout(retry);
      events.close();
    };
  }, [base, workspace]);
  useEffect(() => {
    const abort = new AbortController();
    // A new base is a different session: clear the old cursor before the
    // forward-pagination effect below can request from it. Resetting here, in
    // the effect that reloads history, also discards a stale write from a
    // previous session's request that resolved before this effect ran.
    forwardCursor.current = null;
    if (!historyEnabled) {
      setHistory([]);
      setOlderCursor(null);
      setHistoryBusy(false);
      return () => abort.abort();
    }
    setHistoryBusy(true);
    let retry: number | undefined;
    let attempts = 0;
    function loadHistory(): void {
      retry = undefined;
      void fetchHistory(
        base,
        { direction: "backward", limit: historyLimit },
        abort.signal,
      )
        .then((page) => {
          if (abort.signal.aborted) return;
          if (!page) {
            // The runner may still be restoring the omp session, or omp may be
            // appending a partial transcript line mid-turn. Both resolve on
            // their own, so keep the surface usable and retry in the background.
            setHistoryBusy(false);
            if (attempts++ < 40) {
              retry = window.setTimeout(loadHistory, 500);
              return;
            }
            return;
          }
          setHistory(page.entries);
          setOlderCursor(page.nextCursor);
          forwardCursor.current = page.total;
        })
        .catch((failure: unknown) => {
          if (!abort.signal.aborted)
            setError(
              failure instanceof Error
                ? failure.message
                : "The stored history could not be read.",
            );
        })
        .finally(() => {
          if (!abort.signal.aborted && !retry) setHistoryBusy(false);
        });
    }
    loadHistory();
    return () => {
      abort.abort();
      if (retry !== undefined) window.clearTimeout(retry);
      olderRequest.current?.abort();
      searchRequest.current?.abort();
    };
  }, [base, historyEnabled]);
  const turnRunning = Boolean(snapshot?.turn?.running);
  useEffect(() => {
    const start = forwardCursor.current;
    if (!historyEnabled || turnRunning || start === null) return;
    const abort = new AbortController();
    void (async () => {
      let cursor = start;
      try {
        for (;;) {
          const page = await fetchHistory(
            base,
            { direction: "forward", cursor, limit: historyLimit },
            abort.signal,
          );
          if (!page || abort.signal.aborted || !page.entries.length) return;
          const next = page.nextCursor ?? cursor + page.entries.length;
          if (next <= cursor) return;
          cursor = next;
          forwardCursor.current = cursor;
          setHistory((current) => {
            const ids = new Set(current.map(({ id }) => id));
            return [
              ...current,
              ...page.entries.filter(({ id }) => !ids.has(id)),
            ];
          });
          // One response can only cover a bounded slice; keep paging until
          // the reconnect gap is closed instead of leaving a silent hole.
          if (page.nextCursor === null || page.entries.length < historyLimit)
            return;
        }
      } catch {
        // The cursor stays put; the next turn state change retries.
      }
    })();
    return () => abort.abort();
  }, [base, historyEnabled, turnRunning]);
  useEffect(() => {
    const match = /(?:^|\s)@([^\s@]*)$/.exec(draft);
    if (!match?.[1]) {
      fileSearch.current?.abort();
      setFileMatches([]);
      return;
    }
    const abort = new AbortController();
    fileSearch.current?.abort();
    fileSearch.current = abort;
    const timer = window.setTimeout(() => {
      void fetch(`${base}/search-files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: match[1] }),
        signal: abort.signal,
      })
        .then(async (response) => {
          if (!response.ok) return;
          const parsed = workspaceFileSearchResponse.safeParse(
            await response.json(),
          );
          if (parsed.success && !abort.signal.aborted) {
            setFileMatches(parsed.data.paths);
            setMenuIndex(0);
          }
        })
        .catch(() => undefined);
    }, 180);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [base, draft]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: history and live commits resize the transcript.
  useLayoutEffect(() => {
    const viewport = scroller.current;
    if (!viewport) return;
    const anchor = scrollAnchor.current;
    scrollAnchor.current = null;
    if (anchor && !results) {
      viewport.scrollTop = anchor.top + viewport.scrollHeight - anchor.height;
    } else if (atBottom.current && !results) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [history, results, snapshot]);

  const copyMessage = useCallback(
    async (entry: SessionEntry, kind: "markdown" | "plain") => {
      try {
        await navigator.clipboard.writeText(
          kind === "plain" ? plainMarkdown(entry.text) : entry.text,
        );
        setCopiedId(entry.id);
        setCopyKind(kind);
        window.setTimeout(() => {
          setCopiedId((current) => (current === entry.id ? null : current));
          setCopyKind(null);
        }, 1_600);
      } catch {
        setError("The message could not be copied.");
      }
    },
    [],
  );

  const reuseMessage = useCallback(
    (entry: Extract<SessionEntry, { kind: "user" }>) => {
      draftStore.update((current) => ({ ...current, text: entry.text }));
      window.setTimeout(() => promptRef.current?.focus(), 0);
    },
    [draftStore],
  );

  async function toggleNotifications() {
    if (notificationsEnabled) {
      persistNotificationPreference(null);
      setNotificationsEnabled(false);
      return;
    }
    if (!("Notification" in window)) {
      setError("This browser does not support notifications.");
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      persistNotificationPreference(null);
      setError("Notification permission was not granted.");
      return;
    }
    persistNotificationPreference("enabled");
    setNotificationsEnabled(true);
    setError(null);
  }

  const currentModel = snapshot?.configOptions.find(
    (option) => option.type === "select" && option.category === "model",
  );
  const sessionModelOptions =
    currentModel?.type === "select" ? currentModel.options : [];
  const modelOptions = sessionModelOptions.length
    ? sessionModelOptions
    : (models ?? [])
        .filter(
          (model) =>
            model.apiFormat === harnessRegistry[harness.id].modelApiFormat,
        )
        .map(({ id, name }) => ({ value: id, name }));
  const desiredModelId =
    (currentModel?.type === "select" ? currentModel.currentValue : undefined) ??
    accountModel;
  const selectedModelId =
    (desiredModelId &&
      modelOptions.find(
        ({ value }) =>
          value === desiredModelId || value.endsWith(`/${desiredModelId}`),
      )?.value) ??
    (currentModel?.type === "select" ? currentModel.currentValue : undefined);
  const selectedModel = models?.find(
    ({ id }) =>
      id === selectedModelId || selectedModelId?.endsWith(`/${id}`) === true,
  );

  const currentEffort = snapshot?.configOptions.find(
    (option) => option.type === "select" && option.category === "thought_level",
  );
  const allowedEfforts = !selectedModel
    ? null
    : new Set(
        selectedModel.reasoning
          ? ["auto", "off", ...selectedModel.efforts]
          : ["off"],
      );
  const thoughtLevelOptions =
    currentEffort?.type !== "select"
      ? []
      : !allowedEfforts
        ? currentEffort.options
        : currentEffort.options.filter(
            ({ value }) =>
              value === currentEffort.currentValue || allowedEfforts.has(value),
          );
  const canAttach = harness.capabilities.includes("attachments");
  const acceptsImages =
    selectedModel?.imageInput ??
    (imageModels && currentModel?.type === "select"
      ? imageModels.some(
          (id) =>
            currentModel.currentValue === id ||
            currentModel.currentValue.endsWith(`/${id}`),
        )
      : imageInput);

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

  async function action(path: string, body: object) {
    if (sending.current) return false;
    sending.current = true;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`${base}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(
          typeof result?.error === "string"
            ? result.error
            : "The request was rejected.",
        );
      }
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
      return false;
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  async function loadOlder() {
    if (
      olderCursor === null ||
      olderRequest.current ||
      results ||
      searchRequest.current
    )
      return;
    const abort = new AbortController();
    olderRequest.current = abort;
    setHistoryBusy(true);
    setError(null);
    try {
      const page = await fetchHistory(
        base,
        { direction: "backward", cursor: olderCursor, limit: historyLimit },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      if (!page) {
        setOlderCursor(null);
        return;
      }
      const viewport = scroller.current;
      if (viewport)
        scrollAnchor.current = {
          top: viewport.scrollTop,
          height: viewport.scrollHeight,
        };
      setHistory((current) => [...page.entries, ...current]);
      setOlderCursor(page.nextCursor);
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : "The stored history could not be read.",
        );
    } finally {
      if (!abort.signal.aborted) setHistoryBusy(false);
      olderRequest.current = null;
    }
  }

  async function runSearch(append = false) {
    const trimmed = query.trim();
    const cursor = append ? results?.nextCursor : undefined;
    if (!trimmed || searchRequest.current || (append && cursor == null)) return;
    const abort = new AbortController();
    searchRequest.current = abort;
    setSearchBusy(true);
    setError(null);
    try {
      const page = await fetchHistory(
        base,
        { query: trimmed, limit: 50, cursor: cursor ?? undefined },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      const entries = page?.entries ?? [];
      setResults({
        entries: append && results ? [...results.entries, ...entries] : entries,
        nextCursor: page?.nextCursor ?? null,
      });
      if (!append && scroller.current) scroller.current.scrollTop = 0;
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : "The stored history could not be searched.",
        );
    } finally {
      if (searchRequest.current === abort) {
        searchRequest.current = null;
        setSearchBusy(false);
      }
    }
  }
  async function compactContext(): Promise<boolean> {
    if (snapshot?.status !== "ready" || compacting) return false;
    if (!snapshot.commands.some(({ name }) => name === "compact")) return false;
    setCompacting(true);
    const id = browserUuid();
    const body = { id, text: "/compact", files: [] };
    setSubmitted(body);
    try {
      const accepted = await action("prompt", body);
      if (!accepted) setSubmitted(null);
      return accepted;
    } finally {
      setCompacting(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const canSteer = Boolean(
      snapshot?.turnId && snapshot.capabilities.steer && !snapshot.permission,
    );
    if (
      (!connected && !startOnSend) ||
      (snapshot?.status === "running" && !canSteer) ||
      snapshot?.status === "awaiting_permission" ||
      submitted ||
      sending.current ||
      (!draft.trim() && !attachments.length)
    )
      return;
    const id = browserUuid();
    const text = draft;
    const selected = attachments;
    const files = selected.map(({ file }) => file);
    atBottom.current = true;
    setShowLatest(false);
    draftStore.update((current) => {
      const next = new Map(current.sentAttachments);
      next.set(id, files);
      return { ...current, sentAttachments: next };
    });
    setSubmitted({ id, text, files });
    const path = canSteer ? "steer" : "prompt";
    const body = canSteer
      ? { id, text, files, queue: steerQueue }
      : { id, text, files };
    if (await action(path, body)) {
      draftStore.update((current) => ({
        ...current,
        text: current.text === text ? "" : current.text,
        attachments: current.attachments.filter(
          (candidate) => !selected.some(({ id }) => id === candidate.id),
        ),
      }));
    } else {
      draftStore.update((current) => {
        const next = new Map(current.sentAttachments);
        next.delete(id);
        return { ...current, sentAttachments: next };
      });
      setSubmitted(null);
    }
  }
  const merged = useMemo(
    () => mergeTranscript(history, snapshot?.entries ?? []),
    [history, snapshot?.entries],
  );
  const promptHistory = useMemo(
    () =>
      merged
        .filter(
          (entry): entry is Extract<SessionEntry, { kind: "user" }> =>
            entry.kind === "user" && Boolean(entry.text),
        )
        .map(({ text }) => text),
    [merged],
  );

  const visible = useMemo(
    () => results?.entries ?? pendingTranscriptEntries(merged, submitted),
    [results?.entries, merged, submitted],
  );
  const rows = useMemo(
    () => transcriptRows(visible, snapshot?.status === "running", preferences),
    [visible, snapshot?.status, preferences],
  );
  // Keep the transcript element identity stable while the draft changes.
  // Otherwise every keystroke re-renders all Markdown in a long session.
  const transcript = useMemo(
    () => (
      <div className="messages">
        {rows.map((row) =>
          row.kind === "process" ? (
            <ProcessView
              key={row.id}
              id={row.id}
              entries={row.entries}
              agentName={harness.agentName}
              initialOpen={row.open}
              preferences={preferences}
              copiedId={copiedId}
              copyKind={copyKind}
              onCopy={(candidate, kind) => void copyMessage(candidate, kind)}
              onReuse={reuseMessage}
              onFork={onForkMessage}
              onRevealFile={onRevealFile}
              attachmentPayloads={sentAttachments}
            />
          ) : (
            <TranscriptEntryView
              key={row.entry.id}
              entry={row.entry}
              agentName={harness.agentName}
              preferences={preferences}
              copiedId={copiedId}
              copyKind={copyKind}
              onCopy={(candidate, kind) => void copyMessage(candidate, kind)}
              onReuse={reuseMessage}
              onFork={onForkMessage}
              onRevealFile={onRevealFile}
              attachmentPayloads={sentAttachments}
            />
          ),
        )}
      </div>
    ),
    [
      rows,
      harness.agentName,
      preferences,
      copiedId,
      copyKind,
      sentAttachments,
      onForkMessage,
      onRevealFile,
      copyMessage,
      reuseMessage,
    ],
  );
  const permission = snapshot?.permission;
  const label =
    connected && snapshot
      ? labels[snapshot.status]
      : streamError
        ? "Disconnected · retrying"
        : startOnSend
          ? "Stopped · starts on send"
          : "Connecting";
  const busy = Boolean(snapshot?.turnId || submitted);
  const canSteer = Boolean(
    snapshot?.turnId && snapshot.capabilities.steer && !snapshot.permission,
  );
  const actionsDisabled = pending || (!connected && !startOnSend);
  const promptUnavailable = Boolean(
    (snapshot?.status === "running" && !canSteer) ||
      snapshot?.status === "awaiting_permission",
  );
  const visibleConfig = snapshot?.configOptions.filter(
    ({ category, type }) =>
      type === "select" &&
      (category === "model" || category === "thought_level"),
  );
  const commandQuery =
    !attachments.length && /^\/[A-Za-z0-9_:-]*$/.test(draft)
      ? draft.slice(1).toLowerCase()
      : null;
  const commandCatalog = snapshot?.commands ?? [];
  const matchingCommands =
    commandQuery === null
      ? []
      : commandCatalog.filter(({ name, description }) =>
          `${name} ${description}`.toLowerCase().includes(commandQuery),
        );
  const commandsUnavailable = commandQuery !== null && !commandCatalog.length;
  const commandGroups = matchingCommands.reduce<
    { category: string; commands: SessionSnapshot["commands"] }[]
  >((groups, command) => {
    const group = groups.find(({ category }) => category === command.category);
    if (group) group.commands.push(command);
    else groups.push({ category: command.category, commands: [command] });
    return groups;
  }, []);
  const commandMenuOpen =
    commandQuery !== null &&
    (matchingCommands.length > 0 || commandsUnavailable);

  function selectCommand(name: string, inputHint: string | null): void {
    draftStore.update((current) => ({
      ...current,
      text: `/${name}${inputHint ? " " : ""}`,
    }));
    setCommandIndex(0);
  }
  function selectFile(path: string): void {
    draftStore.update((current) => ({
      ...current,
      text: current.text.replace(/(?:^|\s)@[^\s@]*$/, (match) => {
        const prefix = match.startsWith(" ") ? " " : "";
        return `${prefix}@${path} `;
      }),
    }));
    setFileMatches([]);
    setMenuIndex(0);
  }

  return (
    <main
      className="main"
      id="conversation"
      onDragEnter={(event) => {
        if (!fileDrag(event)) return;
        event.preventDefault();
        setDragActive(canAttach);
      }}
      onDragOver={(event) => {
        if (!fileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canAttach ? "copy" : "none";
        if (canAttach) setDragActive(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setDragActive(false);
      }}
      onDrop={dropFiles}
    >
      <header className="topbar">
        {menuButton}
        <div className="breadcrumb">
          <span>{workspace ?? snapshot?.workspace ?? "Local workspace"}</span>
          <ChevronRight size={13} />
          <h1>Conversation</h1>
        </div>
        <div className="topbar-actions">
          {harness.capabilities.includes("notifications") &&
            "Notification" in window && (
              <button
                type="button"
                className="shell-toolbar-btn"
                aria-label={
                  notificationsEnabled
                    ? "Disable notifications"
                    : "Enable notifications"
                }
                title={
                  notificationsEnabled
                    ? "Disable notifications"
                    : "Enable notifications"
                }
                aria-pressed={notificationsEnabled}
                onClick={() => void toggleNotifications()}
              >
                {notificationsEnabled ? (
                  <Bell size={16} />
                ) : (
                  <BellOff size={16} />
                )}
              </button>
            )}
          {onOpenTerminal && (
            <button
              type="button"
              className="shell-toolbar-btn"
              aria-label="Show terminal"
              title="Show terminal"
              onClick={onOpenTerminal}
            >
              <Terminal size={16} />
            </button>
          )}
          {onOpenChanges && harness.capabilities.includes("files") && (
            <button
              type="button"
              className="shell-toolbar-btn"
              aria-label="Show Git changes"
              title="Show Git changes"
              onClick={onOpenChanges}
            >
              <FileDiff size={16} />
            </button>
          )}
          {onOpenFiles && harness.capabilities.includes("files") && (
            <button
              type="button"
              className="shell-toolbar-btn"
              aria-label="Show file panel"
              title="Show file panel"
              onClick={onOpenFiles}
            >
              <Files size={16} />
            </button>
          )}
          <div
            className="session-status"
            role="status"
            data-state={connected ? snapshot?.status : "offline"}
            title={streamError ?? undefined}
          >
            <span className="dot" />
            {label}
          </div>
        </div>
      </header>
      {!!sessionTabs.length && (
        <nav className="session-tabs" aria-label="Open sessions">
          {sessionTabs.map((session) => (
            <button
              type="button"
              key={session.id}
              title={session.folder || undefined}
              aria-current={session.id === activeSessionId ? "page" : undefined}
              onClick={() => onSelectSession?.(session.id)}
            >
              <MessageSquare size={13} />
              <span className="session-tab-label">{session.name}</span>
            </button>
          ))}
        </nav>
      )}
      {!snapshot ? (
        <section
          className="conversation-loading"
          role="status"
          aria-label="Loading conversation"
        >
          <LoaderCircle size={22} aria-hidden="true" />
          <div>
            <strong>Loading conversation…</strong>
            <span>Restoring the session and its transcript.</span>
          </div>
        </section>
      ) : (
        <div className="conversation-ready">
          <div className="transcript-region">
            {historyEnabled && (
              <form
                className="history-bar"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runSearch();
                }}
              >
                <label className="sr-only" htmlFor="history-search">
                  Search stored history
                </label>
                <input
                  id="history-search"
                  type="search"
                  value={query}
                  maxLength={512}
                  placeholder="Search stored history…"
                  onChange={(event) => {
                    searchRequest.current?.abort();
                    searchRequest.current = null;
                    setSearchBusy(false);
                    setQuery(event.target.value);
                    if (results) {
                      atBottom.current = true;
                      setShowLatest(false);
                      setResults(null);
                    }
                  }}
                />
                <button
                  type="submit"
                  className="secondary"
                  disabled={!query.trim() || searchBusy}
                >
                  Search
                </button>
              </form>
            )}
            <div
              className="transcript"
              ref={scroller}
              onScroll={(event) => {
                if (results) return;
                const viewport = event.currentTarget;
                atBottom.current =
                  viewport.scrollHeight -
                    viewport.clientHeight -
                    viewport.scrollTop <
                  72;
                setShowLatest(!atBottom.current);
                if (atBottom.current) setNewMessages(0);
                if (
                  !atBottom.current &&
                  viewport.scrollTop < 80 &&
                  !historyBusy
                )
                  void loadOlder();
              }}
            >
              {olderCursor !== null && !results && (
                <div className="history-pagination">
                  <button
                    type="button"
                    className="secondary"
                    disabled={historyBusy}
                    onClick={() => void loadOlder()}
                  >
                    {historyBusy
                      ? "Loading earlier messages…"
                      : "Load earlier messages"}
                  </button>
                </div>
              )}
              {results?.entries.length === 0 && (
                <div className="notice">No matching stored messages.</div>
              )}
              {!visible.length && !results && !historyBusy && (
                <div className="empty">
                  <span className="empty-mark">
                    <MessageSquare size={23} />
                  </span>
                  <h2>
                    {connected && snapshot?.status === "ready"
                      ? "Start a conversation"
                      : "Workspace conversation"}
                  </h2>
                </div>
              )}
              {transcript}
              {results && results.nextCursor !== null && (
                <div className="history-pagination">
                  <button
                    type="button"
                    className="secondary"
                    disabled={searchBusy}
                    onClick={() => void runSearch(true)}
                  >
                    More search results
                  </button>
                </div>
              )}
            </div>
            {showLatest && (
              <button
                type="button"
                className="scroll-latest"
                aria-label="Scroll to latest message"
                onClick={() => {
                  const viewport = scroller.current;
                  if (!viewport) return;
                  viewport.scrollTo({
                    top: viewport.scrollHeight,
                    behavior: "smooth",
                  });
                  atBottom.current = true;
                  setShowLatest(false);
                  setNewMessages(0);
                }}
              >
                <ArrowDown size={15} />
                {newMessages ? `${newMessages} new` : "Latest"}
              </button>
            )}
          </div>
          <div className="compose-area">
            <div className="compose-inner">
              <button
                type="button"
                className="compose-collapse"
                aria-label={
                  contextExpanded
                    ? "Hide task and subagent details"
                    : "Show task and subagent details"
                }
                title={
                  contextExpanded
                    ? "Hide task and subagent details"
                    : "Show task and subagent details"
                }
                aria-expanded={contextExpanded}
                aria-controls="compose-context"
                onClick={() => setContextExpanded((current) => !current)}
              >
                <ChevronDown size={14} />
              </button>
              <div
                className="compose-context"
                id="compose-context"
                hidden={!contextExpanded}
              >
                {snapshot?.notice && (
                  <div className="notice">
                    <CircleAlert size={16} />
                    <span>{snapshot.notice}</span>
                    {connected && snapshot.status === "interrupted" && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending}
                        onClick={() => void action("reconnect", {})}
                      >
                        <RotateCw size={15} />
                        Reconnect
                      </button>
                    )}
                  </div>
                )}
                {error && (
                  <div className="notice error" role="alert">
                    <CircleAlert size={16} />
                    <span>{error}</span>
                  </div>
                )}
                {permission && harness.capabilities.includes("permissions") && (
                  <section
                    className="permission"
                    aria-label="Approval required"
                  >
                    <div className="permission-label">
                      <Shield size={17} />
                      <strong>Approval required</strong>
                    </div>
                    <p>{permission.title}</p>
                    <div className="choices">
                      {permission.options.map((option) => (
                        <button
                          type="button"
                          className={
                            option.kind === "allow_once"
                              ? "primary"
                              : "secondary"
                          }
                          key={option.id}
                          disabled={actionsDisabled}
                          onClick={() =>
                            void action("permission", {
                              id: permission.id,
                              optionId: option.id,
                            })
                          }
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  </section>
                )}
                {snapshot && (
                  <ActivityOverview
                    tasks={snapshot.tasks}
                    subagents={snapshot.subagents}
                    onSubagentAction={(input) => action("subagent", input)}
                  />
                )}
                {extensionsPanel}
              </div>
              <form
                className={`composer${fullscreen ? " fullscreen" : ""}`}
                onSubmit={submit}
              >
                {!!attachments.length && (
                  <ul className="attachment-list" aria-label="Files to send">
                    {attachments.map(({ id, file }) => (
                      <li key={id}>
                        {file.mime.startsWith("image/") ? (
                          <img src={attachmentDataUrl(file)} alt="" />
                        ) : (
                          <Paperclip size={13} />
                        )}
                        <span className="attachment-name">
                          {file.name}
                          <small>
                            {formatBytes(
                              Math.floor((file.data.length * 3) / 4),
                            )}
                          </small>
                        </span>
                        <button
                          type="button"
                          className="remove-attachment"
                          aria-label={`Remove ${file.name}`}
                          onClick={() =>
                            draftStore.update((current) => ({
                              ...current,
                              attachments: current.attachments.filter(
                                (candidate) => candidate.id !== id,
                              ),
                            }))
                          }
                        >
                          <X size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="prompt-field">
                  {commandMenuOpen && (
                    <div
                      className="command-menu"
                      role="listbox"
                      aria-label="Slash commands"
                    >
                      {commandsUnavailable ? (
                        <section aria-label="Commands unavailable">
                          <header>
                            <strong>Commands</strong>
                            <span>Unavailable</span>
                          </header>
                          <p className="command-menu-message">
                            {connected
                              ? "This harness exposes no slash commands."
                              : "Start this workspace to load its slash commands."}
                          </p>
                        </section>
                      ) : (
                        commandGroups.map((group) => (
                          <section
                            key={group.category}
                            aria-label={group.category}
                          >
                            <header>
                              <strong>{group.category}</strong>
                              <span>{group.commands.length}</span>
                            </header>
                            {group.commands.map((command) => {
                              const index = matchingCommands.indexOf(command);
                              return (
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={index === commandIndex}
                                  className={
                                    index === commandIndex
                                      ? "active"
                                      : undefined
                                  }
                                  key={`${group.category}:${command.name}`}
                                  onMouseDown={(event) =>
                                    event.preventDefault()
                                  }
                                  onClick={() =>
                                    selectCommand(
                                      command.name,
                                      command.inputHint,
                                    )
                                  }
                                >
                                  <span className="command-name">
                                    /{command.name}
                                    {command.inputHint && (
                                      <em>{command.inputHint}</em>
                                    )}
                                  </span>
                                  <span>{command.description}</span>
                                </button>
                              );
                            })}
                          </section>
                        ))
                      )}
                    </div>
                  )}
                  {!!fileMatches.length && (
                    <div
                      className="command-menu file-menu"
                      role="listbox"
                      aria-label="Workspace files"
                    >
                      <section>
                        <header>
                          <strong>Files</strong>
                          <span>{fileMatches.length}</span>
                        </header>
                        {fileMatches.map((path, index) => (
                          <button
                            type="button"
                            role="option"
                            aria-selected={index === menuIndex}
                            className={
                              index === menuIndex ? "active" : undefined
                            }
                            key={path}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => selectFile(path)}
                          >
                            <span className="command-name">@{path}</span>
                          </button>
                        ))}
                      </section>
                    </div>
                  )}
                  <label className="sr-only" htmlFor="prompt">
                    Message {harness.agentName}
                  </label>
                  <textarea
                    ref={promptRef}
                    onPaste={pasteFiles}
                    id="prompt"
                    placeholder="Message…"
                    value={draft}
                    maxLength={32768}
                    rows={2}
                    onChange={(event) => {
                      const text = event.currentTarget.value;
                      draftStore.update((current) => ({ ...current, text }));
                      setCommandIndex(0);
                    }}
                    onFocus={() => setMenuIndex(0)}
                    onKeyDown={(event) => {
                      if (fileMatches.length) {
                        if (
                          event.key === "ArrowDown" ||
                          event.key === "ArrowUp"
                        ) {
                          event.preventDefault();
                          setMenuIndex((current) =>
                            event.key === "ArrowDown"
                              ? (current + 1) % fileMatches.length
                              : (current - 1 + fileMatches.length) %
                                fileMatches.length,
                          );
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          const path = fileMatches[menuIndex];
                          if (path) selectFile(path);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setFileMatches([]);
                          return;
                        }
                      }
                      if (
                        event.key === "ArrowUp" &&
                        !draft &&
                        promptHistory.length
                      ) {
                        event.preventDefault();
                        draftStore.update((current) => ({
                          ...current,
                          text: promptHistory.at(-1) ?? "",
                        }));
                        return;
                      }
                      if (event.key === "Escape" && fullscreen) {
                        event.preventDefault();
                        setFullscreen(false);
                        return;
                      }
                      if (commandMenuOpen) {
                        if (
                          event.key === "ArrowDown" ||
                          event.key === "ArrowUp"
                        ) {
                          event.preventDefault();
                          setCommandIndex((current) =>
                            event.key === "ArrowDown"
                              ? (current + 1) % matchingCommands.length
                              : (current - 1 + matchingCommands.length) %
                                matchingCommands.length,
                          );
                          return;
                        }
                        if (
                          (event.key === "Enter" || event.key === "Tab") &&
                          matchingCommands.length > 0
                        ) {
                          event.preventDefault();
                          const command = matchingCommands[commandIndex];
                          if (command)
                            selectCommand(command.name, command.inputHint);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          draftStore.update((current) => ({
                            ...current,
                            text: `${current.text} `,
                          }));
                          return;
                        }
                      }
                      if (
                        event.key === "Enter" &&
                        !event.nativeEvent.isComposing
                      ) {
                        if (event.shiftKey) return;
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                </div>
                <div className="composer-footer">
                  <div className="composer-tools">
                    {canAttach && (
                      <label
                        className="icon attach"
                        title="Attach files"
                        aria-label="Attach files"
                      >
                        <Paperclip size={17} />
                        <input
                          className="file-input"
                          type="file"
                          multiple
                          disabled={attachments.length >= maxFiles}
                          onChange={(event) => void attach(event)}
                        />
                      </label>
                    )}
                    <button
                      type="button"
                      className="icon"
                      aria-label={
                        fullscreen
                          ? "Exit fullscreen composer"
                          : "Open fullscreen composer"
                      }
                      title={
                        fullscreen ? "Exit fullscreen" : "Fullscreen composer"
                      }
                      onClick={() => setFullscreen((value) => !value)}
                    >
                      {fullscreen ? (
                        <Minimize2 size={17} />
                      ) : (
                        <Maximize2 size={17} />
                      )}
                    </button>
                    {harness.capabilities.includes("session-config") &&
                      visibleConfig?.map((option) =>
                        option.type === "select" ? (
                          <label className="session-config" key={option.id}>
                            <span className="sr-only">
                              {option.category === "thought_level"
                                ? "Effort"
                                : option.name}
                            </span>
                            <select
                              aria-label={
                                option.category === "thought_level"
                                  ? "Effort"
                                  : option.name
                              }
                              value={
                                option.category === "model"
                                  ? (selectedModelId ?? option.currentValue)
                                  : option.currentValue
                              }
                              disabled={actionsDisabled}
                              onChange={(event) =>
                                void action("config", {
                                  id: option.id,
                                  value: event.currentTarget.value,
                                })
                              }
                            >
                              {(option.category === "model"
                                ? modelOptions
                                : option.category === "thought_level"
                                  ? thoughtLevelOptions
                                  : option.options
                              ).map(({ value, name }) => (
                                <option key={value} value={value}>
                                  {name}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : null,
                      )}
                    {(!harness.capabilities.includes("session-config") ||
                      !visibleConfig?.length) && (
                      <span className="composer-meta">
                        <Code2 size={14} />
                        {startOnSend && !connected
                          ? "Workspace starts automatically"
                          : currentModel?.type === "select"
                            ? `${harness.agentName} · ${modelOptions.find(({ value }) => value === selectedModelId)?.name ?? selectedModelId ?? harness.protocol}`
                            : `${harness.agentName} · ${harness.protocol}`}
                      </span>
                    )}
                  </div>
                  <div className="turn-actions">
                    {canSteer && (
                      <label className="steer-mode">
                        <span className="sr-only">Active turn delivery</span>
                        <select
                          aria-label="Active turn delivery"
                          value={steerQueue}
                          disabled={actionsDisabled}
                          onChange={(event) =>
                            setSteerQueue(
                              event.currentTarget.value as
                                | "steering"
                                | "followUp",
                            )
                          }
                        >
                          <option value="steering">Steer now</option>
                          <option value="followUp">Queue next</option>
                        </select>
                        <ChevronDown
                          className="steer-chevron"
                          size={13}
                          aria-hidden="true"
                        />
                      </label>
                    )}
                    {busy && snapshot?.turnId && (
                      <button
                        type="button"
                        className="icon stop"
                        title="Stop turn"
                        aria-label="Stop turn"
                        disabled={actionsDisabled}
                        onClick={() =>
                          void action("cancel", { id: snapshot.turnId })
                        }
                      >
                        <Square size={15} fill="currentColor" />
                      </button>
                    )}
                    {snapshot && (
                      <ContextControl
                        snapshot={snapshot}
                        usage={usage}
                        modelCapacity={selectedModel}
                        canCompact={snapshot.commands.some(
                          ({ name }) => name === "compact",
                        )}
                        compacting={compacting}
                        onCompact={compactContext}
                      />
                    )}
                    {(!busy || canSteer) && (
                      <button
                        type="submit"
                        className="icon primary"
                        title={
                          canSteer
                            ? steerQueue === "steering"
                              ? "Steer active turn"
                              : "Queue after active turn"
                            : "Send message"
                        }
                        aria-label={
                          canSteer
                            ? steerQueue === "steering"
                              ? "Steer active turn"
                              : "Queue after active turn"
                            : "Send message"
                        }
                        disabled={
                          actionsDisabled ||
                          promptUnavailable ||
                          (!draft.trim() && !attachments.length)
                        }
                      >
                        {canSteer ? (
                          <ArrowDownToLine size={19} />
                        ) : (
                          <ArrowUp size={20} />
                        )}
                        <span className="send-label">
                          {canSteer
                            ? steerQueue === "steering"
                              ? "Steer"
                              : "Queue"
                            : "Send"}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
      {dragActive && (
        <div className="drop-overlay" aria-hidden="true">
          <div>
            <Paperclip size={22} />
            <strong>Drop files to attach</strong>
            <span>Up to {maxFiles} files, 2 MB each.</span>
          </div>
        </div>
      )}
    </main>
  );
}
