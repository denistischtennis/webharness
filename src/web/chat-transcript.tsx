import {
  Bot,
  Check,
  CheckSquare,
  ChevronDown,
  CircleAlert,
  CircleSlash,
  Code2,
  Copy,
  Download,
  FilePenLine,
  FilePlus2,
  FileText,
  Globe2,
  Layers,
  LoaderCircle,
  Paperclip,
  RotateCw,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  PromptFileInput,
  SessionEntry,
  WorkspaceFileLocation,
} from "../shared/session.ts";
import type { InterfacePreferences } from "./preferences.ts";
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function plainMarkdown(value: string): string {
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

export function attachmentDataUrl(file: PromptFileInput): string {
  const mime = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(file.mime)
    ? file.mime
    : "application/octet-stream";
  return `data:${mime};base64,${file.data}`;
}

const textAttachmentTypes: Record<string, true> = {
  "application/json": true,
  "application/javascript": true,
  "application/xml": true,
  "application/yaml": true,
  "application/x-yaml": true,
};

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

export function TranscriptEntryView({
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

export function ProcessView({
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

/** The M0 conversation surface: status header, transcript, permission and composer. */
