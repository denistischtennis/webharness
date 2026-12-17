import { ArchiveRestore, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import type { PublicWorkspace } from "../shared/portal.ts";
import { Page } from "./page.tsx";

export function ArchivePage({
  workspaces,
  menuButton,
  onAction,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
  onAction: (
    workspace: PublicWorkspace,
    session: PublicWorkspace["sessions"][number],
    action: "rename" | "archive" | "restore" | "stop" | "delete",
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
