import {
  Activity,
  Archive,
  ArchiveRestore,
  Bot,
  Brain,
  ChevronRight,
  CircleAlert,
  Container,
  Cpu,
  Download,
  Ellipsis,
  Folder,
  Gauge,
  KeyRound,
  ListTodo,
  LogOut,
  Menu,
  MessageSquare,
  Pencil,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  TestTube2,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import type { HarnessDescriptor, HarnessId } from "../shared/harness.ts";
import {
  type ActivityReport,
  activityReport,
  adminAccounts,
  auditEntries,
  type CustomModelInput,
  type CustomProviderInput,
  type DiagnosticReport,
  diagnosticReport,
  inviteResult,
  type ModelCatalog,
  type ProviderCatalog,
  type PublicAccount,
  type PublicWorkspace,
  publicWorkspace,
  publicWorkspaceSession,
  runtimeWorkspace,
  type UsageReport,
  usageReport,
  type WorkspaceUsage,
  workspaceProvisioning,
  workspaceUsage,
} from "../shared/portal.ts";
import {
  type GlobalMcps,
  type GlobalSkills,
  type GlobalTools,
  globalMcps,
  globalSkills,
  globalTools,
  type ManagedExtensions,
  managedExtensions,
  managedExtensionsTest,
  managedExtensionUpgrade,
  type SessionEntry,
  taskDashboard,
  taskRunResult,
  type WorkspaceFileLocation,
} from "../shared/session.ts";
import {
  type AccountSettingsResponse,
  accountSettingsResponse,
  type HarnessSettingInput,
  type HarnessSettingsResponse,
  updateSettingsResponse,
} from "../shared/settings.ts";
import {
  type WorkspaceImageSettings,
  workspaceImageBuildResult,
  workspaceImageBuildStatus,
  workspaceImageSettings,
} from "../shared/workspace-image.ts";
import {
  Conversation,
  type ConversationDrafts,
  createConversationDraft,
} from "./chat.tsx";
import { WorkspaceFiles } from "./files.tsx";
import {
  type InterfacePreferences,
  readInterfacePreferences,
} from "./preferences.ts";
import {
  InterfaceSettings,
  NativeSettingsGroups,
} from "./settings-controls.tsx";

/** One request against the account API; throws the server-provided error message. */
async function request(
  method: "GET" | "POST",
  path: string,
  body: object = {},
): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method,
    ...(method === "GET"
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "The request was rejected.",
    );
  return payload;
}

function parse<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) throw new Error("Invalid API response.");
  return result.data;
}

type RuntimeStatus = z.infer<typeof runtimeWorkspace>["status"];

async function fetchWorkspaceStatus(id: string): Promise<RuntimeStatus> {
  return parse(runtimeWorkspace, await request("GET", `/workspaces/${id}`))
    .status;
}

export interface PortalProps {
  account: PublicAccount | null;
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  providers: ProviderCatalog;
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
      onRefresh={onRefresh}
    />
  );
}

const hashInviteCode = (): string | null =>
  /^#invite=([\w-]{43})$/.exec(window.location.hash)?.[1] ?? null;

function AuthPanel({ onSuccess }: { onSuccess: () => void }) {
  const prefilled = hashInviteCode();
  const [tab, setTab] = useState<"sign-in" | "redeem">(
    prefilled ? "redeem" : "sign-in",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState(prefilled ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent, path: string, body: object) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await request("POST", path, body);
      onSuccess();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand auth-brand">
          <span className="brand-wordmark">
            <span>web</span>harness
          </span>
        </div>
        <div className="tabs" role="tablist" aria-label="Authentication">
          <button
            type="button"
            role="tab"
            id="tab-sign-in"
            aria-selected={tab === "sign-in"}
            aria-controls="panel-sign-in"
            onClick={() => setTab("sign-in")}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            id="tab-redeem"
            aria-selected={tab === "redeem"}
            aria-controls="panel-redeem"
            onClick={() => setTab("redeem")}
          >
            Redeem invitation
          </button>
        </div>
        {error && (
          <div className="notice error" role="alert">
            <CircleAlert size={16} />
            <span>{error}</span>
          </div>
        )}
        {tab === "sign-in" ? (
          <form
            className="auth-form"
            id="panel-sign-in"
            role="tabpanel"
            aria-labelledby="tab-sign-in"
            onSubmit={(event) =>
              void submit(event, "/login", { username, password })
            }
          >
            <label htmlFor="sign-in-username">Username</label>
            <input
              id="sign-in-username"
              type="text"
              required
              maxLength={64}
              autoComplete="username"
              pattern="[A-Za-z0-9][A-Za-z0-9._-]*"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
            <label htmlFor="sign-in-password">Password</label>
            <input
              id="sign-in-password"
              type="password"
              maxLength={256}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <button type="submit" className="primary wide" disabled={busy}>
              Sign in
            </button>
          </form>
        ) : (
          <form
            className="auth-form"
            id="panel-redeem"
            role="tabpanel"
            aria-labelledby="tab-redeem"
            onSubmit={(event) =>
              void submit(event, "/invitations/redeem", { code, password })
            }
          >
            <label htmlFor="redeem-code">Invitation code</label>
            <input
              id="redeem-code"
              type="text"
              required
              pattern="[A-Za-z0-9_\-]{43}"
              spellCheck={false}
              placeholder="Paste the 43-character code"
              value={code}
              onChange={(event) => setCode(event.currentTarget.value)}
            />
            <label htmlFor="redeem-password">Choose a password</label>
            <input
              id="redeem-password"
              type="password"
              maxLength={256}
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <button type="submit" className="primary wide" disabled={busy}>
              Redeem invitation
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

type SettingsTab =
  | "interface"
  | "safety"
  | "models"
  | "agent"
  | "providers"
  | "omp"
  | "extensions";

const settingsTabValues: Record<SettingsTab, true> = {
  interface: true,
  safety: true,
  models: true,
  agent: true,
  providers: true,
  omp: true,
  extensions: true,
};

const isSettingsTab = (value: string | null): value is SettingsTab =>
  value !== null && value in settingsTabValues;

type View =
  | { kind: "overview" }
  | { kind: "workspace"; id: string; sessionId: string }
  | { kind: "archive" }
  | { kind: "settings"; tab?: SettingsTab }
  | { kind: "diagnostics" }
  | { kind: "activity" }
  | { kind: "usage" }
  | { kind: "tasks" }
  | { kind: "accounts" }
  | { kind: "audit" };

function readView(): View {
  const params = new URLSearchParams(window.location.search);
  const id = params.get("workspace");
  const sessionId = params.get("session");
  if (id && sessionId) return { kind: "workspace", id, sessionId };
  const page = params.get("view");
  if (page === "settings") {
    const tab = params.get("tab");
    return {
      kind: "settings",
      ...(isSettingsTab(tab) ? { tab } : {}),
    };
  }
  if (
    page === "archive" ||
    page === "diagnostics" ||
    page === "activity" ||
    page === "usage" ||
    page === "tasks" ||
    page === "accounts" ||
    page === "audit"
  )
    return { kind: page };
  return { kind: "overview" };
}

function viewUrl(view: View): string {
  if (view.kind === "overview") return "/";
  if (view.kind === "workspace")
    return `/?${new URLSearchParams({ workspace: view.id, session: view.sessionId })}`;
  const params =
    view.kind === "settings"
      ? new URLSearchParams({
          view: "settings",
          ...(view.tab && view.tab !== "interface" ? { tab: view.tab } : {}),
        })
      : new URLSearchParams({ view: view.kind });
  return `/?${params}`;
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
  window.localStorage.setItem(key, JSON.stringify([...value]));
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

function AccountHome({
  account,
  workspaces,
  harnesses,
  models,
  providers,
  onRefresh,
}: {
  account: PublicAccount;
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  providers: ProviderCatalog;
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
      await request("POST", "/logout");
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

  async function createSession(workspace: PublicWorkspace) {
    const suggested = `Session ${workspace.sessions.length + 1}`;
    const name = window.prompt("Session name", suggested)?.trim();
    if (!name) return;
    try {
      const session = parse(
        publicWorkspaceSession,
        await request("POST", `/workspaces/${workspace.id}/sessions`, { name }),
      );
      setWorkspaceCollapsed(workspace.id, false);
      await onRefresh();
      setView({ kind: "workspace", id: workspace.id, sessionId: session.id });
      setNavigation(false);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The session could not be created.",
      );
    }
  }

  async function forkSession(
    workspace: PublicWorkspace,
    sourceSessionId: string,
    entry: Extract<SessionEntry, { kind: "user" }>,
  ) {
    const suggested = `Fork of ${workspace.sessions.find(({ id }) => id === sourceSessionId)?.name ?? "session"}`;
    const name = window.prompt("Session name", suggested)?.trim();
    if (!name) return;
    try {
      const session = parse(
        publicWorkspaceSession,
        await request("POST", `/workspaces/${workspace.id}/sessions`, {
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
    action: "rename" | "archive" | "restore" | "delete",
  ) {
    let body: object = {};
    if (action === "rename") {
      const name = window.prompt("Session name", session.name)?.trim();
      if (!name || name === session.name) return;
      body = { name };
    }
    if (
      action === "delete" &&
      !window.confirm(
        `Delete ${session.name} and its native harness history permanently?`,
      )
    )
      return;
    try {
      await request(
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
              void createSession(workspace);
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
        {view.kind === "overview" && (
          <OverviewPage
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
            account={account}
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
                  accountModel={account.model}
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
    </div>
  );
}

/** Generic main column for pages without a live conversation. */
function downloadJson(name: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([`${JSON.stringify(value, null, 2)}\n`], {
      type: "application/json",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function ActivityPage({
  workspaces,
  menuButton,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
}) {
  const [report, setReport] = useState<ActivityReport | null>(null);
  const [status, setStatus] = useState("all");
  const [agent, setAgent] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setReport(parse(activityReport, await request("GET", "/activity")));
      setError(null);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Activity could not be loaded.",
      );
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 2_000);
    return () => window.clearInterval(timer);
  }, [load]);
  const agents = [
    ...new Set(
      (report?.workspaces ?? []).flatMap((workspace) =>
        workspace.sessions.flatMap((session) =>
          session.subagents.map(({ agent: name }) => name),
        ),
      ),
    ),
  ].sort();
  const items = (report?.workspaces ?? []).flatMap((workspace) =>
    workspace.sessions.flatMap((session) => [
      ...session.tasks.map((task) => ({
        kind: "task" as const,
        workspace,
        session,
        task,
      })),
      ...session.subagents.map((subagent) => ({
        kind: "subagent" as const,
        workspace,
        session,
        subagent,
      })),
    ]),
  );
  const filtered = items.filter((item) => {
    const itemStatus =
      item.kind === "task" ? item.task.status : item.subagent.status;
    const itemAgent = item.kind === "subagent" ? item.subagent.agent : null;
    return (
      (status === "all" || itemStatus === status) &&
      (agent === "all" || itemAgent === agent)
    );
  });
  return (
    <Page
      title="Activity"
      menuButton={menuButton}
      actions={
        <button type="button" className="secondary" onClick={() => void load()}>
          <RefreshCw size={14} /> Refresh
        </button>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      <div className="operation-filters">
        <label>
          Status
          <select
            aria-label="Filter activity by status"
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value)}
          >
            <option value="all">All</option>
            <option value="pending">Pending</option>
            <option value="in_progress">In progress</option>
            <option value="running">Running</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="aborted">Aborted</option>
          </select>
        </label>
        <label>
          Agent
          <select
            aria-label="Filter activity by agent"
            value={agent}
            onChange={(event) => setAgent(event.currentTarget.value)}
          >
            <option value="all">All agents</option>
            {agents.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!report && !error && <p className="empty-line">Loading activity…</p>}
      {report && !filtered.length && (
        <p className="empty-line">No matching tasks or subagents.</p>
      )}
      <section className="activity-dashboard" aria-label="Workspace activity">
        {filtered.map((item) => {
          const workspaceName =
            workspaces.find(({ id }) => id === item.workspace.id)?.name ??
            item.workspace.name;
          return item.kind === "task" ? (
            <details
              className="operation-card activity-card"
              key={`${item.workspace.id}:${item.session.id}:task:${item.task.id}`}
              open={item.task.status !== "completed"}
            >
              <summary>
                <ChevronRight size={14} />
                <span className="activity-card-title">
                  <strong>{item.task.content}</strong>
                  <small>
                    {workspaceName} · {item.session.name}
                  </small>
                </span>
                <span>{item.task.status.replaceAll("_", " ")}</span>
              </summary>
              <dl>
                <dt>Priority</dt>
                <dd>{item.task.priority ?? "not supplied"}</dd>
                <dt>Phase</dt>
                <dd>{item.task.phase ?? "not supplied"}</dd>
                <dt>Dependencies</dt>
                <dd>{item.task.dependsOn.join(", ") || "none supplied"}</dd>
                <dt>Blocker</dt>
                <dd>{item.task.blockedBy ?? "none supplied"}</dd>
              </dl>
            </details>
          ) : (
            <details
              className="operation-card activity-card"
              data-depth={item.subagent.parentId ? "1" : "0"}
              key={`${item.workspace.id}:${item.session.id}:agent:${item.subagent.id}`}
              open={
                item.subagent.status === "running" ||
                item.subagent.status === "failed"
              }
            >
              <summary>
                <ChevronRight size={14} />
                <span className="activity-card-title">
                  <strong>{item.subagent.agent}</strong>
                  <small>{item.subagent.task}</small>
                </span>
                <span>{item.subagent.status.replaceAll("_", " ")}</span>
              </summary>
              <dl>
                <dt>Workspace</dt>
                <dd>{workspaceName}</dd>
                <dt>Session</dt>
                <dd>{item.session.name}</dd>
                <dt>Parent</dt>
                <dd>{item.subagent.parentId ?? "main agent"}</dd>
                <dt>Current step</dt>
                <dd>{item.subagent.currentStep ?? "not supplied"}</dd>
                <dt>Current tool</dt>
                <dd>{item.subagent.currentTool ?? "none"}</dd>
                <dt>Runtime</dt>
                <dd>
                  {item.subagent.durationMs === null
                    ? "not supplied"
                    : `${(item.subagent.durationMs / 1_000).toFixed(1)}s`}
                </dd>
              </dl>
            </details>
          );
        })}
      </section>
    </Page>
  );
}

function DiagnosticsPage({ menuButton }: { menuButton: ReactNode }) {
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const load = useCallback(
    async () =>
      setReport(diagnosticReport.parse(await request("GET", "/diagnostics"))),
    [],
  );
  useEffect(() => void load(), [load]);
  return (
    <Page
      title="Diagnostics"
      menuButton={menuButton}
      actions={
        <>
          <button
            type="button"
            className="secondary"
            onClick={() => void load()}
          >
            <RefreshCw size={14} /> Refresh
          </button>
          <button
            type="button"
            className="secondary"
            disabled={!report}
            onClick={() => report && downloadJson("diagnostics.json", report)}
          >
            Export redacted JSON
          </button>
        </>
      }
    >
      {report && (
        <section className="operations-grid" aria-label="System health">
          {["api", "database", "runtime", "modelGateway"].map((key) => (
            <section className="operation-card" key={key}>
              <strong>{key}</strong>
              <span>{String(report[key as keyof DiagnosticReport])}</span>
            </section>
          ))}
          {report.workspaces.map((workspace) => (
            <section className="operation-card wide" key={workspace.id}>
              <h2>{workspace.name}</h2>
              <dl>
                <dt>Harness</dt>
                <dd>
                  {workspace.harness} {workspace.harnessVersion ?? ""}
                </dd>
                <dt>Container</dt>
                <dd>{workspace.container}</dd>
                <dt>Runner</dt>
                <dd>{workspace.runner}</dd>
                <dt>Image</dt>
                <dd>{workspace.image ?? "—"}</dd>
                <dt>Bundle</dt>
                <dd>{workspace.bundleVersion ?? "—"}</dd>
                <dt>MCP</dt>
                <dd>{workspace.mcp ?? "—"}</dd>
              </dl>
            </section>
          ))}
        </section>
      )}
    </Page>
  );
}

function UsagePage({
  workspaces,
  menuButton,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
}) {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [model, setModel] = useState("");
  const load = useCallback(
    async () =>
      setReport(
        usageReport.parse(
          await request("POST", "/account/usage", {
            ...(workspaceId ? { workspaceId } : {}),
            ...(model ? { model } : {}),
            limit: 500,
          }),
        ),
      ),
    [workspaceId, model],
  );
  useEffect(() => void load(), [load]);
  return (
    <Page
      title="Persistent usage"
      menuButton={menuButton}
      actions={
        <button
          type="button"
          className="secondary"
          disabled={!report}
          onClick={() => report && downloadJson("usage.json", report)}
        >
          Export JSON
        </button>
      }
    >
      <div className="operation-filters">
        <label>
          Workspace
          <select
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.currentTarget.value)}
          >
            <option value="">All</option>
            {workspaces.map((workspace) => (
              <option value={workspace.id} key={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <input
            value={model}
            onChange={(event) => setModel(event.currentTarget.value)}
          />
        </label>
      </div>
      {report && (
        <>
          <div className="usage-thresholds">
            {report.thresholds.map(({ percent, reached }) => (
              <span data-reached={reached} key={percent}>
                {percent}%
              </span>
            ))}
          </div>
          <table className="operations-table">
            <thead>
              <tr>
                <th>At</th>
                <th>Workspace</th>
                <th>Model</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {report.entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{new Date(entry.at).toLocaleString()}</td>
                  <td>
                    {workspaces.find(({ id }) => id === entry.workspaceId)
                      ?.name ?? entry.workspaceId}
                  </td>
                  <td>{entry.model}</td>
                  <td>{entry.inputTokens ?? "—"}</td>
                  <td>{entry.outputTokens ?? "—"}</td>
                  <td>${entry.costUsd.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const before = String(
                new FormData(event.currentTarget).get("before"),
              );
              if (before)
                void request("POST", "/account/usage/delete", {
                  before: new Date(before).toISOString(),
                }).then(() => load());
            }}
          >
            <label>
              Delete entries before <input name="before" type="date" required />
            </label>
            <button type="submit" className="secondary danger-action">
              Apply retention
            </button>
          </form>
        </>
      )}
    </Page>
  );
}

function TasksPage({
  workspaces,
  menuButton,
  onReveal,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
  onReveal: (workspace: string, file: WorkspaceFileLocation) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? "");
  const [dashboard, setDashboard] = useState<z.infer<
    typeof taskDashboard
  > | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/tasks`);
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Tests and builds could not be loaded.",
        );
      setDashboard(taskDashboard.parse(payload));
      setError(null);
    } catch (failure) {
      setDashboard(null);
      setError(
        failure instanceof Error
          ? failure.message
          : "Tests and builds could not be loaded.",
      );
    }
  }, [workspaceId]);
  useEffect(() => void load(), [load]);
  async function run(command: string) {
    setBusy(true);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/tasks-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Task run failed.",
        );
      taskRunResult.parse(payload);
      setError(null);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Task run failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Page title="Tests & builds" menuButton={menuButton}>
      <label>
        Workspace
        <select
          value={workspaceId}
          onChange={(event) => setWorkspaceId(event.currentTarget.value)}
        >
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {dashboard && (
        <div className="task-dashboard">
          {dashboard.commands.map((command) => (
            <button
              type="button"
              className="secondary"
              disabled={busy || !command.available}
              key={command.id}
              onClick={() => void run(command.id)}
            >
              Run {command.label}
            </button>
          ))}
          {dashboard.latest.map((run, index) => (
            <details
              className="operation-card task-run"
              key={run.id}
              open={index === 0 || run.status === "failed"}
            >
              <summary>
                <ChevronRight size={14} />
                <strong>{run.command}</strong>
                <span data-status={run.status}>{run.status}</span>
                <small>{run.durationMs} ms</small>
              </summary>
              {run.previous && (
                <p>
                  Previous: {run.previous.status} · {run.previous.durationMs} ms
                </p>
              )}
              {!!run.locations.length && (
                <div className="task-run-locations">
                  {run.locations.map((location) => (
                    <button
                      type="button"
                      className="tool-location-link"
                      key={`${location.path}:${location.line}`}
                      onClick={() => onReveal(workspaceId, location)}
                    >
                      {location.path}:{location.line}
                    </button>
                  ))}
                </div>
              )}
              <pre>{run.output}</pre>
            </details>
          ))}
        </div>
      )}
    </Page>
  );
}

function Page({
  title,
  crumb,
  menuButton,
  actions,
  children,
}: {
  title: string;
  crumb?: string;
  menuButton?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="main">
      <header className="topbar">
        {menuButton}
        <div className="breadcrumb">
          {crumb && (
            <>
              <span>{crumb}</span>
              <ChevronRight size={13} />
            </>
          )}
          <h1>{title}</h1>
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      <div className="content">{children}</div>
    </main>
  );
}

function ArchivePage({
  workspaces,
  menuButton,
  onAction,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
  onAction: (
    workspace: PublicWorkspace,
    session: PublicWorkspace["sessions"][number],
    action: "rename" | "archive" | "restore" | "delete",
  ) => Promise<void>;
}) {
  const archived = workspaces.flatMap((workspace) =>
    workspace.sessions
      .filter(({ archivedAt }) => archivedAt !== null)
      .map((session) => ({ workspace, session })),
  );
  return (
    <Page title="Session archive" menuButton={menuButton}>
      {!archived.length && <p className="empty-line">No archived sessions.</p>}
      <ul className="cards">
        {archived.map(({ workspace, session }) => (
          <li className="card" key={session.id}>
            <span className="card-title">{session.name}</span>
            <span className="workspace-owner">{workspace.name}</span>
            <span className="workspace-harness">
              Archived {session.archivedAt}
            </span>
            <div className="card-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => void onAction(workspace, session, "restore")}
              >
                <ArchiveRestore size={14} /> Restore
              </button>
              <button
                type="button"
                className="secondary danger-action"
                onClick={() => void onAction(workspace, session, "delete")}
              >
                <Trash2 size={14} /> Delete permanently
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Page>
  );
}
function WorkspaceCreationProgress({
  workspace,
  onSettled,
  onError,
}: {
  workspace: PublicWorkspace;
  onSettled: (workspace: PublicWorkspace) => void;
  onError: (failure: unknown) => void;
}) {
  const [current, setCurrent] = useState(workspace);
  const settledRef = useRef(onSettled);
  const errorRef = useRef(onError);
  settledRef.current = onSettled;
  errorRef.current = onError;
  const workspaceRef = useRef(current);
  workspaceRef.current = current;
  useEffect(() => {
    if (workspace.provisioning.state !== "provisioning") return;
    let cancelled = false;
    let timer = 0;
    const poll = async () => {
      try {
        const provisioning = parse(
          workspaceProvisioning,
          await request("GET", `/workspaces/${workspace.id}/provisioning`),
        );
        if (cancelled) return;
        const next = { ...workspaceRef.current, provisioning };
        setCurrent(next);
        if (provisioning.state === "provisioning") {
          timer = window.setTimeout(() => void poll(), 400);
        } else {
          settledRef.current(next);
        }
      } catch (failure) {
        if (cancelled) return;
        errorRef.current(failure);
        timer = window.setTimeout(() => void poll(), 1_000);
      }
    };
    timer = window.setTimeout(() => void poll(), 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [workspace.id, workspace.provisioning.state]);
  const status = current.provisioning;
  const failed = status.state === "failed";
  return (
    <li
      className={`card workspace-creation-progress${failed ? " failed" : ""}`}
    >
      <section
        className="workspace-creation-content"
        aria-label={`Creating ${current.name}`}
        aria-live="polite"
      >
        <div className="workspace-creation-header">
          <span className="workspace-creation-spinner" aria-hidden />
          <span className="card-title">{current.name}</span>
          <span className="workspace-harness">
            {failed ? "Creation failed" : "Creating workspace"}
          </span>
          <strong>{status.progress}%</strong>
        </div>
        <div className="workspace-card-progress">
          <strong>
            {failed ? "Workspace creation failed" : status.message}
          </strong>
          <small>
            {failed
              ? status.error
              : "This can take a minute while extensions and tools are installed."}
          </small>
          <progress value={status.progress} max={100}>
            {status.progress}%
          </progress>
        </div>
      </section>
    </li>
  );
}

function OverviewPage({
  workspaces,
  harnesses,
  menuButton,
  onOpen,
  onRefresh,
}: {
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  menuButton: ReactNode;
  onOpen: (workspace: PublicWorkspace) => void;
  onRefresh: () => Promise<void>;
}) {
  const [statuses, setStatuses] = useState<Record<string, RuntimeStatus>>({});
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState<PublicWorkspace | null>(null);
  const [name, setName] = useState("");
  const [harness, setHarness] = useState<HarnessId>(harnesses[0]?.id ?? "omp");
  const [autoStopBusy, setAutoStopBusy] = useState<string | null>(null);
  const [autoStops, setAutoStops] = useState<Record<string, boolean>>({});
  const [lifecycleBusy, setLifecycleBusy] = useState<string | null>(null);
  const [imageWorkspace, setImageWorkspace] = useState<PublicWorkspace | null>(
    null,
  );
  const provisioningWorkspace =
    creating ??
    workspaces.find(
      ({ provisioning }) => provisioning.state === "provisioning",
    ) ??
    null;
  const load = useCallback(async () => {
    setError(null);
    try {
      const entries = await Promise.all(
        workspaces.map(
          async (workspace) =>
            [workspace.id, await fetchWorkspaceStatus(workspace.id)] as const,
        ),
      );
      setStatuses(Object.fromEntries(entries));
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    }
  }, [workspaces]);

  useEffect(() => {
    void load();
  }, [load]);

  async function createWorkspace(event: FormEvent) {
    event.preventDefault();
    if (provisioningWorkspace) return;
    setError(null);
    try {
      const workspace = parse(
        publicWorkspace,
        await request("POST", "/workspaces", { name, harness }),
      );
      setCreating(workspace);
      setName("");
    } catch (failure) {
      setCreating(null);
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    }
  }
  async function finishProvisioning(workspace: PublicWorkspace) {
    await onRefresh();
    if (
      creating?.id === workspace.id &&
      workspace.provisioning.state === "ready"
    ) {
      setCreating(null);
      onOpen(workspace);
    }
  }
  function provisioningError(failure: unknown) {
    setError(
      failure instanceof Error
        ? failure.message
        : "Workspace progress could not be refreshed.",
    );
  }
  async function setAutoStop(workspace: PublicWorkspace, enabled: boolean) {
    if (autoStopBusy) return;
    setAutoStops((current) => ({ ...current, [workspace.id]: enabled }));
    setAutoStopBusy(workspace.id);
    setError(null);
    try {
      await request("POST", `/workspaces/${workspace.id}/auto-stop`, {
        enabled,
      });
      await onRefresh();
    } catch (failure) {
      setAutoStops((current) => ({
        ...current,
        [workspace.id]: workspace.autoStop,
      }));
      setError(
        failure instanceof Error
          ? failure.message
          : "The workspace setting could not be saved.",
      );
    } finally {
      setAutoStopBusy(null);
    }
  }
  async function stopWorkspace(workspace: PublicWorkspace) {
    if (lifecycleBusy) return;
    setLifecycleBusy(workspace.id);
    setError(null);
    try {
      await request("POST", `/workspaces/${workspace.id}/stop`);
      setStatuses((current) => ({ ...current, [workspace.id]: "stopped" }));
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The workspace could not be stopped.",
      );
    } finally {
      setLifecycleBusy(null);
    }
  }
  async function deleteWorkspace(workspace: PublicWorkspace) {
    if (
      lifecycleBusy ||
      !window.confirm(
        `Permanently delete ${workspace.name}, including all workspace files and sessions?`,
      )
    )
      return;
    setLifecycleBusy(workspace.id);
    setError(null);
    try {
      await request("POST", `/workspaces/${workspace.id}/delete`);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The workspace could not be deleted.",
      );
    } finally {
      setLifecycleBusy(null);
    }
  }

  return (
    <Page
      title="Workspaces"
      menuButton={menuButton}
      actions={
        <>
          <form className="create-workspace" onSubmit={createWorkspace}>
            <label>
              <span className="sr-only">Workspace name</span>
              <input
                id="workspace-name"
                name="name"
                value={name}
                required
                maxLength={80}
                placeholder="Workspace name"
                disabled={provisioningWorkspace !== null}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label>
              <span className="sr-only">Harness</span>
              <select
                aria-label="Harness"
                value={harness}
                disabled={provisioningWorkspace !== null}
                onChange={(event) =>
                  setHarness(event.currentTarget.value as HarnessId)
                }
              >
                {harnesses.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="primary"
              disabled={provisioningWorkspace !== null}
            >
              <Plus size={14} />
              {provisioningWorkspace ? "Creating…" : "New workspace"}
            </button>
          </form>
          <button
            type="button"
            className="secondary"
            disabled={provisioningWorkspace !== null}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      {!workspaces.length && !creating && !error && (
        <p className="empty-line">No workspaces exist yet.</p>
      )}
      <ul className="cards">
        {creating && !workspaces.some(({ id }) => id === creating.id) && (
          <WorkspaceCreationProgress
            key={creating.id}
            workspace={creating}
            onSettled={(workspace) => void finishProvisioning(workspace)}
            onError={provisioningError}
          />
        )}
        {workspaces.map((serverWorkspace) => {
          const workspace =
            creating?.id === serverWorkspace.id ? creating : serverWorkspace;
          const status =
            workspace.provisioning.state === "ready"
              ? statuses[workspace.id]
              : workspace.provisioning.state;
          if (workspace.provisioning.state !== "ready")
            return (
              <WorkspaceCreationProgress
                key={workspace.id}
                workspace={workspace}
                onSettled={(settled) => void finishProvisioning(settled)}
                onError={provisioningError}
              />
            );
          return (
            <li className="card" key={workspace.id}>
              <span className="card-title">{workspace.name}</span>
              <span className="workspace-owner">{workspace.ownerUsername}</span>
              <span className="workspace-harness">
                {harnesses.find(({ id }) => id === workspace.harness)?.name ??
                  workspace.harness}
              </span>
              <span
                className="runtime-status"
                data-runtime={status ?? "unknown"}
              >
                <span className="dot" />
                {status ?? "Unknown"}
              </span>
              <label className="workspace-auto-stop">
                <input
                  type="checkbox"
                  checked={autoStops[workspace.id] ?? workspace.autoStop}
                  disabled={
                    autoStopBusy === workspace.id ||
                    workspace.provisioning.state !== "ready"
                  }
                  onChange={(event) =>
                    void setAutoStop(workspace, event.currentTarget.checked)
                  }
                />
                Auto-stop when idle
              </label>
              <div className="card-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={
                    lifecycleBusy === workspace.id ||
                    status !== "running" ||
                    workspace.provisioning.state !== "ready"
                  }
                  onClick={() => void stopWorkspace(workspace)}
                >
                  <Power size={13} />
                  Stop
                </button>
                <button
                  type="button"
                  className="secondary danger-action"
                  disabled={lifecycleBusy === workspace.id}
                  onClick={() => void deleteWorkspace(workspace)}
                >
                  <Trash2 size={13} />
                  Delete
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={
                    lifecycleBusy === workspace.id ||
                    workspace.provisioning.state !== "ready"
                  }
                  onClick={() => onOpen(workspace)}
                >
                  Open
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={
                    lifecycleBusy === workspace.id ||
                    workspace.provisioning.state !== "ready"
                  }
                  onClick={() => setImageWorkspace(workspace)}
                >
                  <Container size={13} />
                  Image
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {imageWorkspace && (
        <WorkspaceImageEditor
          workspace={imageWorkspace}
          onClose={() => setImageWorkspace(null)}
          onChanged={async () => {
            await load();
            await onRefresh();
          }}
        />
      )}
    </Page>
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return btoa(binary);
}

function WorkspaceImageEditor({
  workspace,
  onClose,
  onChanged,
}: {
  workspace: PublicWorkspace;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [settings, setSettings] = useState<WorkspaceImageSettings | null>(null);
  const [dockerfile, setDockerfile] = useState("");
  const [contextFile, setContextFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(async () => {
    const next = parse(
      workspaceImageSettings,
      await request("GET", `/workspaces/${workspace.id}/image`),
    );
    setSettings(next);
    setDockerfile(next.dockerfile);
  }, [workspace.id]);
  useEffect(() => {
    void load().catch((failure) =>
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Image settings could not be loaded.",
      ),
    );
  }, [load]);
  useEffect(() => {
    if (!busy) return;
    const poll = window.setInterval(() => {
      void request("GET", `/workspaces/${workspace.id}/image/build-status`)
        .then((payload) => {
          const status = parse(workspaceImageBuildStatus, payload);
          setLog(status.log);
        })
        .catch(() => undefined);
    }, 500);
    return () => window.clearInterval(poll);
  }, [busy, workspace.id]);
  async function build(activate: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setLog("");
    try {
      const contextZip = contextFile
        ? bytesToBase64(new Uint8Array(await contextFile.arrayBuffer()))
        : undefined;
      const result = parse(
        workspaceImageBuildResult.extend({ buildId: z.string().uuid() }),
        await request("POST", `/workspaces/${workspace.id}/image/build`, {
          dockerfile,
          ...(contextZip === undefined
            ? {}
            : { contextZip, contextName: contextFile?.name ?? null }),
          activate,
        }),
      );
      setLog(result.log);
      setContextFile(null);
      await load();
      if (activate) await onChanged();
      setNotice(
        activate
          ? "Image built and workspace restarted."
          : "Image built and added to history.",
      );
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Workspace image build failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function activate(path: string, body: object, success: string) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await request("POST", path, body);
      await load();
      await onChanged();
      setNotice(success);
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Workspace image could not be activated.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <section
        className="workspace-image-editor"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-image-title"
      >
        <header>
          <div>
            <span>Workspace environment</span>
            <h2 id="workspace-image-title">{workspace.name} image</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close image editor"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        {!settings ? (
          <p className="empty-line">Loading image settings…</p>
        ) : (
          <>
            <p>
              This Dockerfile derives from the pinned Webharness base image. The
              persistent <code>/home/node</code> volume survives image changes.
            </p>
            <label className="workspace-image-dockerfile">
              <span>Dockerfile</span>
              <textarea
                value={dockerfile}
                disabled={busy}
                spellCheck={false}
                onChange={(event) => setDockerfile(event.currentTarget.value)}
              />
            </label>
            <label className="workspace-image-context">
              <span>Build context ZIP</span>
              <input
                type="file"
                accept=".zip,application/zip"
                disabled={busy}
                onChange={(event) =>
                  setContextFile(event.currentTarget.files?.[0] ?? null)
                }
              />
              <small>
                {contextFile?.name ??
                  settings.contextName ??
                  "No context archive"}
              </small>
            </label>
            <div className="workspace-image-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void build(false)}
              >
                Build only
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void build(true)}
              >
                Build and restart
              </button>
              <button
                type="button"
                className="secondary danger-action"
                disabled={busy || settings.activeBuildId === null}
                onClick={() =>
                  void activate(
                    `/workspaces/${workspace.id}/image/reset`,
                    {},
                    "Default image restored.",
                  )
                }
              >
                Reset to default
              </button>
            </div>
            {(busy || log) && (
              <pre className="workspace-image-log" aria-live="polite">
                {log || "Starting build…"}
              </pre>
            )}
            <div className="workspace-image-history">
              <h3>Build history</h3>
              {!settings.history.length && (
                <p className="empty-line">No custom images built yet.</p>
              )}
              {settings.history.map((entry) => (
                <div key={entry.id}>
                  <span>
                    <strong>{entry.imageId.slice(7, 19)}</strong>
                    <small>{new Date(entry.createdAt).toLocaleString()}</small>
                  </span>
                  {settings.activeBuildId === entry.id ? (
                    <span className="settings-badge ok">Active</span>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void activate(
                          `/workspaces/${workspace.id}/image/rollback`,
                          { buildId: entry.id },
                          "Selected image activated.",
                        )
                      }
                    >
                      Activate
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
        {notice && <div className="notice">{notice}</div>}
      </section>
    </div>
  );
}

function SettingsPage({
  account,
  models,
  providers,
  menuButton,
  initialTab = "interface",
  onRefresh,
}: {
  account: PublicAccount;
  models: ModelCatalog;
  providers: ProviderCatalog;
  menuButton: ReactNode;
  initialTab?: SettingsTab;
  onRefresh: () => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [preferences, setPreferences] = useState<InterfacePreferences>(
    readInterfacePreferences,
  );
  const [agentSettings, setAgentSettings] =
    useState<AccountSettingsResponse | null>(null);
  const [settingBusy, setSettingBusy] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [customDraft, setCustomDraft] = useState<CustomProviderInput | null>(
    null,
  );
  const [testResult, setTestResult] = useState<string | null>(null);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/settings", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok)
          throw new Error(payload?.error ?? "Agent defaults are unavailable.");
        setAgentSettings(accountSettingsResponse.parse(payload));
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : "Agent defaults are unavailable.",
          );
      });
    return () => abort.abort();
  }, []);

  async function updateAgentSetting(
    input: HarnessSettingInput & { harness: string | null },
  ) {
    if (settingBusy || !agentSettings) return;
    setSettingBusy(input.id);
    setError(null);
    try {
      await request("POST", "/account/settings", input);
      setAgentSettings((current) => {
        if (!current) return current;
        if (input.harness) {
          return {
            ...current,
            harnesses: current.harnesses.map((harness) => {
              if (harness.id !== input.harness) return harness;
              const updated = updateSettingsResponse(
                { groups: harness.groups },
                input,
              );
              return updated ? { ...harness, groups: updated.groups } : harness;
            }),
          };
        }
        const updated = updateSettingsResponse(
          { groups: current.global },
          input,
        );
        return updated ? { ...current, global: updated.groups } : current;
      });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The setting could not be saved.",
      );
    } finally {
      setSettingBusy(null);
    }
  }

  const globalGroups = (...ids: string[]): HarnessSettingsResponse["groups"] =>
    agentSettings?.global.filter(({ id }) => ids.includes(id)) ?? [];

  async function selectModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const model = String(new FormData(event.currentTarget).get("model") ?? "");
    setBusy(true);
    setError(null);
    try {
      await request("POST", "/account/model", { model });
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function disconnectProvider(id: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await request("POST", `/account/providers/${id}/disconnect`, {});
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function connectProvider(
    event: FormEvent<HTMLFormElement>,
    providerId: string,
  ) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get("apiKey") ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      await request("POST", "/account/providers", { providerId, apiKey });
      form.reset();
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  function newCustomProvider() {
    const used = new Set(providers.map(({ id }) => id));
    let id = "custom";
    for (let suffix = 2; used.has(id); suffix++) id = `custom-${suffix}`;
    setCustomDraft({
      id,
      name: "Custom provider",
      baseUrl: "http://127.0.0.1:11434/",
      apiFormat: "openai",
      auth: "none",
      apiKey: "",
      models: [],
    });
    setSelectedProvider(null);
    setTestResult(null);
  }

  function editCustomProvider(providerId: string) {
    const provider = providers.find(({ id }) => id === providerId);
    if (!provider?.custom) return;
    setCustomDraft({
      id: provider.id,
      name: provider.name,
      apiFormat: provider.apiFormat,
      baseUrl: provider.baseUrl,
      auth: provider.auth === "none" ? "none" : "api_key",
      apiKey: "",
      models: models
        .filter(({ providerId: candidate }) => candidate === provider.id)
        .map(
          ({
            id,
            providerId: _providerId,
            apiFormat: _apiFormat,
            custom: _custom,
            ...model
          }) => ({
            ...model,
            id: id.slice(provider.id.length + 1),
          }),
        ),
    });
    setSelectedProvider(null);
    setTestResult(null);
  }

  function updateCustomModel(index: number, model: CustomModelInput) {
    setCustomDraft((current) => {
      if (!current) return current;
      const models = [...current.models];
      models[index] = model;
      return { ...current, models };
    });
  }

  async function saveCustomProvider(event: FormEvent) {
    event.preventDefault();
    if (!customDraft || busy) return;
    setBusy(true);
    setError(null);
    try {
      await request("POST", "/account/custom-providers", customDraft);
      setCustomDraft(null);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The provider could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function testCustomProvider() {
    if (!customDraft || busy) return;
    setBusy(true);
    setTestResult(null);
    try {
      const result = (await request("POST", "/account/custom-providers/test", {
        baseUrl: customDraft.baseUrl,
        apiFormat: customDraft.apiFormat,
        auth: customDraft.auth,
        apiKey: customDraft.apiKey,
      })) as { ok?: boolean; status?: number | null };
      setTestResult(
        result.ok
          ? `Connection succeeded${result.status ? ` · HTTP ${result.status}` : ""}`
          : `Connection failed${result.status ? ` · HTTP ${result.status}` : ""}`,
      );
    } catch (failure) {
      setTestResult(
        failure instanceof Error ? failure.message : "Connection failed",
      );
    } finally {
      setBusy(false);
    }
  }

  async function deleteCustomProvider(providerId: string) {
    if (busy || !window.confirm("Delete this provider and all of its models?"))
      return;
    setBusy(true);
    setError(null);
    try {
      await request(
        "POST",
        `/account/custom-providers/${providerId}/delete`,
        {},
      );
      setCustomDraft(null);
      setSelectedProvider(null);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The provider could not be deleted.",
      );
    } finally {
      setBusy(false);
    }
  }

  const connectedProviders = providers.filter(({ connected }) => connected);
  const availableProviders = providers.filter(({ connected }) => !connected);
  const filteredAvailable = availableProviders.filter((provider) => {
    const query = providerFilter.trim().toLowerCase();
    return (
      !query ||
      provider.name.toLowerCase().includes(query) ||
      provider.id.toLowerCase().includes(query)
    );
  });
  const selected = providers.find(({ id }) => id === selectedProvider);
  const modelsFor = (providerId: string) =>
    models.filter(({ providerId: candidate }) => candidate === providerId);

  const tabItems = [
    [
      "interface",
      "Interface & Behavior",
      "Presentation, sound, and submit behavior",
      SlidersHorizontal,
    ],
    [
      "safety",
      "Tool Safety & Approvals",
      "Shared approval policy",
      ShieldCheck,
    ],
    ["models", "AI Model Defaults", "Default model and reasoning", Cpu],
    ["agent", "Agent & Intelligence", "Compaction, memory, and retry", Brain],
    [
      "providers",
      "API Keys & Providers",
      "Connected accounts, keys, and models",
      KeyRound,
    ],
    ["omp", "Oh My Pi", "OMP-specific execution settings", Bot],
    [
      "extensions",
      "Global Integrations",
      "Account-wide Skills, MCPs, and Tools",
      PlugZap,
    ],
  ] as const;
  const tabs = (
    <nav className="settings-nav" aria-label="Settings categories">
      {tabItems.map(([id, label, description, Icon]) => (
        <button
          type="button"
          key={id}
          className={
            tab === id ? "settings-nav-item active" : "settings-nav-item"
          }
          aria-current={tab === id ? "page" : undefined}
          onClick={() => {
            setTab(id);
            setSelectedProvider(null);
            window.history.replaceState(
              null,
              "",
              viewUrl({ kind: "settings", tab: id }),
            );
          }}
        >
          <Icon size={16} />
          <span>
            <strong>{label}</strong>
            <small>{description}</small>
          </span>
        </button>
      ))}
    </nav>
  );

  return (
    <main className="main settings-page">
      <header className="topbar">
        {menuButton}
        <div className="breadcrumb">
          <h1>Settings</h1>
        </div>
      </header>
      <div className="settings-body">
        {tabs}
        <div className="settings-content">
          {error && (
            <div className="notice error" role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}
          {tab === "interface" ? (
            <InterfaceSettings value={preferences} onChange={setPreferences} />
          ) : tab === "safety" ? (
            <NativeSettingsGroups
              title="Tool Safety & Approvals"
              description="Account-wide safety defaults synchronized to every workspace harness."
              groups={globalGroups("Tool Safety & Approvals")}
              harness={null}
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "agent" ? (
            <NativeSettingsGroups
              title="Agent & Intelligence"
              description="Account-wide context maintenance, learning, and recovery defaults."
              groups={globalGroups(
                "Context Compaction",
                "Memory & Auto-Learn",
                "Automatic Retry",
              )}
              harness={null}
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "omp" ? (
            <NativeSettingsGroups
              title="Oh My Pi"
              description="Settings provided only by the Oh My Pi harness adapter."
              groups={
                agentSettings?.harnesses.find(({ id }) => id === "omp")
                  ?.groups ?? []
              }
              harness="omp"
              busy={settingBusy}
              onChange={(input) => void updateAgentSetting(input)}
            />
          ) : tab === "extensions" ? (
            <GlobalExtensionsSettings />
          ) : tab === "models" ? (
            <div className="settings-stack">
              <section
                className="settings-panel"
                aria-labelledby="model-defaults-title"
              >
                <h2 id="model-defaults-title">AI Model Defaults</h2>
                <p className="settings-subtitle">
                  Choose the account default model. You can still switch model
                  and effort for each conversation in the chat composer.
                </p>
                <form
                  className="settings-card settings-model-card"
                  onSubmit={selectModel}
                >
                  <div className="settings-card-text">
                    <strong>Default model</strong>
                    <span>Used when a new harness session starts.</span>
                  </div>
                  <div className="settings-card-control model-form">
                    <label>
                      <span className="sr-only">Default model</span>
                      <select name="model" defaultValue={account.model ?? ""}>
                        <option value="" disabled>
                          Choose a model
                        </option>
                        {models.map((model) => (
                          <option key={model.id} value={model.id}>
                            {model.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button type="submit" className="primary" disabled={busy}>
                      Save
                    </button>
                  </div>
                </form>
              </section>
              <NativeSettingsGroups
                title="Reasoning Defaults"
                description="Default effort level for thinking-capable models across harnesses."
                groups={globalGroups("AI Model Defaults")}
                harness={null}
                busy={settingBusy}
                onChange={(input) => void updateAgentSetting(input)}
              />
            </div>
          ) : customDraft ? (
            <CustomProviderEditor
              draft={customDraft}
              busy={busy}
              testResult={testResult}
              onChange={setCustomDraft}
              onModelChange={updateCustomModel}
              onSave={saveCustomProvider}
              onTest={() => void testCustomProvider()}
              onCancel={() => setCustomDraft(null)}
              onDelete={() => void deleteCustomProvider(customDraft.id)}
            />
          ) : selected ? (
            <section
              className="settings-panel"
              aria-labelledby="provider-detail-title"
            >
              <button
                type="button"
                className="settings-back"
                onClick={() => setSelectedProvider(null)}
              >
                ← Back to providers
              </button>
              <div className="provider-detail-card">
                <div className="provider-heading">
                  <span className="provider-icon">
                    {providerInitials(selected.name)}
                  </span>
                  <div>
                    <h2 id="provider-detail-title">{selected.name}</h2>
                    <code>{selected.id}</code>
                  </div>
                  <span
                    className={
                      selected.connected
                        ? "settings-badge ok"
                        : "settings-badge"
                    }
                  >
                    {selected.connected ? "Connected" : "Not connected"}
                  </span>
                </div>
                {!!modelsFor(selected.id).length && (
                  <div className="provider-models">
                    {modelsFor(selected.id).map((model) => (
                      <span className="provider-model-name" key={model.id}>
                        {model.name}
                      </span>
                    ))}
                  </div>
                )}
                {selected.custom ? (
                  <div className="provider-detail-actions">
                    <p className="provider-help">
                      Custom endpoint with {modelsFor(selected.id).length}{" "}
                      configured models.
                    </p>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => editCustomProvider(selected.id)}
                    >
                      Edit provider
                    </button>
                  </div>
                ) : selected.connected ? (
                  <div className="provider-detail-actions">
                    <p className="provider-help">
                      The credential is encrypted server-side and is never
                      returned to the browser or workspace.
                    </p>
                    <button
                      type="button"
                      className="secondary danger-action"
                      disabled={busy}
                      onClick={() => void disconnectProvider(selected.id)}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : selected.auth === "oauth" ? (
                  <p className="empty-line">
                    OAuth connection is not configured by the operator yet.
                  </p>
                ) : (
                  <form
                    className="provider-key-form"
                    onSubmit={(event) =>
                      void connectProvider(event, selected.id)
                    }
                  >
                    <label>
                      API key
                      <input
                        name="apiKey"
                        type="password"
                        required
                        minLength={8}
                        maxLength={4096}
                        placeholder="Paste API key"
                        autoComplete="off"
                      />
                    </label>
                    <p className="provider-help">
                      Stored encrypted for this account. The key cannot be read
                      back after saving.
                    </p>
                    <button type="submit" className="primary" disabled={busy}>
                      Connect provider
                    </button>
                  </form>
                )}
              </div>
            </section>
          ) : (
            <section
              className="settings-panel"
              aria-labelledby="providers-title"
            >
              <div className="settings-title-row">
                <div>
                  <h2 id="providers-title">API Keys &amp; Providers</h2>
                  <p className="settings-subtitle">
                    Connect a listed provider or add an OpenAI-compatible or
                    Anthropic Messages endpoint. Claude Code workspaces use only
                    Anthropic Messages providers.
                  </p>
                </div>
                <button
                  type="button"
                  className="primary add-provider"
                  onClick={newCustomProvider}
                >
                  <Plus size={14} /> Add custom provider
                </button>
              </div>
              {!!connectedProviders.length && (
                <>
                  <div className="settings-group-label">
                    Connected providers ({connectedProviders.length})
                  </div>
                  <div className="provider-grid">
                    {connectedProviders.map((provider) => (
                      <ProviderCard
                        key={provider.id}
                        provider={provider}
                        models={modelsFor(provider.id)}
                        connected
                        onOpen={() =>
                          provider.custom
                            ? editCustomProvider(provider.id)
                            : setSelectedProvider(provider.id)
                        }
                      />
                    ))}
                  </div>
                </>
              )}
              <div className="provider-add-header">
                <div className="settings-group-label">
                  Add provider integration
                </div>
                <label className="provider-search">
                  <Search size={14} />
                  <span className="sr-only">Search providers</span>
                  <input
                    value={providerFilter}
                    onChange={(event) =>
                      setProviderFilter(event.currentTarget.value)
                    }
                    placeholder="Search providers to connect…"
                  />
                </label>
              </div>
              <div className="provider-grid">
                {filteredAvailable.map((provider) => (
                  <ProviderCard
                    key={provider.id}
                    provider={provider}
                    models={modelsFor(provider.id)}
                    connected={false}
                    onOpen={() =>
                      provider.custom
                        ? editCustomProvider(provider.id)
                        : setSelectedProvider(provider.id)
                    }
                  />
                ))}
              </div>
              {!filteredAvailable.length && (
                <p className="settings-empty">
                  No providers match your search.
                </p>
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

function providerInitials(name: string): string {
  return name
    .split(/[\s-]+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function ProviderCard({
  provider,
  models,
  connected,
  onOpen,
}: {
  provider: ProviderCatalog[number];
  models: ModelCatalog;
  connected: boolean;
  onOpen: () => void;
}) {
  return (
    <article className="provider-grid-card">
      <div className="provider-heading">
        <span className="provider-icon">{providerInitials(provider.name)}</span>
        <div>
          <strong>{provider.name}</strong>
          <code>{provider.id}</code>
        </div>
        <span className={connected ? "settings-badge ok" : "settings-badge"}>
          {connected
            ? "Connected"
            : provider.auth === "oauth"
              ? "OAuth"
              : "API key"}
        </span>
      </div>
      {!!models.length && (
        <div className="provider-models">
          {models.slice(0, 3).map((model) => (
            <span key={model.id}>{model.name}</span>
          ))}
          {models.length > 3 && <small>+{models.length - 3} more</small>}
        </div>
      )}
      <div className="provider-card-footer">
        <span>
          {models.length} {models.length === 1 ? "model" : "models"}
        </span>
        <button type="button" className="secondary" onClick={onOpen}>
          {connected
            ? "Manage"
            : provider.auth === "oauth"
              ? "Sign in"
              : "Set key"}
        </button>
      </div>
    </article>
  );
}

function parseOptionalTokenLimit(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function EffortLevelsEditor({
  model,
  onChange,
}: {
  model: CustomModelInput;
  onChange: (model: CustomModelInput) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const values = draft
      .split(/[\s,]+/)
      .map((value) => value.trim().toLowerCase())
      .filter((value) => /^[a-z][a-z0-9_-]{0,31}$/.test(value));
    if (!values.length) return;
    onChange({
      ...model,
      efforts: [...new Set([...model.efforts, ...values])].slice(0, 16),
    });
    setDraft("");
  };

  return (
    <fieldset className="effort-levels">
      <legend>Effort levels</legend>
      <ul className="effort-level-list" aria-label="Configured effort levels">
        {model.efforts.map((effort) => (
          <li className="effort-level" key={effort}>
            {effort}
            <button
              type="button"
              aria-label={`Remove ${effort} effort`}
              onClick={() =>
                onChange({
                  ...model,
                  efforts: model.efforts.filter((value) => value !== effort),
                })
              }
            >
              <X size={12} />
            </button>
          </li>
        ))}
        {!model.efforts.length && <li className="muted">None configured</li>}
      </ul>
      <div className="effort-level-add">
        <label>
          Add effort levels
          <input
            value={draft}
            pattern="[a-z][a-z0-9_-]*(?:[\\s,]+[a-z][a-z0-9_-]*)*"
            maxLength={527}
            placeholder="low, medium, high"
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              add();
            }}
          />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={!draft.trim()}
          onClick={add}
        >
          <Plus size={14} /> Add
        </button>
      </div>
    </fieldset>
  );
}

function CustomProviderEditor({
  draft,
  busy,
  testResult,
  onChange,
  onModelChange,
  onSave,
  onTest,
  onCancel,
  onDelete,
}: {
  draft: CustomProviderInput;
  busy: boolean;
  testResult: string | null;
  onChange: (draft: CustomProviderInput) => void;
  onModelChange: (index: number, model: CustomModelInput) => void;
  onSave: (event: FormEvent) => void;
  onTest: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const set = <K extends keyof CustomProviderInput>(
    key: K,
    value: CustomProviderInput[K],
  ) => onChange({ ...draft, [key]: value });

  return (
    <section className="settings-panel" aria-labelledby="custom-provider-title">
      <button type="button" className="settings-back" onClick={onCancel}>
        ← Back to providers
      </button>
      <div className="settings-title-row">
        <div>
          <h2 id="custom-provider-title">Custom provider</h2>
          <p className="settings-subtitle">
            OpenAI-compatible or Anthropic Messages endpoint, credentials,
            models, pricing, and reasoning effort levels.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() =>
            set("models", [
              ...draft.models,
              {
                id: "model",
                name: "Model",
                upstream: "model",
                reasoning: false,
                efforts: [],
                contextWindow: undefined,
                maxOutputTokens: undefined,
                imageInput: false,
                inputUsdPerMillion: 0,
                outputUsdPerMillion: 0,
              },
            ])
          }
        >
          <Plus size={14} /> Add model
        </button>
      </div>
      <form className="custom-provider-form" onSubmit={onSave}>
        <fieldset className="provider-detail-card">
          <legend>Provider</legend>
          <div className="custom-fields two-column">
            <label>
              Provider ID
              <input
                required
                pattern="[a-z][a-z0-9-]{0,99}"
                value={draft.id}
                onChange={(event) => set("id", event.currentTarget.value)}
              />
            </label>
            <label>
              Display name
              <input
                required
                maxLength={200}
                value={draft.name}
                onChange={(event) => set("name", event.currentTarget.value)}
              />
            </label>
          </div>
          <div className="custom-fields two-column">
            <label>
              Base URL
              <input
                required
                type="url"
                value={draft.baseUrl}
                placeholder="http://127.0.0.1:11434/"
                onChange={(event) => set("baseUrl", event.currentTarget.value)}
              />
            </label>
            <label>
              API format
              <select
                value={draft.apiFormat}
                onChange={(event) =>
                  set(
                    "apiFormat",
                    event.currentTarget.value as "openai" | "anthropic",
                  )
                }
              >
                <option value="openai">OpenAI-compatible</option>
                <option value="anthropic">Anthropic Messages</option>
              </select>
            </label>
          </div>
          <div className="custom-fields two-column">
            <label>
              Authentication
              <select
                value={draft.auth}
                onChange={(event) =>
                  set("auth", event.currentTarget.value as "api_key" | "none")
                }
              >
                <option value="none">No API key</option>
                <option value="api_key">Bearer API key</option>
              </select>
            </label>
            {draft.auth === "api_key" && (
              <label>
                API key
                <input
                  type="password"
                  maxLength={4096}
                  value={draft.apiKey ?? ""}
                  placeholder="Leave blank to keep existing key"
                  onChange={(event) => set("apiKey", event.currentTarget.value)}
                />
              </label>
            )}
          </div>
          <div className="provider-test-row">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={onTest}
            >
              Test connection
            </button>
            {testResult && <span>{testResult}</span>}
          </div>
        </fieldset>

        <div className="custom-model-list">
          {draft.models.map((model, index) => (
            <fieldset
              className="provider-detail-card custom-model-card"
              key={model.id}
            >
              <legend>Model {index + 1}</legend>
              <button
                type="button"
                className="icon remove-model"
                aria-label={`Remove ${model.name}`}
                onClick={() =>
                  set(
                    "models",
                    draft.models.filter(
                      (_entry, candidate) => candidate !== index,
                    ),
                  )
                }
              >
                <Trash2 size={15} />
              </button>
              <div className="custom-fields three-column">
                <label>
                  Model ID
                  <input
                    required
                    value={model.id}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        id: event.currentTarget.value,
                      })
                    }
                  />
                </label>
                <label>
                  Display name
                  <input
                    required
                    value={model.name}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        name: event.currentTarget.value,
                      })
                    }
                  />
                </label>
                <label>
                  Upstream model
                  <input
                    required
                    value={model.upstream}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        upstream: event.currentTarget.value,
                      })
                    }
                  />
                </label>
              </div>
              <label className="reasoning-check">
                <input
                  type="checkbox"
                  checked={model.reasoning}
                  onChange={(event) =>
                    onModelChange(index, {
                      ...model,
                      reasoning: event.currentTarget.checked,
                    })
                  }
                />
                Reasoning model
              </label>
              <label className="reasoning-check">
                <input
                  type="checkbox"
                  checked={model.imageInput}
                  onChange={(event) =>
                    onModelChange(index, {
                      ...model,
                      imageInput: event.currentTarget.checked,
                    })
                  }
                />
                Image input
              </label>
              {model.reasoning && (
                <EffortLevelsEditor
                  model={model}
                  onChange={(updated) => onModelChange(index, updated)}
                />
              )}
              <div className="model-token-limits">
                <strong>Token limits</strong>
                <div className="custom-fields two-column">
                  <label>
                    Context window (tokens)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      placeholder="128000"
                      value={model.contextWindow ?? ""}
                      onChange={(event) =>
                        onModelChange(index, {
                          ...model,
                          contextWindow: parseOptionalTokenLimit(
                            event.currentTarget.value,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Max output tokens
                    <input
                      type="number"
                      min="1"
                      step="1"
                      placeholder="16384"
                      value={model.maxOutputTokens ?? ""}
                      onChange={(event) =>
                        onModelChange(index, {
                          ...model,
                          maxOutputTokens: parseOptionalTokenLimit(
                            event.currentTarget.value,
                          ),
                        })
                      }
                    />
                  </label>
                </div>
              </div>
              <div className="custom-fields two-column">
                <label>
                  Input USD / million tokens
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={model.inputUsdPerMillion}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        inputUsdPerMillion: Number(event.currentTarget.value),
                      })
                    }
                  />
                </label>
                <label>
                  Output USD / million tokens
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={model.outputUsdPerMillion}
                    onChange={(event) =>
                      onModelChange(index, {
                        ...model,
                        outputUsdPerMillion: Number(event.currentTarget.value),
                      })
                    }
                  />
                </label>
              </div>
            </fieldset>
          ))}
          {!draft.models.length && (
            <p className="settings-empty">
              No models configured. Add at least one model before using this
              provider.
            </p>
          )}
        </div>

        <div className="custom-provider-actions">
          <div>
            {draft.id !== "custom" && (
              <button
                type="button"
                className="secondary danger-action"
                disabled={busy}
                onClick={onDelete}
              >
                Delete provider
              </button>
            )}
          </div>
          <div>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary save-provider"
              disabled={busy || !draft.models.length}
            >
              Save provider
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

function WorkspacePage({
  workspace,
  sessionId,
  drafts,
  harnesses,
  accountModel,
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
  accountModel: string | null;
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
      accountModel={accountModel}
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
function useManagedExtensions(workspaceId: string) {
  const [catalog, setCatalog] = useState<ManagedExtensions | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [upgrade, setUpgrade] = useState<z.infer<
    typeof managedExtensionUpgrade
  > | null>(null);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch(
        `/api/workspaces/${workspaceId}/extensions`,
        {
          signal,
        },
      );
      if (response.status === 404) return;
      const parsed = managedExtensions.safeParse(await response.json());
      if (!response.ok || !parsed.success)
        throw new Error("Managed extensions could not be loaded.");
      setCatalog(parsed.data);
      setSelected(
        new Set(
          parsed.data.items
            .filter(({ enabled }) => enabled)
            .map(({ id }) => id),
        ),
      );
    },
    [workspaceId],
  );
  useEffect(() => {
    const abort = new AbortController();
    setNotice(null);
    setCatalog(null);
    setUpgrade(null);
    void load(abort.signal).catch((failure) => {
      if (!abort.signal.aborted)
        setNotice(
          failure instanceof Error
            ? failure.message
            : "Managed extensions could not be loaded.",
        );
    });
    return () => abort.abort();
  }, [load]);
  useEffect(() => {
    if (!catalog?.updateAvailable) {
      setUpgrade(null);
      return;
    }
    const abort = new AbortController();
    void fetch(`/api/workspaces/${workspaceId}/extensions-upgrade-preview`, {
      signal: abort.signal,
    })
      .then(async (response) => {
        if (response.ok)
          setUpgrade(managedExtensionUpgrade.parse(await response.json()));
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Bundle upgrade status could not be loaded.",
          );
      });
    return () => abort.abort();
  }, [catalog?.updateAvailable, workspaceId]);
  async function requestAction(
    action:
      | "extensions-update"
      | "extensions-test"
      | "custom-skill-install"
      | "custom-skill-remove",
    body: unknown,
  ) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Managed extension action failed.");
      if (action === "extensions-test") {
        const tested = managedExtensionsTest.parse(payload);
        const failures = tested.results.filter(
          ({ status }) => status === "failed",
        );
        setNotice(
          failures.length
            ? failures
                .map(
                  ({ id, error }) => `${id}: ${error ?? "Connection failed"}`,
                )
                .join("\n")
            : `Connection test passed for ${tested.checked} enabled MCP presets.`,
        );
        return;
      }
      const updated = managedExtensions.parse(payload);
      setCatalog(updated);
      setSelected(
        new Set(
          updated.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice(
        action === "custom-skill-install"
          ? "Custom Skill installed for OMP, Codex, and Claude Code."
          : action === "custom-skill-remove"
            ? "Custom Skill removed."
            : "Workspace extensions updated. New sessions use this selection.",
      );
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Managed extension action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  function post(
    action: "extensions-update" | "extensions-test",
    enabled = selected,
  ) {
    return requestAction(
      action,
      action === "extensions-update" ? { enabled: [...enabled] } : {},
    );
  }
  async function postUpgrade(
    action: "extensions-upgrade" | "extensions-rollback",
  ) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Bundle operation failed.");
      setUpgrade(managedExtensionUpgrade.parse(payload));
      await load();
      setNotice(
        action === "extensions-upgrade"
          ? "Bundle upgraded after backup and MCP probe."
          : "Bundle rollback completed.",
      );
    } catch (failure) {
      setNotice(
        failure instanceof Error ? failure.message : "Bundle operation failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return {
    catalog,
    selected,
    setSelected,
    notice,
    busy,
    upgrade,
    post,
    postUpgrade,
    requestAction,
  };
}

/** Workspace bundle status with direct, workspace-scoped management. */
function ManagedExtensionsSummary({ workspaceId }: { workspaceId: string }) {
  const [managing, setManaging] = useState(false);
  const { catalog, notice, busy, upgrade, postUpgrade } =
    useManagedExtensions(workspaceId);
  if (!catalog) return null;
  const enabledCount = catalog.items.filter(({ enabled }) => enabled).length;
  const pendingUpgrade =
    upgrade && upgrade.currentVersion !== upgrade.availableVersion
      ? upgrade
      : null;
  if (!catalog.items.length && !pendingUpgrade) return null;
  return (
    <section
      className="managed-extension-summary"
      aria-label="Managed Skills and MCP"
    >
      <div className="managed-extension-summary-row">
        <span className="managed-extension-summary-title">
          <PlugZap size={14} />
          <strong>Managed Skills & MCP</strong>
        </span>
        <span>Pinned {catalog.pinnedVersion}</span>
        <span>
          {enabledCount} of {catalog.items.length} enabled
        </span>
        {pendingUpgrade && (
          <span className="managed-extension-summary-update">
            Available {pendingUpgrade.availableVersion}:{" "}
            {pendingUpgrade.changes.length} changes.
          </span>
        )}
        {pendingUpgrade && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (
                !window.confirm(
                  "Back up and upgrade this idle workspace bundle?",
                )
              )
                return;
              void postUpgrade("extensions-upgrade");
            }}
          >
            Back up & upgrade
          </button>
        )}
        {upgrade?.backupAvailable && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void postUpgrade("extensions-rollback")}
          >
            Roll back to {upgrade.rollbackVersion}
          </button>
        )}
        <button
          type="button"
          className="secondary managed-extension-summary-link"
          aria-expanded={managing}
          onClick={() => setManaging((current) => !current)}
        >
          {managing ? "Close extensions" : "Manage extensions"}
        </button>
      </div>
      {notice && <div className="notice">{notice}</div>}
      {managing && <ManagedExtensionsEditor workspaceId={workspaceId} />}
    </section>
  );
}

function GlobalSkillsEditor() {
  const [catalog, setCatalog] = useState<GlobalSkills | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/skills", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(
            payload?.error ?? "Global Skills could not be loaded.",
          );
        setCatalog(globalSkills.parse(payload));
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global Skills could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function mutate(path: string, body: unknown, success: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global Skill action failed.");
      setCatalog(globalSkills.parse(payload));
      setNotice(success);
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Skill action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function install(file: File) {
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 6 * 1024 * 1024
    ) {
      setNotice("Choose a ZIP no larger than 6 MiB.");
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    await mutate(
      "/api/account/skills",
      { archive: btoa(binary) },
      "Global Skill installed in every workspace.",
    );
  }
  return (
    <section className="managed-extensions" aria-label="Global Skills">
      <header>
        <div>
          <PlugZap size={15} />
          <strong>Global Skills</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global Skill"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop a Skill ZIP</strong>
          <span>
            Installed account-wide in every existing and future OMP, Codex, and
            Claude Code workspace.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global Skill ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose ZIP
        </button>
      </fieldset>
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.name}>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/skills/${encodeURIComponent(item.name)}/download`}
              download={`${item.name}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() =>
                void mutate(
                  "/api/account/skills/remove",
                  { name: item.name },
                  "Global Skill removed from every workspace.",
                )
              }
            >
              <Trash2 size={14} />
            </button>
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED ZIP" : "CUSTOM ZIP"} · OMP · Codex
                · Claude Code · {item.description}
              </small>
            </span>
          </div>
        ))}
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

/** Workspace-specific bundle controls rendered only inside that workspace. */
function ManagedExtensionsEditor({ workspaceId }: { workspaceId: string }) {
  const {
    catalog,
    selected,
    setSelected,
    notice,
    busy,
    upgrade,
    post,
    postUpgrade,
  } = useManagedExtensions(workspaceId);
  if (!catalog) return null;
  const bundled = catalog.items.filter(({ source }) => source !== "custom");
  if (!bundled.length && !upgrade) return null;
  return (
    <section
      className="managed-extensions"
      aria-label="Workspace bundle extensions"
    >
      <header>
        <div>
          <PlugZap size={15} />
          <strong>Workspace bundle</strong>
        </div>
        <span>Pinned {catalog.pinnedVersion}</span>
      </header>
      {upgrade && upgrade.currentVersion !== upgrade.availableVersion && (
        <div className="notice warning">
          Available {upgrade.availableVersion}: {upgrade.changes.length}{" "}
          changes.
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  "Back up and upgrade this idle workspace bundle?",
                )
              )
                void postUpgrade("extensions-upgrade");
            }}
          >
            Back up & upgrade
          </button>
        </div>
      )}
      <div className="managed-extension-list">
        {bundled.map((item) => (
          <label key={item.id}>
            <input
              type="checkbox"
              checked={selected.has(item.id)}
              onChange={(event) =>
                setSelected((current) => {
                  const next = new Set(current);
                  if (event.currentTarget.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.kind.toUpperCase()} · {item.harnesses.join(" · ")} ·{" "}
                {item.description || "No description"}
              </small>
            </span>
          </label>
        ))}
      </div>
      {!!bundled.length && (
        <div className="managed-extension-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void post("extensions-test")}
          >
            Test MCP connections
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void post("extensions-update")}
          >
            Apply selection
          </button>
        </div>
      )}
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

/** Account-global MCP package controls. */
function GlobalMcpsEditor() {
  const [catalog, setCatalog] = useState<GlobalMcps | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/mcps", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(payload?.error ?? "Global MCPs could not be loaded.");
        const parsed = globalMcps.parse(payload);
        setCatalog(parsed);
        setSelected(
          new Set(
            parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
          ),
        );
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global MCPs could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function install(file: File) {
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 6 * 1024 * 1024
    ) {
      setNotice("Choose an MCP ZIP no larger than 6 MiB.");
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archive: btoa(binary) }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          payload?.error ?? "Global MCP ZIP installation failed.",
        );
      const parsed = globalMcps.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global MCP ZIP installed in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global MCP removal failed.");
      const parsed = globalMcps.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global MCP removed from every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function apply() {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/account/mcps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: [...selected] }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          payload?.error ?? "Global MCP selection could not be applied.",
        );
      setCatalog(globalMcps.parse(payload));
      setNotice("Global MCPs updated in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global MCP action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="managed-extensions" aria-label="Global MCPs">
      <header>
        <div>
          <PlugZap size={15} />
          <strong>Global MCPs</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global MCP"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop an MCP ZIP</strong>
          <span>
            Uploaded server code is account-global and runs inside compatible
            workspaces. Install only trusted packages.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global MCP ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose MCP ZIP
        </button>
      </fieldset>
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.id}>
            <input
              type="checkbox"
              aria-label={`Enable ${item.name}`}
              checked={selected.has(item.id)}
              onChange={(event) =>
                setSelected((current) => {
                  const next = new Set(current);
                  if (event.currentTarget.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED MCP ZIP" : "CUSTOM MCP ZIP"} ·{" "}
                {item.harnesses.join(" · ")} · {item.description}
              </small>
            </span>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/mcps/${encodeURIComponent(item.id)}/download`}
              download={`${item.id}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() => void remove(item.id)}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="managed-extension-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void apply()}
        >
          Apply global MCPs
        </button>
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

function GlobalToolsEditor() {
  const [catalog, setCatalog] = useState<GlobalTools | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/account/tools", { signal: abort.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok)
          throw new Error(
            payload?.error ?? "Global Tools could not be loaded.",
          );
        const parsed = globalTools.parse(payload);
        setCatalog(parsed);
        setSelected(
          new Set(
            parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
          ),
        );
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          setNotice(
            failure instanceof Error
              ? failure.message
              : "Global Tools could not be loaded.",
          );
      });
    return () => abort.abort();
  }, []);
  async function install(file: File) {
    if (
      !file.name.toLowerCase().endsWith(".zip") ||
      file.size > 2 * 1024 * 1024 * 1024
    ) {
      setNotice("Choose a Tool ZIP no larger than 2 GiB.");
      return;
    }
    setBusy(true);
    setProgress(0);
    setNotice(null);
    try {
      const payload = await new Promise<unknown>((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open("PUT", "/api/account/tools/install");
        request.setRequestHeader("Content-Type", "application/zip");
        request.upload.onprogress = (event) => {
          if (event.lengthComputable)
            setProgress(Math.round((event.loaded / event.total) * 100));
        };
        request.onerror = () => reject(new Error("Global Tool upload failed."));
        request.onload = () => {
          const result = JSON.parse(request.responseText || "null");
          if (request.status < 200 || request.status >= 300)
            reject(
              new Error(result?.error ?? "Global Tool installation failed."),
            );
          else resolve(result);
        };
        request.send(file);
      });
      const parsed = globalTools.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice("Global Tool installed in every workspace.");
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Tool action failed.",
      );
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }
  async function action(path: string, body: object, success: string) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(payload?.error ?? "Global Tool action failed.");
      const parsed = globalTools.parse(payload);
      setCatalog(parsed);
      setSelected(
        new Set(
          parsed.items.filter(({ enabled }) => enabled).map(({ id }) => id),
        ),
      );
      setNotice(success);
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "Global Tool action failed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="managed-extensions" aria-label="Global Tools">
      <header>
        <div>
          <Cpu size={15} />
          <strong>Global Tools</strong>
        </div>
        <span>{catalog?.workspaceCount ?? 0} workspaces</span>
      </header>
      <fieldset
        aria-label="Install global Tool"
        className="custom-skill-drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files[0];
          if (file) void install(file);
        }}
      >
        <div>
          <strong>Drop a Tool ZIP</strong>
          <span>
            Tools are trusted executables available to every harness. A ZIP
            needs root tool.json metadata and declared command paths.
          </span>
        </div>
        <input
          ref={upload}
          type="file"
          accept=".zip,application/zip"
          disabled={busy}
          aria-label="Global Tool ZIP"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void install(file);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => upload.current?.click()}
        >
          Choose Tool ZIP
        </button>
      </fieldset>
      {progress !== null && <div className="notice">Uploading {progress}%</div>}
      <div className="managed-extension-list">
        {catalog?.items.map((item) => (
          <div className="managed-extension-item" key={item.id}>
            <input
              type="checkbox"
              aria-label={`Enable ${item.name}`}
              checked={selected.has(item.id)}
              onChange={(event) =>
                setSelected((current) => {
                  const next = new Set(current);
                  if (event.currentTarget.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span>
              <strong>{item.name}</strong>
              <small>
                {item.preloaded ? "PRELOADED TOOL" : "CUSTOM TOOL ZIP"} · v
                {item.version} · {item.commands.join(" · ")} ·{" "}
                {item.description}
              </small>
            </span>
            <a
              className="icon-button"
              aria-label={`Download ${item.name}`}
              href={`/api/account/tools/${encodeURIComponent(item.id)}/download`}
              download={`${item.id}.zip`}
            >
              <Download size={14} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${item.name}`}
              disabled={busy}
              onClick={() =>
                void action(
                  "/api/account/tools/remove",
                  { id: item.id },
                  "Global Tool removed from every workspace.",
                )
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="managed-extension-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() =>
            void action(
              "/api/account/tools",
              { enabled: [...selected] },
              "Global Tools updated in every workspace.",
            )
          }
        >
          Apply global Tools
        </button>
      </div>
      {notice && <div className="notice">{notice}</div>}
    </section>
  );
}

function GlobalExtensionsSettings() {
  return (
    <div className="settings-stack">
      <section
        className="settings-panel"
        aria-labelledby="global-extensions-title"
      >
        <h2 id="global-extensions-title">Global Skills, MCPs & Tools</h2>
        <p className="settings-subtitle">
          Account-global integrations apply to every existing and future
          workspace. Manage each workspace bundle from that workspace.
        </p>
      </section>
      <GlobalSkillsEditor />
      <GlobalMcpsEditor />
      <GlobalToolsEditor />
    </div>
  );
}

function AdminAccountsPage({ menuButton }: { menuButton: ReactNode }) {
  const [accounts, setAccounts] = useState<z.infer<
    typeof adminAccounts
  > | null>(null);
  const [invite, setInvite] = useState<{
    username: string;
    code: string;
    expiresAt: string;
  } | null>(null);
  const [username, setUsername] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setAccounts(
        parse(adminAccounts, await request("GET", "/admin/accounts")),
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function createInvite(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = parse(
        inviteResult,
        await request("POST", "/admin/invites", { username }),
      );
      setInvite({ username, ...result });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function disable(id: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await request("POST", `/admin/accounts/${id}/disable`, {});
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function configureBudget(
    event: FormEvent<HTMLFormElement>,
    accountId: string,
  ) {
    event.preventDefault();
    if (busy) return;
    const rawBudget = String(
      new FormData(event.currentTarget).get("budgetUsd") ?? "",
    ).trim();
    setBusy(true);
    setModelBusy(accountId);
    setError(null);
    try {
      await request("POST", `/admin/accounts/${accountId}/budget`, {
        budgetUsd: rawBudget ? Number(rawBudget) : null,
      });
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
      setModelBusy(null);
    }
  }

  return (
    <Page
      title="Accounts"
      menuButton={menuButton}
      actions={
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void load()}
        >
          <RefreshCw size={14} />
          Refresh
        </button>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      <section className="section" aria-label="New invitation">
        <h2>Invite an owner</h2>
        <form
          className="invite-form"
          onSubmit={(event) => void createInvite(event)}
        >
          <label htmlFor="invite-username">Username</label>
          <div className="invite-row">
            <input
              id="invite-username"
              type="text"
              required
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]*"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
            <button type="submit" className="primary" disabled={busy}>
              Create invitation
            </button>
          </div>
        </form>
        {invite && (
          <p className="invite-result">
            Invitation for {invite.username}: code{" "}
            <code className="invite-code">{invite.code}</code> · expires{" "}
            <time dateTime={invite.expiresAt}>
              {new Date(invite.expiresAt).toLocaleString()}
            </time>
            . Share this code with the invitee.
          </p>
        )}
      </section>
      <section className="section" aria-label="Accounts">
        <h2>Accounts</h2>
        {accounts === null && !error && (
          <p className="empty-line">Loading accounts…</p>
        )}
        {accounts && (
          <table className="data-table">
            <thead>
              <tr>
                <th>Username</th>
                <th>Role</th>
                <th>Model</th>
                <th>Spend / budget</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.username}</td>
                  <td>{entry.role}</td>
                  <td>
                    {entry.role === "owner"
                      ? (entry.model ?? "Not configured")
                      : "—"}
                  </td>
                  <td>
                    {entry.role === "owner"
                      ? `$${entry.spendUsd.toFixed(4)} / ${entry.budgetUsd === null ? "unlimited" : `$${entry.budgetUsd.toFixed(2)}`}`
                      : "—"}
                  </td>
                  <td>
                    {entry.disabled
                      ? "Disabled"
                      : entry.role === "owner" && !entry.credentialsActive
                        ? "Revoked"
                        : "Active"}
                  </td>
                  <td>
                    {entry.role === "owner" && !entry.disabled && (
                      <div className="account-actions">
                        <form
                          className="model-form"
                          onSubmit={(event) =>
                            void configureBudget(event, entry.id)
                          }
                        >
                          <label>
                            <span className="sr-only">
                              Lifetime budget for {entry.username}
                            </span>
                            <input
                              name="budgetUsd"
                              type="number"
                              min="0"
                              step="0.01"
                              defaultValue={entry.budgetUsd ?? ""}
                              placeholder="Unlimited"
                            />
                          </label>
                          <button
                            type="submit"
                            className="secondary"
                            disabled={busy}
                          >
                            {modelBusy === entry.id ? "Saving…" : "Save budget"}
                          </button>
                        </form>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => void disable(entry.id)}
                        >
                          Disable
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Page>
  );
}

function AdminAuditPage({ menuButton }: { menuButton: ReactNode }) {
  const [entries, setEntries] = useState<
    {
      id: number;
      at: string;
      actorUsername: string;
      action: string;
      target: string;
      outcome: string;
    }[]
  >([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    request("GET", "/admin/audit")
      .then((payload) => {
        if (active) setEntries(parse(auditEntries, payload));
      })
      .catch((failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "The request could not be sent.",
          );
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <Page title="Audit" menuButton={menuButton}>
      {error && (
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      {!error && !entries.length && (
        <p className="empty-line">No audit entries yet.</p>
      )}
      {!!entries.length && (
        <table className="data-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Target</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <time dateTime={entry.at}>
                    {new Date(entry.at).toLocaleString()}
                  </time>
                </td>
                <td>{entry.actorUsername}</td>
                <td>{entry.action}</td>
                <td>{entry.target}</td>
                <td data-outcome={entry.outcome}>{entry.outcome}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}
