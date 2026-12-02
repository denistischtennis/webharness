import {
  CircleAlert,
  Container,
  Plus,
  Power,
  RefreshCw,
  Trash2,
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
  type PublicWorkspace,
  publicWorkspace,
  runtimeWorkspace,
  workspaceProvisioning,
} from "../shared/portal.ts";
import {
  type WorkspaceImageSettings,
  workspaceImageBuildResult,
  workspaceImageBuildStatus,
  workspaceImageSettings,
} from "../shared/workspace-image.ts";
import { Page } from "./page.tsx";
import {
  parsePortalResponse as parse,
  portalRequest as request,
} from "./portal-client.ts";

type RuntimeStatus = z.infer<typeof runtimeWorkspace>["status"];

async function fetchWorkspaceStatus(id: string): Promise<RuntimeStatus> {
  return parse(runtimeWorkspace, await request("GET", `/workspaces/${id}`))
    .status;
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
  const [name, setName] = useState("");
  const [harness, setHarness] = useState<HarnessId>(harnesses[0]?.id ?? "omp");
  const [autoStopBusy, setAutoStopBusy] = useState<string | null>(null);
  const [autoStops, setAutoStops] = useState<Record<string, boolean>>({});
  const [portsBusy, setPortsBusy] = useState<string | null>(null);
  const [portsDrafts, setPortsDrafts] = useState<Record<string, string>>({});
  const [vpnBusy, setVpnBusy] = useState<string | null>(null);
  const [vpnDrafts, setVpnDrafts] = useState<
    Record<string, { enabled: boolean; config: string; auth: string }>
  >({});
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
  function joinVpnAuth(user: string, password: string): string {
    if (user === "" && password === "") return "";
    return `${user}\n${password}`;
  }
  function vpnDraft(workspace: PublicWorkspace): {
    enabled: boolean;
    config: string;
    auth: string;
  } {
    return (
      vpnDrafts[workspace.id] ?? {
        enabled: workspace.vpnEnabled,
        config: workspace.vpnConfig,
        auth: workspace.vpnAuth,
      }
    );
  }
  async function setVpn(
    workspace: PublicWorkspace,
    value: { enabled: boolean; config: string; auth: string },
  ): Promise<void> {
    setVpnDrafts((current) => ({ ...current, [workspace.id]: value }));
    setVpnBusy(workspace.id);
    setError(null);
    try {
      await request("POST", `/workspaces/${workspace.id}/vpn`, value);
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The workspace VPN setting could not be saved.",
      );
    } finally {
      setVpnBusy(null);
    }
  }
  async function setPorts(
    workspace: PublicWorkspace,
    raw: string,
  ): Promise<void> {
    const ports =
      raw === ""
        ? []
        : raw
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean);
    setPortsBusy(workspace.id);
    setError(null);
    try {
      await request("POST", `/workspaces/${workspace.id}/ports`, { ports });
      await onRefresh();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The workspace ports could not be saved.",
      );
    } finally {
      setPortsBusy(null);
    }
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
              <label className="workspace-ports">
                <span>Ports</span>
                <input
                  type="text"
                  placeholder="e.g. 8090:80"
                  value={
                    portsDrafts[workspace.id] ?? workspace.ports.join(", ")
                  }
                  disabled={
                    portsBusy === workspace.id ||
                    workspace.provisioning.state !== "ready"
                  }
                  onChange={(event) => {
                    // capture before setState: React nulls currentTarget once
                    // the handler returns and updaters run during render
                    const value = event.currentTarget.value;
                    setPortsDrafts((current) => ({
                      ...current,
                      [workspace.id]: value,
                    }));
                  }}
                  onBlur={(event) => {
                    const value = event.currentTarget.value.trim();
                    if (value === workspace.ports.join(", ")) return;
                    void setPorts(workspace, value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </label>
              <label className="workspace-vpn">
                <input
                  type="checkbox"
                  checked={vpnDraft(workspace).enabled}
                  disabled={
                    vpnBusy === workspace.id ||
                    workspace.provisioning.state !== "ready"
                  }
                  onChange={(event) =>
                    void setVpn(workspace, {
                      ...vpnDraft(workspace),
                      enabled: event.currentTarget.checked,
                    })
                  }
                />
                VPN
              </label>
              {vpnDraft(workspace).enabled && (
                <div className="workspace-vpn-fields">
                  <label className="vpn-config-upload">
                    <span>Upload .ovpn</span>
                    <input
                      type="file"
                      accept=".ovpn,.conf,application/x-openvpn-profile,text/plain"
                      disabled={vpnBusy === workspace.id}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file === undefined) return;
                        void file.text().then((text) => {
                          if (text.trim() === "") return;
                          void setVpn(workspace, {
                            ...vpnDraft(workspace),
                            config: text,
                          });
                        });
                      }}
                    />
                  </label>
                  <textarea
                    aria-label="OpenVPN config"
                    placeholder="OpenVPN client config (.ovpn)"
                    rows={4}
                    value={vpnDraft(workspace).config}
                    disabled={vpnBusy === workspace.id}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      setVpnDrafts((current) => ({
                        ...current,
                        [workspace.id]: {
                          ...vpnDraft(workspace),
                          config: value,
                        },
                      }));
                    }}
                    onBlur={(event) => {
                      const value = event.currentTarget.value;
                      if (value === workspace.vpnConfig) return;
                      void setVpn(workspace, {
                        ...vpnDraft(workspace),
                        config: value,
                      });
                    }}
                  />
                  <input
                    type="text"
                    aria-label="VPN username"
                    placeholder="username"
                    value={vpnDraft(workspace).auth.split("\n", 1)[0] ?? ""}
                    disabled={vpnBusy === workspace.id}
                    onChange={(event) => {
                      const user = event.currentTarget.value;
                      setVpnDrafts((current) => ({
                        ...current,
                        [workspace.id]: {
                          ...vpnDraft(workspace),
                          auth: joinVpnAuth(
                            user,
                            vpnDraft(workspace)
                              .auth.split("\n")
                              .slice(1)
                              .join("\n"),
                          ),
                        },
                      }));
                    }}
                    onBlur={(event) => {
                      const auth = joinVpnAuth(
                        event.currentTarget.value,
                        workspace.vpnAuth.split("\n").slice(1).join("\n"),
                      );
                      if (auth === workspace.vpnAuth) return;
                      void setVpn(workspace, { ...vpnDraft(workspace), auth });
                    }}
                  />
                  <input
                    type="password"
                    aria-label="VPN password"
                    placeholder="password"
                    value={vpnDraft(workspace)
                      .auth.split("\n")
                      .slice(1)
                      .join("\n")}
                    disabled={vpnBusy === workspace.id}
                    onChange={(event) => {
                      const password = event.currentTarget.value;
                      setVpnDrafts((current) => ({
                        ...current,
                        [workspace.id]: {
                          ...vpnDraft(workspace),
                          auth: joinVpnAuth(
                            vpnDraft(workspace).auth.split("\n", 1)[0] ?? "",
                            password,
                          ),
                        },
                      }));
                    }}
                    onBlur={(event) => {
                      const auth = joinVpnAuth(
                        workspace.vpnAuth.split("\n", 1)[0] ?? "",
                        event.currentTarget.value,
                      );
                      if (auth === workspace.vpnAuth) return;
                      void setVpn(workspace, { ...vpnDraft(workspace), auth });
                    }}
                  />
                </div>
              )}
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
