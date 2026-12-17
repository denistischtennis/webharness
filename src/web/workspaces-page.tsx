import {
  CircleAlert,
  Plus,
  Power,
  RefreshCw,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import type { z } from "zod";
import type { HarnessDescriptor, HarnessId } from "../shared/harness.ts";
import {
  type MigrationPlan,
  migrationPlan,
  type PublicWorkspace,
  publicWorkspace,
  runtimeWorkspace,
  type WorkspaceIsolation,
  workspaceProvisioning,
} from "../shared/portal.ts";
import { formatBytes } from "./chat-transcript.tsx";
import { Page } from "./page.tsx";
import { parsePortalResponse as parse, rawRequest } from "./portal-client.ts";
import { schedulePolling } from "./resource.ts";

type RuntimeStatus = z.infer<typeof runtimeWorkspace>["status"];

async function fetchWorkspaceStatus(id: string): Promise<RuntimeStatus> {
  return parse(runtimeWorkspace, await rawRequest("GET", `/workspaces/${id}`))
    .status;
}

function WorkspaceCreationProgress({
  workspace,
  onSettled,
  onError,
  onDelete,
  deleting = false,
}: {
  workspace: PublicWorkspace;
  onSettled: (workspace: PublicWorkspace) => void;
  onError: (failure: unknown) => void;
  onDelete?: () => void;
  deleting?: boolean;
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
    return schedulePolling(
      async () => {
        const provisioning = parse(
          workspaceProvisioning,
          await rawRequest("GET", `/workspaces/${workspace.id}/provisioning`),
        );
        const next = { ...workspaceRef.current, provisioning };
        setCurrent(next);
        if (provisioning.state === "provisioning") return "continue";
        settledRef.current(next);
        return "stop";
      },
      {
        initialDelayMs: 400,
        intervalMs: 400,
        errorIntervalMs: 1_000,
        onError: (failure) => errorRef.current(failure),
      },
    );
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
          {failed && onDelete && (
            <button
              type="button"
              className="secondary"
              disabled={deleting}
              onClick={onDelete}
            >
              Delete workspace
            </button>
          )}
        </div>
      </section>
    </li>
  );
}

export function WorkspacesPage({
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
  const [creatingRequest, setCreatingRequest] = useState(false);
  const [name, setName] = useState("");
  const [harness, setHarness] = useState<HarnessId>(harnesses[0]?.id ?? "omp");
  const [isolation, setIsolation] = useState<WorkspaceIsolation>("sandbox");
  const isolationWarningId = useId();
  const [lifecycleBusy, setLifecycleBusy] = useState<string | null>(null);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const settingsWorkspace =
    settingsId === null
      ? null
      : (workspaces.find(({ id }) => id === settingsId) ?? null);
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
    if (provisioningWorkspace || creatingRequest) return;
    setCreatingRequest(true);
    setError(null);
    try {
      const workspace = parse(
        publicWorkspace,
        await rawRequest("POST", "/workspaces", {
          name,
          harness,
          isolation,
        }),
      );
      setCreating(workspace);
      setName("");
      setIsolation("sandbox");
    } catch (failure) {
      setCreating(null);
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setCreatingRequest(false);
    }
  }
  async function finishProvisioning(workspace: PublicWorkspace) {
    await onRefresh();
    if (creating?.id !== workspace.id) return;
    if (workspace.provisioning.state === "ready") {
      setCreating(null);
      onOpen(workspace);
    } else if (workspace.provisioning.state === "failed") {
      setCreating(null);
    }
  }
  function provisioningError(failure: unknown) {
    setError(
      failure instanceof Error
        ? failure.message
        : "Workspace progress could not be refreshed.",
    );
  }
  async function stopWorkspace(workspace: PublicWorkspace) {
    if (lifecycleBusy) return;
    setLifecycleBusy(workspace.id);
    setError(null);
    try {
      await rawRequest("POST", `/workspaces/${workspace.id}/stop`);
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
      await rawRequest("POST", `/workspaces/${workspace.id}/delete`);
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
                disabled={provisioningWorkspace !== null || creatingRequest}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label>
              <span className="sr-only">Harness</span>
              <select
                aria-label="Harness"
                value={harness}
                disabled={provisioningWorkspace !== null || creatingRequest}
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
            <label>
              <span className="sr-only">Isolation</span>
              <select
                aria-label="Isolation"
                aria-describedby={
                  isolation === "container" ? isolationWarningId : undefined
                }
                value={isolation}
                disabled={provisioningWorkspace !== null || creatingRequest}
                onChange={(event) =>
                  setIsolation(event.currentTarget.value as WorkspaceIsolation)
                }
              >
                <option value="sandbox">Docker Sandbox (microVM)</option>
                <option value="container">
                  Docker container (weaker isolation)
                </option>
              </select>
            </label>
            <button
              type="submit"
              className="primary"
              disabled={provisioningWorkspace !== null || creatingRequest}
            >
              <Plus size={14} />
              {provisioningWorkspace ? "Creating…" : "New workspace"}
            </button>
          </form>
          <button
            type="button"
            className="secondary"
            disabled={provisioningWorkspace !== null || creatingRequest}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={14} />
            Refresh
          </button>
        </>
      }
    >
      {isolation === "container" && (
        <div
          className="notice isolation-warning"
          id={isolationWarningId}
          role="note"
        >
          <CircleAlert size={16} />
          <span>
            Container workspaces share the host kernel and are weaker isolation
            than Docker Sandbox microVMs.
          </span>
        </div>
      )}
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
                onDelete={() => void deleteWorkspace(workspace)}
                deleting={lifecycleBusy === workspace.id}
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
                className="workspace-isolation"
                data-isolation={workspace.isolation}
                title={
                  workspace.isolation === "container"
                    ? "Docker container: shares the host kernel and is weaker isolation than a Docker Sandbox microVM."
                    : "Docker Sandbox microVM"
                }
              >
                {workspace.isolation === "container" ? "Container" : "Sandbox"}
              </span>
              <span
                className="runtime-status"
                data-runtime={status ?? "unknown"}
              >
                <span className="dot" />
                {status ?? "Unknown"}
              </span>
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
                  onClick={() => setSettingsId(workspace.id)}
                >
                  <Settings size={13} />
                  Settings
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {settingsWorkspace && (
        <WorkspaceSettingsDialog
          workspace={settingsWorkspace}
          onClose={() => setSettingsId(null)}
          onSaved={async () => {
            await load();
            await onRefresh();
          }}
        />
      )}
    </Page>
  );
}

function WorkspaceSettingsDialog({
  workspace,
  onClose,
  onSaved,
}: {
  workspace: PublicWorkspace;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [autoStop, setAutoStop] = useState(workspace.autoStop);
  const [autoStopBusy, setAutoStopBusy] = useState(false);
  const [ports, setPorts] = useState(workspace.ports.join(", "));
  const [portsBusy, setPortsBusy] = useState(false);
  const [vpnEnabled, setVpnEnabled] = useState(workspace.vpnEnabled);
  const [vpnBusy, setVpnBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [migrateBusy, setMigrateBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void rawRequest("GET", `/workspaces/${workspace.id}/migrate/plan`)
      .then((payload) => {
        if (!cancelled) setPlan(parse(migrationPlan, payload));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspace.id]);

  async function migrate(targetIsolation: string | null): Promise<void> {
    if (migrateBusy) return;
    const target =
      targetIsolation ??
      (plan?.targetIsolation === "container" ? "sandbox" : "container");
    const action =
      targetIsolation === null
        ? `Upgrade the ${plan?.environmentLabel ?? "environment"} in place`
        : `Migrate this workspace to ${target === "container" ? "Docker container" : "Docker Sandbox"}`;
    const details = [
      ...(plan
        ? [
            `Home directory: ${plan.homeBytes >= 0 ? formatBytes(plan.homeBytes) : "unknown size"}`,
            ...plan.steps,
          ]
        : []),
    ].join("\n");
    if (
      !window.confirm(
        `${action}? The workspace will stop during the operation.\n\n${details}`,
      )
    )
      return;
    setMigrateBusy(true);
    setNotice(null);
    try {
      await rawRequest("POST", `/workspaces/${workspace.id}/migrate`, {
        targetIsolation,
      });
      await onSaved();
      onClose();
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "The workspace migration failed.",
      );
    } finally {
      setMigrateBusy(false);
    }
  }

  async function saveAutoStop(enabled: boolean): Promise<void> {
    if (autoStopBusy) return;
    setAutoStop(enabled);
    setAutoStopBusy(true);
    setNotice(null);
    try {
      await rawRequest("POST", `/workspaces/${workspace.id}/auto-stop`, {
        enabled,
      });
    } catch (failure) {
      setAutoStop(workspace.autoStop);
      setNotice(
        failure instanceof Error
          ? failure.message
          : "The workspace setting could not be saved.",
      );
    } finally {
      setAutoStopBusy(false);
      void onSaved();
    }
  }
  async function savePorts(): Promise<void> {
    if (portsBusy) return;
    const next =
      ports === ""
        ? []
        : ports
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean);
    if (next.join(", ") === workspace.ports.join(", ")) return;
    setPortsBusy(true);
    setNotice(null);
    try {
      await rawRequest("POST", `/workspaces/${workspace.id}/ports`, {
        ports: next,
      });
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : "The workspace ports could not be saved.",
      );
    } finally {
      setPortsBusy(false);
      void onSaved();
    }
  }
  async function saveVpn(enabled: boolean): Promise<void> {
    if (vpnBusy) return;
    setVpnEnabled(enabled);
    setVpnBusy(true);
    setNotice(null);
    try {
      await rawRequest("POST", `/workspaces/${workspace.id}/vpn`, {
        vpnId: workspace.vpnId,
        enabled,
      });
    } catch (failure) {
      setVpnEnabled(workspace.vpnEnabled);
      setNotice(
        failure instanceof Error
          ? failure.message
          : "The workspace VPN setting could not be saved.",
      );
    } finally {
      setVpnBusy(false);
      void onSaved();
    }
  }
  return (
    <div className="modal-backdrop" role="presentation">
      <section
        className="workspace-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-settings-title"
      >
        <header>
          <div>
            <span>Workspace settings</span>
            <h2 id="workspace-settings-title">{workspace.name}</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close settings"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        <section
          className="settings-group"
          aria-labelledby="settings-lifecycle-title"
        >
          <h3 id="settings-lifecycle-title">Lifecycle</h3>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={autoStop}
              disabled={autoStopBusy}
              onChange={(event) =>
                void saveAutoStop(event.currentTarget.checked)
              }
            />
            Auto-stop when idle
          </label>
        </section>
        <section
          className="settings-group"
          aria-labelledby="settings-ports-title"
        >
          <h3 id="settings-ports-title">Ports</h3>
          <input
            type="text"
            aria-labelledby="settings-ports-title"
            placeholder="e.g. 8090:80"
            value={ports}
            disabled={portsBusy}
            onChange={(event) => setPorts(event.currentTarget.value)}
            onBlur={() => void savePorts()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
          <small>
            Comma-separated host:container port mappings. Takes effect on the
            next workspace start.
          </small>
        </section>
        <section
          className="settings-group"
          aria-labelledby="settings-vpn-title"
        >
          <h3 id="settings-vpn-title">VPN</h3>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={vpnEnabled}
              disabled={vpnBusy}
              onChange={(event) => void saveVpn(event.currentTarget.checked)}
            />
            {workspace.vpnName === ""
              ? "VPN kill switch"
              : `VPN kill switch (via ${workspace.vpnName})`}
          </label>
          <small>
            {workspace.vpnName === ""
              ? vpnEnabled
                ? "Kill switch is on. Only the model gateway is reachable until a VPN profile is attached; takes effect on the next workspace start."
                : "Kill switch is off. Direct egress is allowed on the next workspace start."
              : vpnEnabled
                ? "Kill switch and VPN routing are on. Only the VPN endpoints and model gateway are allowed; takes effect on the next workspace start."
                : "Kill switch and VPN routing are off. This workspace uses direct egress on the next start; the saved profile stays attached."}
          </small>
        </section>
        <section
          className="settings-group"
          aria-labelledby="settings-environment-title"
        >
          <h3 id="settings-environment-title">Environment</h3>
          <small>
            {workspace.isolation === "container"
              ? "Docker container"
              : "Docker Sandbox"}
            {plan ? ` (${plan.environmentLabel} ${plan.environmentName})` : ""}.
            Upgrading rebuilds the environment from the operator’s current{" "}
            {plan?.environmentLabel ?? "image/template"} while keeping this
            workspace’s files and native history. Migrating moves the workspace
            to the other isolation type.
          </small>
          <div className="settings-detail-actions">
            <button
              type="button"
              className="secondary"
              disabled={migrateBusy || !plan}
              onClick={() => void migrate(null)}
            >
              {migrateBusy
                ? "Working…"
                : `Upgrade ${plan?.environmentLabel ?? "environment"}`}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={migrateBusy || !plan}
              onClick={() => void migrate(plan?.targetIsolation ?? null)}
            >
              {(plan?.targetIsolation ??
                (workspace.isolation === "container"
                  ? "sandbox"
                  : "container")) === "container"
                ? "Migrate to Docker container"
                : "Migrate to Docker Sandbox"}
            </button>
          </div>
        </section>
        {notice && <div className="notice">{notice}</div>}
      </section>
    </div>
  );
}
