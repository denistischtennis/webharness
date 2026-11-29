import type { SessionSnapshot } from "../shared/session.ts";

export type ConversationNotification = {
  title: string;
  body: string;
};

/** Returns one user-visible event for a newly received hidden-tab transition. */
export function conversationNotification(
  previous: SessionSnapshot | null,
  next: SessionSnapshot,
  workspace: string,
  enabled: boolean,
  visibility: DocumentVisibilityState,
): ConversationNotification | null {
  if (!enabled || visibility === "visible" || !previous) return null;
  if (!previous.permission && next.permission) {
    return {
      title: "Approval required",
      body: `${workspace} needs your approval.`,
    };
  }
  if (previous.turnId && !next.turnId && next.status === "ready") {
    return {
      title: "Turn finished",
      body: `A turn finished in ${workspace}.`,
    };
  }
  return null;
}
