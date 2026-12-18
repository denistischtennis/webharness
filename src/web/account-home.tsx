import {
  Activity,
  Archive,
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
import { type ReactNode, useEffect, useState } from "react";
import type { HarnessDescriptor } from "../shared/harness.ts";
import {
  type ModelCatalog,
  type ProviderCatalog,
  type PublicAccount,
  type PublicWorkspace,
  type PublicWorkspaceSession,
  publicWorkspaceSession,
  type WebVersion,
  webBuildMatchesServer,
} from "../shared/portal.ts";
import type { SessionEntry, WorkspaceFileLocation } from "../shared/session.ts";
import { AdminAccountsPage, AdminAuditPage } from "./admin-pages.tsx";
import { ArchivePage } from "./archive-page.tsx";
import {
  type ConversationDrafts,
  createConversationDraft,
} from "./chat-drafts.ts";
import { WorkspaceFiles } from "./files.tsx";
import { NewSessionDialog } from "./new-session-dialog.tsx";
import {
  ActivityPage,
  DiagnosticsPage,
  TasksPage,
  UsagePage,
} from "./operations-pages.tsx";
import { parsePortalResponse as parse, rawRequest } from "./portal-client.ts";
import { SettingsPage } from "./settings-page.tsx";
import { readView, type View, viewUrl } from "./view.ts";
import { VpnsPage } from "./vpns-page.tsx";
import { WorkspacePage } from "./workspace-page.tsx";
import { WorkspacesPage } from "./workspaces-page.tsx";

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

export function AccountHome({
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
