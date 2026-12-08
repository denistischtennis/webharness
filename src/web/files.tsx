import {
  ChevronRight,
  Download,
  File,
  FileDiff,
  Files,
  Folder,
  FolderOpen,
  LoaderCircle,
  PanelRightClose,
  SquareTerminal,
  Upload,
  WrapText,
  X,
} from "lucide-react";
import mammoth from "mammoth";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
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
  fileContentResponse,
  fileTreeResponse,
  type WorkspaceFileLocation,
  workspaceUploadChunkBytes,
  workspaceUploadResponse,
} from "../shared/session.ts";
import { GitChanges } from "./changes.tsx";
import { WorkspaceTerminal } from "./terminal.tsx";

type FileNode = FileTreeResponse["entries"][number];
type FileTab = { path: string; file: FileContentResponse };
type ViewMode = "source" | "preview";
type PendingFile = { path: string; request: number };
const filePanelWidthStorageKey = "workspace-harness:file-panel-width";

function readFilePanelWidth(): number {
  let stored = Number.NaN;
  try {
    stored = Number(window.localStorage.getItem(filePanelWidthStorageKey));
  } catch {
    // Storage can be unavailable; fall through to the default width.
  }
  return Number.isFinite(stored) && stored >= 300 && stored <= 900
    ? stored
    : 572;
}

async function postJson<T>(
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

function blobToBase64(blob: Blob, name: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const reader = new FileReader();
  reader.onerror = () => reject(new Error(`Reading ${name || "file"} failed.`));
  reader.onload = () => {
    const dataUrl = String(reader.result ?? "");
    resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
  };
  reader.readAsDataURL(blob);
  return promise;
}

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

function TreeDirectory({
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

function FileViewer({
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

export function WorkspaceFiles({
  base,
  workspace,
  open,
  initialTab = "explorer",
  reveal,
  onClose,
}: {
  base: string;
  workspace: string;
  open: boolean;
  initialTab?: "explorer" | "changes" | "terminal";
  reveal?: WorkspaceFileLocation | null;
  onClose: () => void;
}) {
  const [tabs, setTabs] = useState<FileTab[]>([]);
  const [activeTab, setActiveTab] = useState<string>(initialTab);
  const activeTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const fileRequest = useRef(0);
  const refreshRequest = useRef(0);
  const [pendingFile, setPendingFile] = useState<PendingFile | null>(null);
  const [activeReveal, setActiveReveal] =
    useState<WorkspaceFileLocation | null>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const uploadDirectory = useRef("");
  const [uploading, setUploading] = useState(false);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    directory: string;
  } | null>(null);
  const [panelWidth, setPanelWidth] = useState(readFilePanelWidth);
  const panelStyle = {
    "--file-panel-width": `${panelWidth}px`,
  } as CSSProperties;
  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (window.matchMedia("(max-width: 900px)").matches) return;
      event.preventDefault();
      const startX = event.clientX;
      const handle = event.currentTarget;
      const panel = handle.parentElement;
      if (!(panel instanceof HTMLElement)) return;
      const startWidth = panel.getBoundingClientRect().width;
      let width = startWidth;
      panel.classList.add("resizing");
      handle.setPointerCapture(event.pointerId);
      const move = (next: PointerEvent) => {
        const maximum = Math.min(900, window.innerWidth - 360);
        width = Math.round(
          Math.min(maximum, Math.max(300, startWidth + startX - next.clientX)),
        );
        panel.style.setProperty("--file-panel-width", `${width}px`);
        setPanelWidth(width);
      };
      const stop = () => {
        panel.classList.remove("resizing");
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
        try {
          window.localStorage.setItem(filePanelWidthStorageKey, String(width));
        } catch {
          // Width persistence is best-effort.
        }
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", stop);
      handle.addEventListener("pointercancel", stop);
    },
    [],
  );
  useEffect(() => {
    if (open) setActiveTab(initialTab);
  }, [initialTab, open]);

  const readFile = useCallback(
    (path: string) =>
      postJson(base, "file", { path }, (value) =>
        fileContentResponse.parse(value),
      ),
    [base],
  );
  const openFile = useCallback(
    async (path: string, location?: WorkspaceFileLocation) => {
      const request = ++fileRequest.current;
      setError(null);
      setPendingFile({ path, request });
      setActiveTab(path);
      try {
        const file = await readFile(path);
        if (request !== fileRequest.current) return;
        setTabs((current) => {
          const index = current.findIndex((tab) => tab.path === path);
          if (index < 0) return [...current, { path, file }];
          return current.map((tab) =>
            tab.path === path ? { path, file } : tab,
          );
        });
        setActiveReveal(location ?? null);
      } catch (failure) {
        if (request !== fileRequest.current) return;
        setActiveTab("explorer");
        setError(
          failure instanceof Error ? failure.message : "File preview failed.",
        );
      } finally {
        setPendingFile((current) =>
          current?.request === request ? null : current,
        );
      }
    },
    [readFile],
  );
  useEffect(() => {
    if (open && reveal) void openFile(reveal.path, reveal);
  }, [open, reveal, openFile]);
  const refresh = useCallback(() => {
    setRefreshKey((value) => value + 1);
    const tab = activeTabRef.current;
    if (tab === "explorer" || tab === "changes" || tab === "terminal") return;
    const request = ++refreshRequest.current;
    for (const { path } of tabsRef.current)
      void readFile(path).then(
        (file) => {
          if (request !== refreshRequest.current) return;
          setTabs((current) =>
            current.map((candidate) =>
              candidate.path === path ? { path, file } : candidate,
            ),
          );
        },
        () => undefined,
      );
  }, [readFile]);
  const uploadFiles = useCallback(
    async (directory: string, files: File[]) => {
      setUploading(true);
      setError(null);
      try {
        const chunkSize = workspaceUploadChunkBytes;
        for (const file of files) {
          const path = directory ? `${directory}/${file.name}` : file.name;
          if (file.size <= chunkSize) {
            await postJson(
              base,
              "upload",
              { path, content: await blobToBase64(file, file.name) },
              (value) => workspaceUploadResponse.parse(value),
            );
            continue;
          }
          for (let offset = 0; offset < file.size; offset += chunkSize) {
            const end = Math.min(offset + chunkSize, file.size);
            const content = await blobToBase64(
              file.slice(offset, end),
              file.name,
            );
            await postJson(
              base,
              "upload",
              { path, content, offset, eof: end === file.size },
              (value) => workspaceUploadResponse.parse(value),
            );
          }
        }
      } catch (failure) {
        setError(
          failure instanceof Error ? failure.message : "File upload failed.",
        );
      } finally {
        setUploading(false);
        refresh();
      }
    },
    [base, refresh],
  );
  const promptUpload = useCallback(
    (directory: string) => {
      if (uploading) return;
      uploadDirectory.current = directory;
      uploadInput.current?.click();
    },
    [uploading],
  );
  const showMenu = useCallback(
    (event: ReactMouseEvent, directory: string) => {
      if (uploading) return;
      event.preventDefault();
      setMenu({ x: event.clientX, y: event.clientY, directory });
    },
    [uploading],
  );
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  const closeTab = useCallback((path: string) => {
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.path === path);
      const next = current.filter((tab) => tab.path !== path);
      setActiveTab((active) =>
        active === path
          ? (next[Math.max(0, index - 1)]?.path ?? "explorer")
          : active,
      );
      return next;
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const events = new EventSource(`${base}/file-events`);
    let timer = 0;
    const scheduleRefresh = () => {
      clearTimeout(timer);
      timer = window.setTimeout(refresh, 120);
    };
    events.onopen = scheduleRefresh;
    events.onmessage = scheduleRefresh;
    return () => {
      clearTimeout(timer);
      events.close();
    };
  }, [base, open, refresh]);
  useEffect(() => {
    if (!open) return;
    const interval = window.setInterval(refresh, 2_000);
    return () => clearInterval(interval);
  }, [open, refresh]);

  return (
    <aside
      id="workspace-file-panel"
      className={open ? "right-panel open" : "right-panel"}
      aria-hidden={!open}
      inert={!open ? true : undefined}
      aria-label="Workspace files"
      style={panelStyle}
    >
      <button
        type="button"
        className="right-panel-resize"
        aria-label="Resize file panel"
        onPointerDown={startResize}
      />
      <header className="right-panel-toolbar">
        <div className="file-tab-list" role="tablist" aria-label="Open files">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "explorer"}
            className="file-tab pinned"
            onClick={() => setActiveTab("explorer")}
          >
            <Files size={13} />
            <span>Explorer</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "changes"}
            className="file-tab pinned"
            onClick={() => setActiveTab("changes")}
          >
            <FileDiff size={13} />
            <span>Changes</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "terminal"}
            className="file-tab pinned"
            onClick={() => setActiveTab("terminal")}
          >
            <SquareTerminal size={13} />
            <span>Terminal</span>
          </button>
          {pendingFile &&
            !tabs.some(({ path }) => path === pendingFile.path) && (
              <div
                className="file-tab active file-tab-loading"
                aria-live="polite"
              >
                <LoaderCircle size={12} />
                <span>{pendingFile.path.split("/").at(-1)}</span>
              </div>
            )}
          {tabs.map((tab) => (
            <div
              className={
                activeTab === tab.path ? "file-tab active" : "file-tab"
              }
              key={tab.path}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === tab.path}
                title={tab.path}
                onClick={() => setActiveTab(tab.path)}
              >
                <File size={12} />
                <span>{tab.path.split("/").at(-1)}</span>
              </button>
              <button
                type="button"
                className="file-tab-close"
                aria-label={`Close ${tab.path}`}
                onClick={() => closeTab(tab.path)}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
        <input
          ref={uploadInput}
          type="file"
          multiple
          className="file-upload-input"
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = "";
            if (files.length) void uploadFiles(uploadDirectory.current, files);
          }}
        />
        <button
          type="button"
          className="file-viewer-icon-button"
          aria-label="Upload files to workspace root"
          disabled={uploading}
          onClick={() => promptUpload("")}
        >
          {uploading ? <LoaderCircle size={15} /> : <Upload size={15} />}
        </button>
        <span className="file-sync-status" role="status">
          Live
        </span>
        <button
          type="button"
          className="file-viewer-icon-button"
          aria-label="Hide file panel"
          onClick={onClose}
        >
          <PanelRightClose size={15} />
        </button>
      </header>
      {menu && (
        <div
          className="file-context-menu"
          role="menu"
          aria-label="Folder actions"
          style={{
            left: Math.min(menu.x, window.innerWidth - 188),
            top: Math.min(menu.y, window.innerHeight - 52),
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menu.directory;
              setMenu(null);
              promptUpload(target);
            }}
          >
            <Upload size={12} />
            <span>Upload files…</span>
          </button>
        </div>
      )}
      <section
        className="workspace-files"
        aria-label="Workspace files"
        hidden={activeTab !== "explorer"}
      >
        <div className="workspace-file-root">
          <Folder size={13} />
          <span>{workspace}</span>
        </div>
        {error && <p className="file-tree-error">{error}</p>}
        <div className="file-tree">
          <TreeDirectory
            base={base}
            path=""
            label={workspace}
            depth={0}
            selected={activeTab === "explorer" ? null : activeTab}
            refreshKey={refreshKey}
            onOpen={(path) => void openFile(path)}
            onUpload={promptUpload}
            onShowMenu={showMenu}
          />
        </div>
      </section>
      <GitChanges
        base={base}
        active={activeTab === "changes"}
        refreshKey={refreshKey}
      />
      <WorkspaceTerminal base={base} active={activeTab === "terminal"} />
      {pendingFile && !tabs.some(({ path }) => path === pendingFile.path) && (
        <div className="file-tab-panel" role="status" aria-label="Loading file">
          <div className="file-viewer-state file-viewer-loading">
            <LoaderCircle size={18} />
            <span>Opening {pendingFile.path}…</span>
          </div>
        </div>
      )}
      {tabs.map((tab) => (
        <div
          className="file-tab-panel"
          hidden={activeTab !== tab.path}
          key={tab.path}
          role="tabpanel"
          aria-label={tab.path}
        >
          <FileViewer
            base={base}
            file={tab.file}
            reveal={
              activeTab === tab.path && activeReveal?.path === tab.path
                ? activeReveal
                : undefined
            }
            onOpen={(path) => void openFile(path)}
          />
        </div>
      ))}
    </aside>
  );
}
