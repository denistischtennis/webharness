import { ArrowLeft, Check, CircleAlert, Folder, X } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import {
  type PublicWorkspace,
  type PublicWorkspaceSession,
  publicWorkspaceSession,
} from "../shared/portal.ts";
import {
  type FileTreeResponse,
  fileTreeResponse,
  workspaceMkdirResponse,
} from "../shared/session.ts";
import { parsePortalResponse as parse, rawRequest } from "./portal-client.ts";

export function NewSessionDialog({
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
