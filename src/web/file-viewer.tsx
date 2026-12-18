import {
  ChevronRight,
  Download,
  File,
  Folder,
  FolderOpen,
  Upload,
  WrapText,
} from "lucide-react";
import mammoth from "mammoth";
import {
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown from "react-markdown";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism";
import remarkGfm from "remark-gfm";
import {
  type FileContentResponse,
  type FileTreeResponse,
  fileTreeResponse,
  type WorkspaceFileLocation,
} from "../shared/session.ts";

type FileNode = FileTreeResponse["entries"][number];
type ViewMode = "source" | "preview";

function resolveMarkdownPath(current: string, href: string): string | null {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return null;
  const directory = current.split("/").slice(0, -1);
  for (const segment of href.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") directory.pop();
    else directory.push(segment);
  }
  return directory.join("/");
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function postJson<T>(
  base: string,
  route: string,
  body: object,
  parse: (value: unknown) => T,
): Promise<T> {
  const response = await fetch(`${base}/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "File request failed.",
    );
  }
  return parse(payload);
}

async function fetchFileBlob(
  base: string,
  path: string,
  disposition: "inline" | "attachment",
): Promise<Blob> {
  const response = await fetch(`${base}/download`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, disposition }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "File download failed.",
    );
  }
  return response.blob();
}

export function TreeDirectory({
  base,
  path,
  label,
  depth,
  selected,
  refreshKey,
  onOpen,
  onUpload,
  onShowMenu,
}: {
  base: string;
  path: string;
  label: string;
  depth: number;
  selected: string | null;
  refreshKey: number;
  onOpen: (path: string) => void;
  onUpload: (directory: string) => void;
  onShowMenu: (event: ReactMouseEvent, directory: string) => void;
}) {
  const [open, setOpen] = useState(path === "");
  const [listing, setListing] = useState<FileTreeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || refreshKey < 0) return;
    let active = true;
    void postJson(base, "tree", { path }, (value) =>
      fileTreeResponse.parse(value),
    ).then(
      (value) => {
        if (!active) return;
        setListing(value);
        setError(null);
      },
      (failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "Directory unavailable.",
          );
      },
    );
    return () => {
      active = false;
    };
  }, [base, open, path, refreshKey]);

  return (
    <div className="file-tree-directory">
      <div className="file-tree-item">
        <button
          type="button"
          className="file-tree-row directory"
          style={{ paddingLeft: 8 + depth * 14 }}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          onContextMenu={(event) => onShowMenu(event, path)}
        >
          <ChevronRight
            size={11}
            className={open ? "file-chevron is-open" : "file-chevron"}
          />
          {open ? <FolderOpen size={14} /> : <Folder size={14} />}
          <span>{label}</span>
        </button>
        <button
          type="button"
          className="file-row-action"
          aria-label={`Upload files to ${label}`}
          title={`Upload to ${label}`}
          onClick={() => onUpload(path)}
        >
          <Upload size={12} />
        </button>
      </div>
      {open && error && <p className="file-tree-error">{error}</p>}
      {open && listing && (
        <div>
          {listing.entries.map((entry) =>
            entry.kind === "directory" ? (
              <TreeDirectory
                key={entry.path}
                base={base}
                path={entry.path}
                label={entry.name}
                depth={depth + 1}
                selected={selected}
                refreshKey={refreshKey}
                onOpen={onOpen}
                onUpload={onUpload}
                onShowMenu={onShowMenu}
              />
            ) : (
              <FileRow
                key={entry.path}
                base={base}
                entry={entry}
                depth={depth + 1}
                active={selected === entry.path}
                onOpen={onOpen}
                onShowMenu={onShowMenu}
              />
            ),
          )}
          {!listing.entries.length && (
            <div
              className="file-tree-empty"
              style={{ paddingLeft: 24 + depth * 14 }}
            >
              Empty folder
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FileRow({
  base,
  entry,
  depth,
  active,
  onOpen,
  onShowMenu,
}: {
  base: string;
  entry: FileNode;
  depth: number;
  active: boolean;
  onOpen: (path: string) => void;
  onShowMenu: (event: ReactMouseEvent, directory: string) => void;
}) {
  const directory = entry.path.replace(/\/[^/]*$/, "");
  const [error, setError] = useState<string | null>(null);
  const errorTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(errorTimer.current), []);
  const showError = (message: string) => {
    clearTimeout(errorTimer.current);
    setError(message);
    errorTimer.current = window.setTimeout(() => {
      setError((current) => (current === message ? null : current));
    }, 4_000);
  };
  return (
    <>
      <div className={active ? "file-tree-item active" : "file-tree-item"}>
        <button
          type="button"
          className="file-tree-row"
          style={{ paddingLeft: 18 + depth * 14 }}
          aria-current={active ? "true" : undefined}
          onClick={() => onOpen(entry.path)}
          onContextMenu={(event) => onShowMenu(event, directory)}
        >
          <File size={13} />
          <span>{entry.name}</span>
        </button>
        <button
          type="button"
          className="file-row-action"
          aria-label={`Download ${entry.name}`}
          title={`Download ${entry.name}`}
          onClick={() => {
            clearTimeout(errorTimer.current);
            setError(null);
            void downloadFile(base, entry.path).catch((failure) =>
              showError(
                failure instanceof Error
                  ? failure.message
                  : "File download failed.",
              ),
            );
          }}
        >
          <Download size={13} />
        </button>
      </div>
      {error && <p className="file-tree-error">{error}</p>}
    </>
  );
}

async function downloadFile(base: string, path: string): Promise<void> {
  const blob = await fetchFileBlob(base, path, "attachment");
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = path.split("/").at(-1) ?? "download";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function FileViewer({
  base,
  file,
  onOpen,
  reveal,
}: {
  base: string;
  file: FileContentResponse;
  onOpen: (path: string) => void;
  reveal?: WorkspaceFileLocation;
}) {
  const markdown = file.language === "markdown";
  const html = file.language === "html";
  const previewable =
    file.previewKind === "image" ||
    file.previewKind === "audio" ||
    file.previewKind === "pdf" ||
    file.previewKind === "docx";
  const hasPreview = markdown || html || previewable;
  const [mode, setMode] = useState<ViewMode>(
    markdown && !reveal?.line ? "preview" : "source",
  );
  const [wrap, setWrap] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const [docxHtml, setDocxHtml] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // The runner's nanosecond revision detects same-size content replacements
  // without downloading every open binary preview on each polling cycle.
  // biome-ignore lint/correctness/useExhaustiveDependencies: path and revision define the preview version.
  useEffect(() => {
    setPreviewError(null);
    setDocxHtml(null);
    setObjectUrl(null);
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, [file.path, file.revision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision retries changed same-size files.
  useEffect(() => {
    if (mode !== "preview" || !previewable || objectUrl || docxHtml) return;
    let active = true;
    void fetchFileBlob(base, file.path, "inline").then(
      async (blob) => {
        if (!active) return;
        try {
          if (file.previewKind === "docx") {
            const result = await mammoth.convertToHtml({
              arrayBuffer: await blob.arrayBuffer(),
            });
            if (active) setDocxHtml(result.value);
            return;
          }
          if (!active) return;
          const url = URL.createObjectURL(blob);
          objectUrlRef.current = url;
          setObjectUrl(url);
        } catch (failure) {
          if (active)
            setPreviewError(
              failure instanceof Error
                ? failure.message
                : "Preview unavailable.",
            );
        }
      },
      (failure: unknown) => {
        if (active)
          setPreviewError(
            failure instanceof Error ? failure.message : "Preview unavailable.",
          );
      },
    );
    return () => {
      active = false;
    };
  }, [
    base,
    docxHtml,
    file.path,
    file.previewKind,
    file.revision,
    mode,
    objectUrl,
  ]);
  useEffect(
    () => () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    },
    [],
  );

  const lines = useMemo(() => file.content.split("\n").length, [file.content]);
  const line = reveal?.line;
  const highlighted = line !== undefined && line <= lines ? line : undefined;
  useLayoutEffect(() => {
    if (reveal?.line && file.previewKind === "text") setMode("source");
  }, [reveal, file.previewKind]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !reveal || highlighted === undefined || mode !== "source")
      return;
    const target = content.querySelector(`[data-file-line="${highlighted}"]`);
    if (!target) return;
    content.scrollTop +=
      target.getBoundingClientRect().top -
      content.getBoundingClientRect().top -
      (content.clientHeight - target.getBoundingClientRect().height) / 2;
  }, [reveal, highlighted, mode]);
  return (
    <div className="file-viewer-shell">
      <div className="file-viewer-toolbar">
        <code className="file-viewer-path" title={file.path}>
          {file.path}
        </code>
        <span className="file-viewer-meta">
          {file.language} · {lines} lines · {formatSize(file.size)}
        </span>
        <div className="file-viewer-controls">
          {hasPreview && (
            <fieldset className="file-viewer-mode-switch">
              <legend className="sr-only">View mode</legend>
              <button
                type="button"
                aria-pressed={mode === "source"}
                onClick={() => setMode("source")}
              >
                Source
              </button>
              <button
                type="button"
                aria-pressed={mode === "preview"}
                onClick={() => setMode("preview")}
              >
                Preview
              </button>
            </fieldset>
          )}
          {mode === "source" && file.previewKind === "text" && (
            <button
              type="button"
              className="file-viewer-icon-button"
              aria-label="Toggle word wrap"
              aria-pressed={wrap}
              onClick={() => setWrap((value) => !value)}
            >
              <WrapText size={14} />
            </button>
          )}
          <button
            type="button"
            className="file-viewer-icon-button"
            aria-label={`Download ${file.path}`}
            onClick={() =>
              void downloadFile(base, file.path).catch((failure) =>
                setPreviewError(
                  failure instanceof Error
                    ? failure.message
                    : "File download failed.",
                ),
              )
            }
          >
            <Download size={14} />
          </button>
        </div>
      </div>
      <div className="file-viewer-content" ref={contentRef}>
        {file.truncated ? (
          <div className="file-viewer-state">
            File too large for preview. webharness limits text previews to 256
            KB and image or document previews to 10 MB.
          </div>
        ) : previewError ? (
          <div className="file-viewer-state error">{previewError}</div>
        ) : mode === "preview" && markdown ? (
          <div className="markdown-body markdown-file-preview">
            <Markdown
              skipHtml
              remarkPlugins={[remarkGfm]}
              components={{
                a: ({ href, children }) => {
                  const local = href
                    ? resolveMarkdownPath(file.path, href)
                    : null;
                  if (local)
                    return (
                      <a
                        href={href}
                        onClick={(event) => {
                          event.preventDefault();
                          onOpen(local);
                        }}
                      >
                        {children}
                      </a>
                    );
                  if (href?.startsWith("#"))
                    return <a href={href}>{children}</a>;
                  return href ? (
                    <a href={href} target="_blank" rel="noreferrer">
                      {children}
                    </a>
                  ) : (
                    <span>{children}</span>
                  );
                },
                img: ({ alt }) => (alt ? <span>[Image: {alt}]</span> : null),
              }}
            >
              {file.content}
            </Markdown>
          </div>
        ) : mode === "preview" && html ? (
          <iframe
            title={`Preview ${file.path}`}
            sandbox=""
            srcDoc={file.content}
          />
        ) : mode === "preview" && file.previewKind === "image" && objectUrl ? (
          <div className="media-preview">
            <img src={objectUrl} alt={file.path} />
          </div>
        ) : mode === "preview" && file.previewKind === "audio" && objectUrl ? (
          <div className="media-preview">
            {/* Workspace audio is user-selected content; captions are unavailable. */}
            {/* biome-ignore lint/a11y/useMediaCaption: arbitrary workspace files have no caption track */}
            <audio src={objectUrl} controls />
          </div>
        ) : mode === "preview" && file.previewKind === "pdf" && objectUrl ? (
          <iframe title={`Preview ${file.path}`} src={objectUrl} />
        ) : mode === "preview" && file.previewKind === "docx" && docxHtml ? (
          <iframe title={`Preview ${file.path}`} sandbox="" srcDoc={docxHtml} />
        ) : file.previewKind === "text" ? (
          <SyntaxHighlighter
            language={file.language === "text" ? "plaintext" : file.language}
            style={vscDarkPlus}
            showLineNumbers
            wrapLines={highlighted !== undefined}
            lineProps={(number) =>
              number === highlighted
                ? { "data-file-line": number, className: "file-highlight-line" }
                : {}
            }
            wrapLongLines={wrap}
            customStyle={{
              margin: 0,
              minHeight: "100%",
              background: "var(--bg)",
            }}
          >
            {file.content}
          </SyntaxHighlighter>
        ) : (
          <div className="file-viewer-state">
            {file.previewKind === "binary"
              ? "This binary file has no preview. Download it to open it."
              : "This file has no source preview. Choose Preview or download it."}
          </div>
        )}
      </div>
    </div>
  );
}
