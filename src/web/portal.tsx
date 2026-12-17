import {
  Activity,
  Archive,
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  Ellipsis,
  Folder,
  Gauge,
  ListTodo,
  LogOut,
  Menu,
  MessageSquare,
  Pencil,
  Plus,
  ScrollText,
  Settings,
  ShieldCheck,
  Square,
  TestTube2,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import type { HarnessDescriptor } from "../shared/harness.ts";
import {
  type ModelCatalog,
  type ProviderCatalog,
  type PublicAccount,
  type PublicWorkspace,
  type PublicWorkspaceSession,
  publicWorkspaceSession,
  type WebVersion,
  type WorkspaceUsage,
  webBuildMatchesServer,
  workspaceUsage,
} from "../shared/portal.ts";
import {
  type FileTreeResponse,
  fileTreeResponse,
  type SessionEntry,
  type WorkspaceFileLocation,
  workspaceMkdirResponse,
} from "../shared/session.ts";
import { AdminAccountsPage, AdminAuditPage } from "./admin-pages.tsx";
import { ArchivePage } from "./archive-page.tsx";
import { AuthPanel } from "./auth-panel.tsx";
import {
  Conversation,
  type ConversationDrafts,
  createConversationDraft,
} from "./chat.tsx";
import { ManagedExtensionsSummary } from "./extensions-pages.tsx";
import { WorkspaceFiles } from "./files.tsx";
import {
  ActivityPage,
  DiagnosticsPage,
  TasksPage,
  UsagePage,
} from "./operations-pages.tsx";
import { Page } from "./page.tsx";
import { parsePortalResponse as parse, rawRequest } from "./portal-client.ts";
import { SettingsPage } from "./settings-page.tsx";
import { readView, type View, viewUrl } from "./view.ts";
import { VpnsPage } from "./vpns-page.tsx";
import { WorkspacesPage } from "./workspaces-page.tsx";

export interface PortalProps {
  account: PublicAccount | null;
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  providers: ProviderCatalog;
  serverVersion: string;
  webVersion: WebVersion | null;
  /** Re-reads GET /api/portal in the parent after auth changes. */
  onRefresh: () => Promise<void>;
}

/** Account-mode surface: sign-in and redemption, workspace portal, admin area. */
export function Portal({
  account,
  workspaces,
  harnesses,
  models,
  providers,
  serverVersion,
  webVersion,
  onRefresh,
}: PortalProps) {
  if (!account) return <AuthPanel onSuccess={() => void onRefresh()} />;
  return (
    <AccountHome
      key={account.id}
      account={account}
      workspaces={workspaces}
      harnesses={harnesses}
      models={models}
      providers={providers}
      serverVersion={serverVersion}
      webVersion={webVersion}
      onRefresh={onRefresh}
    />
  );
}

const collapsedWorkspaceStorageKey = "wh.collapsed-workspaces.v1";
const collapsedNavigationStorageKey = "wh.collapsed-navigation.v1";

function readStringSet(key: string): Set<string> {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return new Set(
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function persistStringSet(key: string, value: Set<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...value]));
  } catch {
    // Collapsed navigation is best-effort; storage can be unavailable.
  }
}

function readCollapsedWorkspaces(): Set<string> {
  return readStringSet(collapsedWorkspaceStorageKey);
}

function persistCollapsedWorkspaces(value: Set<string>): void {
  persistStringSet(collapsedWorkspaceStorageKey, value);
}

function readCollapsedNavigation(): Set<string> {
  return readStringSet(collapsedNavigationStorageKey);
}

function NewSessionDialog({
  workspace,
  onClose,
  onCreated,
}: {
  workspace: PublicWorkspace;
  onClose(): void;
  onCreated(session: PublicWorkspaceSession): void;
}) {
  const [name, setName] = useState(`Session ${workspace.sessions.length + 1}`);
  const [folder, setFolder] = useState("");
  const [browsePath, setBrowsePath] = useState("");
  const [listing, setListing] = useState<FileTreeResponse | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function browse(path: string) {
    setBrowsePath(path);
    setListing(null);
    try {
      setListing(
        parse(
          fileTreeResponse,
          await rawRequest("POST", `/workspaces/${workspace.id}/tree`, {
            path,
          }),
        ),
      );
    } catch (failure) {
      setListing({ path, entries: [] });
      setError(
        failure instanceof Error
          ? failure.message
          : "Workspace folders could not be listed.",
      );
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: list the workspace root once per dialog mount.
  useEffect(() => {
    void browse("");
  }, []);

  async function createFolder() {
    const value = newFolderName.trim();
    if (!value) return;
    try {
      const created = parse(
        workspaceMkdirResponse,
        await rawRequest("POST", `/workspaces/${workspace.id}/mkdir`, {
          path: browsePath ? `${browsePath}/${value}` : value,
        }),
      );
      setFolder(created.path);
      setNewFolderName("");
      setError(null);
      void browse(browsePath);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The folder could not be created.",
      );
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(
        parse(
          publicWorkspaceSession,
          await rawRequest("POST", `/workspaces/${workspace.id}/sessions`, {
            name: name.trim(),
            folder,
          }),
        ),
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The session could not be created.",
      );
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section
        className="new-session-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
      >
        <header>
          <div>
            <span>{workspace.name}</span>
            <h2 id="new-session-title">New session</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close new session dialog"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="new-session-name">Name</label>
          <input
            id="new-session-name"
            type="text"
            required
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <p className="folder-label">Working folder</p>
          <div className="folder-manager">
            <div className="manager-header">
              {browsePath !== "" ? (
                <button
                  type="button"
                  className="manager-up"
                  aria-label="Up one level"
                  onClick={() =>
                    void browse(browsePath.split("/").slice(0, -1).join("/"))
                  }
                >
                  <ArrowLeft size={13} />
                </button>
              ) : null}
              <button
                type="button"
                className={
                  folder === browsePath
                    ? "manager-path is-active"
                    : "manager-path"
                }
                onClick={() => setFolder(browsePath)}
                title={browsePath || "Workspace root"}
              >
                <Folder size={13} aria-hidden="true" />
                <span>{browsePath || "Workspace root"}</span>
                {folder === browsePath ? (
                  <Check size={13} aria-hidden="true" />
                ) : null}
              </button>
            </div>
            <div className="manager-list">
              {!listing ? (
                <p className="folder-empty">Loading folders…</p>
              ) : listing.entries.some(
                  (entry) => entry.kind === "directory",
                ) ? (
                listing.entries
                  .filter((entry) => entry.kind === "directory")
                  .map((entry) => (
                    <button
                      type="button"
                      key={entry.path}
                      className={
                        entry.path === folder ? "is-selected" : undefined
                      }
                      onClick={() => {
                        if (entry.path === folder) void browse(entry.path);
                        else setFolder(entry.path);
                      }}
                    >
                      <Folder
                        size={13}
                        className="row-icon"
                        aria-hidden="true"
                      />
                      <span className="item-text">{entry.name}</span>
                      {entry.path === folder ? (
                        <Check
                          size={13}
                          className="row-check"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  ))
              ) : (
                <p className="folder-empty">Empty folder</p>
              )}
            </div>
            <div className="manager-create">
              <label htmlFor="new-folder-name">New folder named</label>
              <input
                id="new-folder-name"
                type="text"
                pattern="[A-Za-z0-9._\-]{1,64}"
                value={newFolderName}
                onChange={(event) =>
                  setNewFolderName(event.currentTarget.value)
                }
              />
              <button type="button" onClick={() => void createFolder()}>
                Create
              </button>
            </div>
          </div>
          {error && (
            <div className="notice error" role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}
          <button type="submit" className="primary wide" disabled={busy}>
            Create session
          </button>
        </form>
      </section>
    </div>
  );
}

function AccountHome({
  account,
  workspaces,
  harnesses,
  models,
  providers,
  serverVersion,
  webVersion,
  onRefresh,
}: {
  account: PublicAccount;
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  providers: ProviderCatalog;
  serverVersion: string;
  webVersion: WebVersion | null;
  onRefresh: () => Promise<void>;
}) {
  const [view, updateView] = useState(readView);
  const [drafts] = useState<ConversationDrafts>(() => new Map());
  const [navigation, setNavigation] = useState(false);
  const [panel, setPanel] = useState<
    "explorer" | "changes" | "terminal" | null
  >(null);
  const [reveal, setReveal] = useState<{
    workspace: string;
    file: WorkspaceFileLocation;
  } | null>(null);
  function showPanel(next: typeof panel) {
    setReveal(null);
    setPanel(next);
  }
  const [error, setError] = useState<string | null>(null);
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState(
    readCollapsedWorkspaces,
  );
  const [creatingWorkspace, setCreatingWorkspace] =
    useState<PublicWorkspace | null>(null);
  const [collapsedNavigation, setCollapsedNavigation] = useState(
    readCollapsedNavigation,
  );

  useEffect(() => {
    function onPopState() {
      updateView(readView());
      setNavigation(false);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function setView(next: View, replace = false) {
    const url = viewUrl(next);
    if (
      url !==
      `${window.location.pathname}${window.location.search}${window.location.hash}`
    ) {
      if (replace) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
    }
    updateView(next);
  }

  const menuButton = (
    <button
      type="button"
      className="icon mobile-only"
      title="Open navigation"
      aria-label="Open navigation"
      aria-expanded={navigation}
      aria-controls="workspaces"
      onClick={() => setNavigation(true)}
    >
      <Menu size={21} />
    </button>
  );
  function setWorkspaceCollapsed(id: string, collapsed: boolean): void {
    setCollapsedWorkspaces((current) => {
      if (current.has(id) === collapsed) return current;
      const next = new Set(current);
      if (collapsed) next.add(id);
      else next.delete(id);
      persistCollapsedWorkspaces(next);
      return next;
    });
  }
  function setNavigationCollapsed(id: string, collapsed: boolean): void {
    setCollapsedNavigation((current) => {
      if (current.has(id) === collapsed) return current;
      const next = new Set(current);
      if (collapsed) next.add(id);
      else next.delete(id);
      persistStringSet(collapsedNavigationStorageKey, next);
      return next;
    });
  }
  function navigationSection(
    id: string,
    label: string,
    children: ReactNode,
  ): ReactNode {
    const collapsed = collapsedNavigation.has(id);
    return (
      <section className="navigation-section">
        <button
          type="button"
          className="navigation-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={`navigation-${id}`}
          onClick={() => setNavigationCollapsed(id, !collapsed)}
        >
          <ChevronRight className="navigation-section-chevron" size={13} />
          <span>{label}</span>
        </button>
        <div id={`navigation-${id}`} hidden={collapsed}>
          {children}
        </div>
      </section>
    );
  }

  const isAdmin = account.role === "admin";

  async function signOut() {
    try {
      await rawRequest("POST", "/logout");
      setView({ kind: "overview" }, true);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    }
  }

  async function finishCreate(
    workspace: PublicWorkspace,
    session: PublicWorkspaceSession,
  ) {
    setWorkspaceCollapsed(workspace.id, false);
    await onRefresh();
    setView({ kind: "workspace", id: workspace.id, sessionId: session.id });
    setNavigation(false);
  }

  async function forkSession(
    workspace: PublicWorkspace,
    sourceSessionId: string,
    entry: Extract<SessionEntry, { kind: "user" }>,
  ) {
    const suggested =
      `Fork of ${workspace.sessions.find(({ id }) => id === sourceSessionId)?.name ?? "session"}`.slice(
        0,
        80,
      );
    const name = window.prompt("Session name", suggested)?.trim();
    if (!name) return;
    try {
      const session = parse(
        publicWorkspaceSession,
        await rawRequest("POST", `/workspaces/${workspace.id}/sessions`, {
          name,
          draft: entry.text,
          sourceSessionId,
          sourceMessageId: entry.id,
        }),
      );
      const target = `/api/workspaces/${workspace.id}/sessions/${session.id}`;
      const store = createConversationDraft(target, entry.text);
      drafts.set(target, store);
      setWorkspaceCollapsed(workspace.id, false);
      await onRefresh();
      setView({ kind: "workspace", id: workspace.id, sessionId: session.id });
      setNavigation(false);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The session fork could not be created.",
      );
    }
  }

  async function sessionAction(
    workspace: PublicWorkspace,
    session: PublicWorkspace["sessions"][number],
    action: "rename" | "archive" | "restore" | "stop" | "delete",
  ) {
    let body: object = {};
    if (action === "rename") {
      const name = window.prompt("Session name", session.name)?.trim();
      if (!name || name === session.name) return;
      body = { name };
    }
    if (
      action === "stop" &&
      !window.confirm(`Stop the active turn in ${session.name}?`)
    )
      return;
    if (
      action === "delete" &&
      !window.confirm(
        `Delete ${session.name} and its native harness history permanently?`,
      )
    )
      return;
    try {
      await rawRequest(
        "POST",
        `/workspaces/${workspace.id}/sessions/${session.id}/${action}`,
        action === "delete" ? { native: true } : body,
      );
      if (action === "delete")
        drafts.delete(`/api/workspaces/${workspace.id}/sessions/${session.id}`);
      if (
        view.kind === "workspace" &&
        view.sessionId === session.id &&
        (action === "archive" || action === "delete")
      )
        setView({ kind: "overview" }, true);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The session action could not be completed.",
      );
    }
  }

  function currentWorkspace() {
    if (view.kind === "workspace")
      return workspaces.find(({ id }) => id === view.id);
    if (workspaces.length === 1) return workspaces[0];
  }

  return (
    <div className="shell">
      {navigation && (
        <button
          type="button"
          className="scrim"
          aria-label="Close workspace navigation"
          onClick={() => setNavigation(false)}
        />
      )}
      <aside
        id="workspaces"
        className={navigation ? "sidebar is-open" : "sidebar"}
      >
        <div className="brand">
          <span className="brand-wordmark">
            <span>web</span>harness
          </span>
          <button
            type="button"
            className="icon mobile-only"
            title="Close navigation"
            aria-label="Close navigation"
            onClick={() => setNavigation(false)}
          >
            <X size={18} />
          </button>
        </div>
        <button
          type="button"
          className="sidebar-new-session"
          disabled={currentWorkspace()?.provisioning.state === "provisioning"}
          onClick={() => {
            const workspace = currentWorkspace();
            if (workspace?.provisioning.state === "ready")
              setCreatingWorkspace(workspace);
            else if (!workspace) {
              setView({ kind: "overview" });
              setNavigation(false);
              window.setTimeout(
                () => document.getElementById("workspace-name")?.focus(),
                0,
              );
            }
          }}
        >
          <Plus size={15} />
          New Session
        </button>
        <nav aria-label="Workspaces">
          <h2>Workspaces</h2>
          <button
            type="button"
            className="thread"
            aria-current={view.kind === "overview" ? "page" : undefined}
            onClick={() => {
              setView({ kind: "overview" });
              setNavigation(false);
            }}
          >
            <Folder size={15} />
            <span>All workspaces</span>
          </button>
          {workspaces.map((workspace) => {
            const collapsed = collapsedWorkspaces.has(workspace.id);
            const sessionsId = `workspace-${workspace.id}-sessions`;
            return (
              <div className="workspace-nav" key={workspace.id}>
                <button
                  type="button"
                  className={`workspace-nav-heading${view.kind === "workspace" && view.id === workspace.id ? " is-active" : ""}`}
                  aria-label={`${collapsed ? "Expand" : "Collapse"} ${workspace.name}`}
                  aria-expanded={!collapsed}
                  aria-controls={sessionsId}
                  onClick={() =>
                    setWorkspaceCollapsed(workspace.id, !collapsed)
                  }
                >
                  <ChevronRight className="workspace-chevron" size={14} />
                  <Folder size={15} />
                  <span>{workspace.name}</span>
                  <small>
                    {
                      workspace.sessions.filter(
                        ({ archivedAt }) => archivedAt === null,
                      ).length
                    }
                  </small>
                </button>
                {workspace.provisioning.state === "ready" && (
                  <fieldset
                    className="workspace-sessions"
                    id={sessionsId}
                    aria-label={`${workspace.name} sessions`}
                    hidden={collapsed}
                  >
                    <legend className="workspace-sessions-label">
                      Sessions
                    </legend>
                    {workspace.sessions
                      .filter(({ archivedAt }) => archivedAt === null)
                      .map((session) => (
                        <div className="session-nav-row" key={session.id}>
                          <a
                            href={viewUrl({
                              kind: "workspace",
                              id: workspace.id,
                              sessionId: session.id,
                            })}
                            className="thread session-thread"
                            aria-current={
                              view.kind === "workspace" &&
                              view.id === workspace.id &&
                              view.sessionId === session.id
                                ? "page"
                                : undefined
                            }
                            onClick={(event) => {
                              if (
                                event.ctrlKey ||
                                event.metaKey ||
                                event.shiftKey ||
                                event.altKey
                              )
                                return;
                              event.preventDefault();
                              setWorkspaceCollapsed(workspace.id, false);
                              setView({
                                kind: "workspace",
                                id: workspace.id,
                                sessionId: session.id,
                              });
                              setNavigation(false);
                            }}
                          >
                            <MessageSquare size={14} />
                            <span>{session.name}</span>
                            {session.folder ? (
                              <small className="session-folder">
                                {session.folder}
                              </small>
                            ) : null}
                          </a>
                          <details className="session-menu">
                            <summary aria-label={`Manage ${session.name}`}>
                              <Ellipsis size={14} />
                            </summary>
                            <div className="session-menu-popover">
                              <button
                                type="button"
                                onClick={() =>
                                  void sessionAction(
                                    workspace,
                                    session,
                                    "rename",
                                  )
                                }
                              >
                                <Pencil size={13} /> Rename
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void sessionAction(
                                    workspace,
                                    session,
                                    "archive",
                                  )
                                }
                              >
                                <Archive size={13} /> Archive
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void sessionAction(workspace, session, "stop")
                                }
                              >
                                <Square size={13} /> Stop
                              </button>
                              <button
                                type="button"
                                className="danger-action"
                                onClick={() =>
                                  void sessionAction(
                                    workspace,
                                    session,
                                    "delete",
                                  )
                                }
                              >
                                <Trash2 size={13} /> Delete
                              </button>
                            </div>
                          </details>
                        </div>
                      ))}
                  </fieldset>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="thread"
            aria-current={view.kind === "archive" ? "page" : undefined}
            onClick={() => {
              setView({ kind: "archive" });
              setNavigation(false);
            }}
          >
            <Archive size={15} />
            <span>Archive</span>
          </button>
          {navigationSection(
            "account",
            "Account",
            <>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "settings" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "settings" });
                  setNavigation(false);
                }}
              >
                <Settings size={15} />
                <span>Settings</span>
              </button>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "vpn" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "vpn" });
                  setNavigation(false);
                }}
              >
                <ShieldCheck size={15} />
                <span>VPN</span>
              </button>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "activity" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "activity" });
                  setNavigation(false);
                }}
              >
                <ListTodo size={15} />
                <span>Activity</span>
              </button>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "diagnostics" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "diagnostics" });
                  setNavigation(false);
                }}
              >
                <Activity size={15} />
                <span>Diagnostics</span>
              </button>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "usage" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "usage" });
                  setNavigation(false);
                }}
              >
                <Gauge size={15} />
                <span>Usage</span>
              </button>
              <button
                type="button"
                className="thread"
                aria-current={view.kind === "tasks" ? "page" : undefined}
                onClick={() => {
                  setView({ kind: "tasks" });
                  setNavigation(false);
                }}
              >
                <TestTube2 size={15} />
                <span>Tests & builds</span>
              </button>
            </>,
          )}
          {isAdmin &&
            navigationSection(
              "administration",
              "Administration",
              <>
                <button
                  type="button"
                  className="thread"
                  aria-current={view.kind === "accounts" ? "page" : undefined}
                  onClick={() => {
                    setView({ kind: "accounts" });
                    setNavigation(false);
                  }}
                >
                  <Users size={15} />
                  <span>Accounts</span>
                </button>
                <button
                  type="button"
                  className="thread"
                  aria-current={view.kind === "audit" ? "page" : undefined}
                  onClick={() => {
                    setView({ kind: "audit" });
                    setNavigation(false);
                  }}
                >
                  <ScrollText size={15} />
                  <span>Audit</span>
                </button>
              </>,
            )}
        </nav>
        <div className="sidebar-footer">
          <span className="dot" />
          <span className="account-id">{account.username}</span>
          <button
            type="button"
            className="secondary"
            onClick={() => void signOut()}
          >
            <LogOut size={14} />
            Sign out
          </button>
        </div>
      </aside>
      <div className="viewport">
        {error && (
          <div className="notice error page-error" role="alert">
            <CircleAlert size={16} />
            <span>{error}</span>
          </div>
        )}
        {!webBuildMatchesServer(serverVersion, webVersion) && (
          <div className="notice version-warning page-error" role="alert">
            <CircleAlert size={16} />
            <span>
              The web app and API come from different builds (web{" "}
              {webVersion?.gitSha ?? "unknown"}, API {serverVersion}). Some
              features may fail until the operator rebuilds the bundle and
              restarts the API from the same checkout.
            </span>
          </div>
        )}
        {view.kind === "overview" && (
          <WorkspacesPage
            workspaces={workspaces}
            harnesses={harnesses}
            menuButton={menuButton}
            onOpen={(workspace) => {
              setWorkspaceCollapsed(workspace.id, false);
              const session = workspace.sessions.find(
                ({ archivedAt }) => archivedAt === null,
              );
              if (session)
                setView({
                  kind: "workspace",
                  id: workspace.id,
                  sessionId: session.id,
                });
              else
                setError(
                  "This workspace has no active session. Create a new session first.",
                );
            }}
            onRefresh={onRefresh}
          />
        )}
        {view.kind === "archive" && (
          <ArchivePage
            workspaces={workspaces}
            menuButton={menuButton}
            onAction={sessionAction}
          />
        )}
        {view.kind === "settings" && (
          <SettingsPage
            models={models}
            providers={providers}
            menuButton={menuButton}
            initialTab={view.tab}
            onRefresh={onRefresh}
          />
        )}
        {view.kind === "activity" && (
          <ActivityPage workspaces={workspaces} menuButton={menuButton} />
        )}
        {view.kind === "diagnostics" && (
          <DiagnosticsPage menuButton={menuButton} />
        )}
        {view.kind === "usage" && (
          <UsagePage workspaces={workspaces} menuButton={menuButton} />
        )}
        {view.kind === "vpn" && (
          <VpnsPage
            workspaces={workspaces}
            menuButton={menuButton}
            onRefresh={onRefresh}
          />
        )}
        {view.kind === "tasks" && (
          <TasksPage
            workspaces={workspaces}
            menuButton={menuButton}
            onReveal={(workspace, file) => {
              setPanel("explorer");
              setReveal({ workspace, file });
            }}
          />
        )}
        {view.kind === "workspace" &&
          (() => {
            const workspace =
              workspaces.find((entry) => entry.id === view.id) ?? null;
            return (
              <div className="workspace-layout">
                <WorkspacePage
                  key={`${view.id}:${view.sessionId}`}
                  drafts={drafts}
                  workspace={workspace}
                  sessionId={view.sessionId}
                  harnesses={harnesses}
                  models={models}
                  menuButton={menuButton}
                  onOpenFiles={() => showPanel("explorer")}
                  onOpenChanges={() => showPanel("changes")}
                  onOpenTerminal={() => showPanel("terminal")}
                  onRevealFile={(file) => {
                    setPanel("explorer");
                    setReveal({ workspace: view.id, file: { ...file } });
                  }}
                  onChanged={() => void onRefresh()}
                  onSelectSession={(id) =>
                    setView({ kind: "workspace", id: view.id, sessionId: id })
                  }
                  onForkMessage={(entry) =>
                    workspace &&
                    void forkSession(workspace, view.sessionId, entry)
                  }
                />
                {workspace && (
                  <WorkspaceFiles
                    key={workspace.id}
                    base={`/api/workspaces/${workspace.id}`}
                    workspace={workspace.name}
                    open={panel !== null}
                    initialTab={panel ?? "explorer"}
                    reveal={
                      reveal?.workspace === workspace.id ? reveal.file : null
                    }
                    onClose={() => showPanel(null)}
                  />
                )}
              </div>
            );
          })()}
        {isAdmin && view.kind === "accounts" && (
          <AdminAccountsPage menuButton={menuButton} />
        )}
        {isAdmin && view.kind === "audit" && (
          <AdminAuditPage menuButton={menuButton} />
        )}
      </div>
      {creatingWorkspace ? (
        <NewSessionDialog
          workspace={creatingWorkspace}
          onClose={() => setCreatingWorkspace(null)}
          onCreated={(session) => {
            setCreatingWorkspace(null);
            void finishCreate(creatingWorkspace, session);
          }}
        />
      ) : null}
    </div>
  );
}

/** Generic main column for pages without a live conversation. */

function WorkspacePage({
  workspace,
  sessionId,
  drafts,
  harnesses,
  models,
  menuButton,
  onOpenFiles,
  onOpenChanges,
  onOpenTerminal,
  onRevealFile,
  onChanged,
  onSelectSession,
  onForkMessage,
}: {
  workspace: PublicWorkspace | null;
  sessionId: string;
  drafts: ConversationDrafts;
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  menuButton: ReactNode;
  onOpenFiles: () => void;
  onOpenChanges: () => void;
  onOpenTerminal: () => void;
  onRevealFile: (location: WorkspaceFileLocation) => void;
  onChanged: () => void;
  onSelectSession: (id: string) => void;
  onForkMessage: (entry: Extract<SessionEntry, { kind: "user" }>) => void;
}) {
  const [usage, setUsage] = useState<WorkspaceUsage | undefined>();
  useEffect(() => {
    if (!workspace) return;
    const abort = new AbortController();
    void fetch(`/api/workspaces/${workspace.id}/usage`, {
      signal: abort.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const parsed = workspaceUsage.safeParse(await response.json());
        if (parsed.success && !abort.signal.aborted) setUsage(parsed.data);
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [workspace]);
  if (
    !workspace?.sessions.some(
      ({ id, archivedAt }) => id === sessionId && archivedAt === null,
    )
  )
    return (
      <Page title="Workspace" menuButton={menuButton}>
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>This workspace session is no longer available.</span>
        </div>
      </Page>
    );
  const harness = harnesses.find(({ id }) => id === workspace.harness);
  if (!harness) return null;
  return (
    <Conversation
      base={`/api/workspaces/${workspace.id}/sessions/${sessionId}`}
      drafts={drafts}
      workspace={workspace.name}
      harness={harness}
      models={models}
      extensionsPanel={<ManagedExtensionsSummary workspaceId={workspace.id} />}
      usage={usage}
      menuButton={menuButton}
      onOpenFiles={onOpenFiles}
      onOpenChanges={onOpenChanges}
      onOpenTerminal={onOpenTerminal}
      onRevealFile={onRevealFile}
      startOnSend
      sessionTabs={workspace.sessions.filter(
        ({ archivedAt }) => archivedAt === null,
      )}
      activeSessionId={sessionId}
      onSelectSession={onSelectSession}
      onForkMessage={onForkMessage}
      onStreamClosed={() => void onChanged()}
    />
  );
}

/** Catalog, upgrade preview, and mutation calls for one workspace bundle. */
