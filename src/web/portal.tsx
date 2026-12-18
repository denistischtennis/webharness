import type { HarnessDescriptor } from "../shared/harness.ts";
import type {
  ModelCatalog,
  ProviderCatalog,
  PublicAccount,
  PublicWorkspace,
  WebVersion,
} from "../shared/portal.ts";
import { AccountHome } from "./account-home.tsx";
import { AuthPanel } from "./auth-panel.tsx";

export interface PortalProps {
  account: PublicAccount | null;
  workspaces: PublicWorkspace[];
  harnesses: HarnessDescriptor[];
  models: ModelCatalog;
  providers: ProviderCatalog;
  serverVersion: string;
  webVersion: WebVersion | null;
  /** Re-reads GET /api/portal in the parent after auth changes. */
  onRefresh: () => Promise<void>;
}

/** Account-mode surface: sign-in and redemption, workspace portal, admin area. */
export function Portal({
  account,
  workspaces,
  harnesses,
  models,
  providers,
  serverVersion,
  webVersion,
  onRefresh,
}: PortalProps) {
  if (!account) return <AuthPanel onSuccess={() => void onRefresh()} />;
  return (
    <AccountHome
      key={account.id}
      account={account}
      workspaces={workspaces}
      harnesses={harnesses}
      models={models}
      providers={providers}
      serverVersion={serverVersion}
      webVersion={webVersion}
      onRefresh={onRefresh}
    />
  );
}
