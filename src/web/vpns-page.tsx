import { CircleAlert, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import {
  type CreateVpnInput,
  joinVpnAuth,
  type PublicVpn,
  type PublicWorkspace,
  vpnsResponse,
} from "../shared/portal.ts";
import { Page } from "./page.tsx";
import {
  api,
  parsePortalResponse as parse,
  rawRequest,
  unwrap,
} from "./portal-client.ts";

const emptyDraft: CreateVpnInput = { name: "", config: "", auth: "" };

export function VpnsPage({
  workspaces,
  menuButton,
  onRefresh,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
  onRefresh: () => Promise<void>;
}) {
  const [vpns, setVpns] = useState<PublicVpn[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{
    id: string | null;
    draft: CreateVpnInput;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [attachDrafts, setAttachDrafts] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setError(null);
    try {
      setVpns(parse(vpnsResponse, await rawRequest("GET", "/vpns")).vpns);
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

  async function post(
    busyKey: string,
    run: () => Promise<unknown>,
  ): Promise<boolean> {
    setBusy(busyKey);
    setError(null);
    try {
      await run();
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
      return false;
    } finally {
      setBusy(null);
      void load();
      void onRefresh();
    }
  }
  function editDraft(patch: Partial<CreateVpnInput>): void {
    setForm((current) =>
      current === null
        ? current
        : { ...current, draft: { ...current.draft, ...patch } },
    );
  }
  async function submitForm(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (form === null || busy !== null) return;
    const saved = await post(form.id ?? "new", () =>
      form.id === null
        ? unwrap(api.POST("/api/vpns", { body: form.draft }))
        : unwrap(
            api.POST("/api/vpns/{id}/update", {
              params: { path: { id: form.id } },
              body: form.draft,
            }),
          ),
    );
    if (saved) setForm(null);
  }
  async function removeVpn(vpn: PublicVpn): Promise<void> {
    if (busy !== null) return;
    if (
      !window.confirm(
        `Delete the VPN profile ${vpn.name}? Workspaces using it must be detached first.`,
      )
    )
      return;
    await post(vpn.id, () =>
      unwrap(
        api.POST("/api/vpns/{id}/remove", {
          params: { path: { id: vpn.id } },
        }),
      ),
    );
  }
  async function setMember(
    vpn: PublicVpn,
    workspaceId: string,
    enabled: boolean,
  ): Promise<void> {
    if (busy !== null) return;
    await post(workspaceId, () =>
      unwrap(
        api.POST("/api/workspaces/{id}/vpn", {
          params: { path: { id: workspaceId } },
          body: { vpnId: vpn.id, enabled },
        }),
      ),
    );
  }
  async function detachMember(
    vpn: PublicVpn,
    workspaceId: string,
  ): Promise<void> {
    if (busy !== null) return;
    await post(workspaceId, () =>
      unwrap(
        api.POST("/api/vpns/{id}/workspaces/remove", {
          params: { path: { id: vpn.id } },
          body: { workspaceId },
        }),
      ),
    );
  }
  async function attachVpn(vpn: PublicVpn, event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy !== null) return;
    const workspaceId = attachDrafts[vpn.id] ?? "";
    if (workspaceId === "") return;
    const attached = await post(vpn.id, () =>
      unwrap(
        api.POST("/api/vpns/{id}/workspaces", {
          params: { path: { id: vpn.id } },
          body: { workspaceId },
        }),
      ),
    );
    if (attached) setAttachDrafts((current) => ({ ...current, [vpn.id]: "" }));
  }

  return (
    <Page
      title="VPN"
      menuButton={menuButton}
      actions={
        <>
          <button
            type="button"
            className="primary"
            disabled={form !== null || busy !== null}
            onClick={() => setForm({ id: null, draft: emptyDraft })}
          >
            <Plus size={14} />
            Add VPN
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy !== null}
            onClick={() => void load()}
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
      {form && (
        <form className="vpn-form" onSubmit={(event) => void submitForm(event)}>
          <div className="vpn-form-header">
            <h2>
              {form.id === null
                ? "New VPN profile"
                : `Edit “${form.draft.name}”`}
            </h2>
            <button
              type="button"
              className="secondary"
              onClick={() => setForm(null)}
            >
              <X size={13} />
              Cancel
            </button>
          </div>
          <label>
            <span>Name</span>
            <input
              type="text"
              value={form.draft.name}
              required
              maxLength={80}
              placeholder="e.g. proton-ch"
              onChange={(event) =>
                editDraft({ name: event.currentTarget.value })
              }
            />
          </label>
          <label>
            <span>Client config (.ovpn)</span>
            <input
              type="file"
              accept=".ovpn,.conf,application/x-openvpn-profile,text/plain"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file === undefined) return;
                void file.text().then((text) => {
                  if (text.trim() !== "") editDraft({ config: text });
                });
              }}
            />
          </label>
          <label>
            <span>Configuration</span>
            <textarea
              rows={8}
              placeholder="OpenVPN client config (.ovpn)"
              value={form.draft.config}
              required
              onChange={(event) =>
                editDraft({ config: event.currentTarget.value })
              }
            />
          </label>
          <div className="vpn-grid">
            <label>
              <span>Username</span>
              <input
                type="text"
                value={form.draft.auth.split("\n", 1)[0] ?? ""}
                onChange={(event) =>
                  editDraft({
                    auth: joinVpnAuth(
                      event.currentTarget.value,
                      form.draft.auth.split("\n").slice(1).join("\n"),
                    ),
                  })
                }
              />
            </label>
            <label>
              <span>Password</span>
              <input
                type="password"
                value={form.draft.auth.split("\n").slice(1).join("\n")}
                onChange={(event) =>
                  editDraft({
                    auth: joinVpnAuth(
                      form.draft.auth.split("\n", 1)[0] ?? "",
                      event.currentTarget.value,
                    ),
                  })
                }
              />
            </label>
          </div>
          <div className="vpn-form-actions">
            <button type="submit" className="primary" disabled={busy !== null}>
              Save
            </button>
          </div>
        </form>
      )}
      {!vpns.length && !form && !error && (
        <p className="empty-line">No VPN profiles yet.</p>
      )}
      <ul className="cards">
        {vpns.map((vpn) => (
          <li className="card vpn-card" key={vpn.id}>
            <div className="vpn-card-head">
              <span className="card-title">{vpn.name}</span>
              {vpn.gateway !== "" && (
                <span className="workspace-harness">{vpn.gateway}</span>
              )}
              {vpn.username !== "" && (
                <span className="vpn-meta">{vpn.username}</span>
              )}
              <span className="vpn-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy !== null}
                  onClick={() =>
                    setForm({
                      id: vpn.id,
                      draft: {
                        name: vpn.name,
                        config: vpn.config,
                        auth: vpn.auth,
                      },
                    })
                  }
                >
                  <Pencil size={13} />
                  Edit
                </button>
                <button
                  type="button"
                  className="secondary danger-action"
                  disabled={busy !== null || vpn.workspaces.length > 0}
                  onClick={() => void removeVpn(vpn)}
                >
                  <Trash2 size={13} />
                  Delete
                </button>
              </span>
            </div>
            <div className="vpn-members">
              {vpn.workspaces.map((member) => (
                <span className="vpn-member" key={member.id}>
                  <input
                    type="checkbox"
                    aria-label={`Route ${member.name} through ${vpn.name}`}
                    checked={member.enabled}
                    disabled={busy !== null}
                    onChange={(event) =>
                      void setMember(
                        vpn,
                        member.id,
                        event.currentTarget.checked,
                      )
                    }
                  />
                  {member.name}
                  <button
                    type="button"
                    aria-label={`Detach ${member.name} from ${vpn.name}`}
                    disabled={busy !== null}
                    onClick={() => void detachMember(vpn, member.id)}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
              {vpn.workspaces.length === 0 && (
                <span className="vpn-meta">No workspaces attached.</span>
              )}
            </div>
            <form
              className="vpn-attach"
              onSubmit={(event) => void attachVpn(vpn, event)}
            >
              <select
                aria-label={`Attach a workspace to ${vpn.name}`}
                value={attachDrafts[vpn.id] ?? ""}
                disabled={busy !== null}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setAttachDrafts((current) => ({
                    ...current,
                    [vpn.id]: value,
                  }));
                }}
              >
                <option value="" disabled>
                  Select workspace…
                </option>
                {workspaces
                  .filter(
                    (workspace) =>
                      workspace.provisioning.state === "ready" &&
                      workspace.vpnId !== vpn.id,
                  )
                  .map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.name}
                    </option>
                  ))}
              </select>
              <button
                type="submit"
                className="secondary"
                disabled={!attachDrafts[vpn.id] || busy !== null}
              >
                <Plus size={13} />
                Attach
              </button>
            </form>
          </li>
        ))}
      </ul>
    </Page>
  );
}
