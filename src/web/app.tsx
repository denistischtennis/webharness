import { useCallback, useEffect, useState } from "react";
import { type PortalState, portalState } from "../shared/portal.ts";
import { Portal } from "./portal.tsx";
import { api } from "./portal-client.ts";
import { disablePwa, enablePwa } from "./pwa.ts";

async function readPortal(): Promise<PortalState> {
  const { data, error, response } = await api.GET("/api/portal");
  const status = response.status;
  if (error !== undefined || !data) {
    const message = (error as { error?: unknown } | undefined)?.error;
    throw new Error(
      typeof message === "string"
        ? message
        : `The portal request failed (HTTP ${status}).`,
    );
  }
  const result = portalState.safeParse(data);
  if (!result.success)
    throw new Error("The server returned an incompatible portal contract.");
  return result.data;
}

export function App() {
  const [portal, setPortal] = useState<PortalState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setPortal(await readPortal());
      setFailure(null);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "";
      setFailure(
        message === "Failed to fetch"
          ? "The portal request failed. Check that the API is reachable."
          : message || "The portal configuration could not be loaded.",
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!portal) return;
    void (portal.account ? enablePwa() : disablePwa()).catch(() => undefined);
  }, [portal]);

  if (failure)
    return (
      <div className="boot" role="alert">
        <p>{failure}</p>
        <button
          type="button"
          className="secondary"
          onClick={() => void refresh()}
        >
          Retry
        </button>
      </div>
    );
  if (!portal) return <div className="boot">Connecting to the harness…</div>;

  return (
    <Portal
      account={portal.account}
      workspaces={portal.workspaces}
      harnesses={portal.harnesses}
      models={portal.models}
      providers={portal.providers}
      serverVersion={portal.serverVersion}
      webVersion={portal.webVersion}
      onRefresh={refresh}
    />
  );
}
