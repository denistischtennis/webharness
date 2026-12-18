import { PlugZap } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  type ManagedExtensions,
  managedExtensions,
  managedExtensionsTest,
  managedExtensionUpgrade,
} from "../shared/session.ts";

export function useManagedExtensions(workspaceId: string) {
  const [catalog, setCatalog] = useState<ManagedExtensions | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [upgrade, setUpgrade] = useState<z.infer<
    typeof managedExtensionUpgrade
  > | null>(null);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const actionToken = useRef(0);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const requestWorkspace = workspaceId;
      const response = await fetch(
        `/api/workspaces/${workspaceId}/extensions`,
        {
          signal,
        },
      );
      if (response.status === 404) return;
      const parsed = managedExtensions.safeParse(await response.json());
      if (requestWorkspace !== workspaceRef.current) return;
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
    actionToken.current += 1;
    const abort = new AbortController();
    setNotice(null);
    setBusy(false);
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
    const requestWorkspace = workspaceId;
    const abort = new AbortController();
    void fetch(`/api/workspaces/${workspaceId}/extensions-upgrade-preview`, {
      signal: abort.signal,
    })
      .then(async (response) => {
        if (response.ok) {
          const parsed = managedExtensionUpgrade.parse(await response.json());
          if (
            !abort.signal.aborted &&
            requestWorkspace === workspaceRef.current
          )
            setUpgrade(parsed);
        }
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
    const requestWorkspace = workspaceId;
    const ticket = ++actionToken.current;
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (requestWorkspace !== workspaceRef.current) return;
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
          ? "Custom Skill installed for OMP workspaces."
          : action === "custom-skill-remove"
            ? "Custom Skill removed."
            : "Workspace extensions updated. New sessions use this selection.",
      );
    } catch (failure) {
      if (requestWorkspace === workspaceRef.current)
        setNotice(
          failure instanceof Error
            ? failure.message
            : "Managed extension action failed.",
        );
    } finally {
      if (ticket === actionToken.current) setBusy(false);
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
    const requestWorkspace = workspaceId;
    const ticket = ++actionToken.current;
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const payload = await response.json().catch(() => null);
      if (requestWorkspace !== workspaceRef.current) return;
      if (!response.ok)
        throw new Error(payload?.error ?? "Bundle operation failed.");
      setUpgrade(managedExtensionUpgrade.parse(payload));
      await load();
      if (requestWorkspace !== workspaceRef.current) return;
      setNotice(
        action === "extensions-upgrade"
          ? "Bundle upgraded after backup and MCP probe."
          : "Bundle rollback completed.",
      );
    } catch (failure) {
      if (requestWorkspace === workspaceRef.current)
        setNotice(
          failure instanceof Error
            ? failure.message
            : "Bundle operation failed.",
        );
    } finally {
      if (ticket === actionToken.current) setBusy(false);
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
export function ManagedExtensionsSummary({
  workspaceId,
}: {
  workspaceId: string;
}) {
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

export function ManagedExtensionsEditor({
  workspaceId,
}: {
  workspaceId: string;
}) {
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
