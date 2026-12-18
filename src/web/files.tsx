import {
  File,
  FileDiff,
  Files,
  Folder,
  LoaderCircle,
  PanelRightClose,
  SquareTerminal,
  Upload,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type FileContentResponse,
  fileContentResponse,
  type WorkspaceFileLocation,
  workspaceUploadChunkBytes,
  workspaceUploadResponse,
} from "../shared/session.ts";
import { GitChanges } from "./changes.tsx";
import { FileViewer, postJson, TreeDirectory } from "./file-viewer.tsx";
import { WorkspaceTerminal } from "./terminal.tsx";

type FileTab = { path: string; file: FileContentResponse };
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
