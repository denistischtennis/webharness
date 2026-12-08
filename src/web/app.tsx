import { Folder, Menu, MessageSquare, Plus, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { HarnessDescriptor } from "../shared/harness.ts";
import { type PortalState, portalState } from "../shared/portal.ts";
import type { WorkspaceFileLocation } from "../shared/session.ts";
import { Conversation } from "./chat.tsx";
import { WorkspaceFiles } from "./files.tsx";
import { Portal } from "./portal.tsx";
import { disablePwa, enablePwa } from "./pwa.ts";

async function readPortal(): Promise<PortalState> {
  const response = await fetch("/api/portal?schema=2");
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : `The portal request failed (HTTP ${response.status}).`,
    );
  const result = portalState.safeParse(payload);
  if (!result.success)
    throw new Error("The server returned an incompatible portal contract.");
  return result.data;
}

/** Renders either the M0 local workspace or the M1 account portal. */
export function App() {
  const [portal, setPortal] = useState<PortalState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setPortal(await readPortal());
      setFailure(null);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "";
      setFailure(
        message === "Failed to fetch"
          ? "The portal request failed. Check that the API is reachable."
          : message || "The portal configuration could not be loaded.",
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!portal) return;
    const enabled = portal.mode === "local" || portal.account !== null;
    void (enabled ? enablePwa() : disablePwa()).catch(() => undefined);
  }, [portal]);

  if (failure)
    return (
      <div className="boot" role="alert">
        <p>{failure}</p>
        <button
          type="button"
          className="secondary"
          onClick={() => void refresh()}
        >
          Retry
        </button>
      </div>
    );
  if (!portal) return <div className="boot">Connecting to the harness…</div>;

  if (portal.mode === "local")
    return <LocalWorkspace harness={portal.harness} />;
  return (
    <Portal
      account={portal.account}
      workspaces={portal.workspaces}
      harnesses={portal.harnesses}
      models={portal.models}
      providers={portal.providers}
      onRefresh={refresh}
    />
  );
}

function LocalWorkspace({ harness }: { harness: HarnessDescriptor }) {
  const [navigation, setNavigation] = useState(false);
  const [panel, setPanel] = useState<
    "explorer" | "changes" | "terminal" | null
  >(null);
  const [reveal, setReveal] = useState<WorkspaceFileLocation | null>(null);
  function showPanel(
    view: typeof panel,
    file: WorkspaceFileLocation | null = null,
  ) {
    setReveal(file);
    setPanel(view);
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
          onClick={() => document.getElementById("prompt")?.focus()}
        >
          <Plus size={15} />
          New Session
        </button>
        <nav aria-label="Workspaces">
          <h2>Workspaces</h2>
          <div className="workspace">
            <Folder size={17} /> <span>Local workspace</span>
          </div>
          <button
            type="button"
            className="thread"
            aria-current="page"
            onClick={() => {
              setNavigation(false);
              document.getElementById("prompt")?.focus();
            }}
          >
            <MessageSquare size={15} />
            <span>Conversation</span>
          </button>
        </nav>
        <div className="sidebar-footer">
          <span className="dot" />
          Local workspace
        </div>
      </aside>
      <div className="workspace-layout">
        <Conversation
          base="/api"
          workspace={null}
          harness={harness}
          imageInput={undefined}
          onOpenFiles={() => showPanel("explorer")}
          onOpenChanges={() => showPanel("changes")}
          onOpenTerminal={() => showPanel("terminal")}
          onRevealFile={(file) => showPanel("explorer", { ...file })}
          menuButton={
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
          }
        />
        <WorkspaceFiles
          base="/api"
          workspace="Local workspace"
          open={panel !== null}
          initialTab={panel ?? "explorer"}
          reveal={reveal}
          onClose={() => showPanel(null)}
        />
      </div>
    </div>
  );
}
