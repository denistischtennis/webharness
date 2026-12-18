import { CircleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { HarnessDescriptor } from "../shared/harness.ts";
import {
  type ModelCatalog,
  type PublicWorkspace,
  type WorkspaceUsage,
  workspaceUsage,
} from "../shared/portal.ts";
import type { SessionEntry, WorkspaceFileLocation } from "../shared/session.ts";
import { Conversation } from "./chat.tsx";
import type { ConversationDrafts } from "./chat-drafts.ts";
import { ManagedExtensionsSummary } from "./extensions-pages.tsx";
import { Page } from "./page.tsx";

/** Generic main column for pages without a live conversation. */

export function WorkspacePage({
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
