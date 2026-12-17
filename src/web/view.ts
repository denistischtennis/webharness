// Navigation view state shared by the portal shell and the settings page.

export type SettingsTab =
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

export const isSettingsTab = (value: string | null): value is SettingsTab =>
  value !== null && value in settingsTabValues;

export type View =
  | { kind: "overview" }
  | { kind: "workspace"; id: string; sessionId: string }
  | { kind: "archive" }
  | { kind: "settings"; tab?: SettingsTab }
  | { kind: "diagnostics" }
  | { kind: "activity" }
  | { kind: "usage" }
  | { kind: "tasks" }
  | { kind: "vpn" }
  | { kind: "accounts" }
  | { kind: "audit" };

export function readView(): View {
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
    page === "vpn" ||
    page === "accounts" ||
    page === "audit"
  )
    return { kind: page };
  return { kind: "overview" };
}

export function viewUrl(view: View): string {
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
