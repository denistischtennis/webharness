import { CircleAlert, RefreshCw } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import type { z } from "zod";
import { adminAccounts, auditEntries, inviteResult } from "../shared/portal.ts";
import { Page } from "./page.tsx";
import { parsePortalResponse as parse, rawRequest } from "./portal-client.ts";

export function AdminAccountsPage({ menuButton }: { menuButton: ReactNode }) {
  const [accounts, setAccounts] = useState<z.infer<
    typeof adminAccounts
  > | null>(null);
  const [invite, setInvite] = useState<{
    username: string;
    code: string;
    expiresAt: string;
  } | null>(null);
  const [username, setUsername] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState<string | null>(null);
  const [limitBusy, setLimitBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setAccounts(
        parse(adminAccounts, await rawRequest("GET", "/admin/accounts")),
      );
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

  async function createInvite(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = parse(
        inviteResult,
        await rawRequest("POST", "/admin/invites", { username }),
      );
      setInvite({ username, ...result });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function disable(entry: { id: string; username: string }) {
    if (busy) return;
    if (
      !window.confirm(
        `Disable ${entry.username}? Their sessions end immediately and they cannot sign in until an administrator restores the account.`,
      )
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", `/admin/accounts/${entry.id}/disable`, {});
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function enable(entry: { id: string; username: string }) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", `/admin/accounts/${entry.id}/enable`, {});
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function restoreModelAccess(id: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await rawRequest("POST", `/admin/accounts/${id}/restore-model`, {});
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function configureBudget(
    event: FormEvent<HTMLFormElement>,
    accountId: string,
  ) {
    event.preventDefault();
    if (busy) return;
    const rawBudget = String(
      new FormData(event.currentTarget).get("budgetUsd") ?? "",
    ).trim();
    setBusy(true);
    setModelBusy(accountId);
    setError(null);
    try {
      await rawRequest("POST", `/admin/accounts/${accountId}/budget`, {
        budgetUsd: rawBudget ? Number(rawBudget) : null,
      });
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
      setModelBusy(null);
    }
  }

  async function configureWorkspaceLimit(
    event: FormEvent<HTMLFormElement>,
    accountId: string,
  ) {
    event.preventDefault();
    if (busy) return;
    const rawLimit = String(
      new FormData(event.currentTarget).get("workspaceLimit") ?? "",
    ).trim();
    const workspaceLimit = rawLimit === "" ? null : Number(rawLimit);
    if (
      workspaceLimit !== null &&
      (!Number.isInteger(workspaceLimit) || workspaceLimit < 0)
    ) {
      setError(
        "Enter a whole workspace limit of 0 or more, or leave it empty.",
      );
      return;
    }
    setBusy(true);
    setLimitBusy(accountId);
    setError(null);
    try {
      await rawRequest("POST", `/admin/accounts/${accountId}/workspace-limit`, {
        workspaceLimit,
      });
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The request could not be sent.",
      );
    } finally {
      setBusy(false);
      setLimitBusy(null);
    }
  }

  return (
    <Page
      title="Accounts"
      menuButton={menuButton}
      actions={
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void load()}
        >
          <RefreshCw size={14} />
          Refresh
        </button>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      <section className="section" aria-label="New invitation">
        <h2>Invite an owner</h2>
        <form
          className="invite-form"
          onSubmit={(event) => void createInvite(event)}
        >
          <label htmlFor="invite-username">Username</label>
          <div className="invite-row">
            <input
              id="invite-username"
              type="text"
              required
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
            <button type="submit" className="primary" disabled={busy}>
              Create invitation
            </button>
          </div>
        </form>
        {invite && (
          <p className="invite-result">
            Invitation for {invite.username}: code{" "}
            <code className="invite-code">{invite.code}</code> · expires{" "}
            <time dateTime={invite.expiresAt}>
              {new Date(invite.expiresAt).toLocaleString()}
            </time>
            . Share this code with the invitee.
          </p>
        )}
      </section>
      <section className="section" aria-label="Accounts">
        <h2>Accounts</h2>
        {accounts === null && !error && (
          <p className="empty-line">Loading accounts…</p>
        )}
        {accounts && (
          <table className="data-table">
            <thead>
              <tr>
                <th>Username</th>
                <th>Role</th>
                <th>Spend / budget</th>
                <th>Workspaces</th>
                <th>Status</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.username}</td>
                  <td>{entry.role}</td>
                  <td>
                    {entry.role === "owner"
                      ? `$${entry.spendUsd.toFixed(4)} / ${entry.budgetUsd === null ? "unlimited" : `$${entry.budgetUsd.toFixed(2)}`}`
                      : "—"}
                  </td>
                  <td>
                    {entry.role === "owner" ? (
                      <div className="account-actions">
                        <span>
                          {entry.workspaceCount} /{" "}
                          {entry.workspaceLimit === null
                            ? "unlimited"
                            : entry.workspaceLimit}
                        </span>
                        <form
                          className="model-form"
                          onSubmit={(event) =>
                            void configureWorkspaceLimit(event, entry.id)
                          }
                        >
                          <label>
                            <span className="sr-only">
                              Workspace limit for {entry.username}
                            </span>
                            <input
                              name="workspaceLimit"
                              type="number"
                              min="0"
                              max="1000"
                              step="1"
                              defaultValue={entry.workspaceLimit ?? ""}
                              placeholder="Unlimited"
                            />
                          </label>
                          <button
                            type="submit"
                            className="secondary"
                            disabled={busy}
                          >
                            {limitBusy === entry.id ? "Saving…" : "Save limit"}
                          </button>
                        </form>
                      </div>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {entry.disabled
                      ? "Disabled"
                      : entry.role === "owner" && !entry.credentialsActive
                        ? "Revoked"
                        : "Active"}
                  </td>
                  <td>
                    {entry.role === "owner" && entry.disabled && (
                      <div className="account-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => void enable(entry)}
                        >
                          Enable
                        </button>
                      </div>
                    )}
                    {entry.role === "owner" && !entry.disabled && (
                      <div className="account-actions">
                        <form
                          className="model-form"
                          onSubmit={(event) =>
                            void configureBudget(event, entry.id)
                          }
                        >
                          <label>
                            <span className="sr-only">
                              Lifetime budget for {entry.username}
                            </span>
                            <input
                              name="budgetUsd"
                              type="number"
                              min="0"
                              step="0.01"
                              defaultValue={entry.budgetUsd ?? ""}
                              placeholder="Unlimited"
                            />
                          </label>
                          <button
                            type="submit"
                            className="secondary"
                            disabled={busy}
                          >
                            {modelBusy === entry.id ? "Saving…" : "Save budget"}
                          </button>
                        </form>
                        {entry.credentialsActive === false && (
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() => void restoreModelAccess(entry.id)}
                          >
                            Restore model access
                          </button>
                        )}
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => void disable(entry)}
                        >
                          Disable
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Page>
  );
}

export function AdminAuditPage({ menuButton }: { menuButton: ReactNode }) {
  const [entries, setEntries] = useState<
    {
      id: number;
      at: string;
      actorUsername: string;
      action: string;
      target: string;
      outcome: string;
    }[]
  >([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    rawRequest("GET", "/admin/audit")
      .then((payload) => {
        if (active) setEntries(parse(auditEntries, payload));
      })
      .catch((failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error
              ? failure.message
              : "The request could not be sent.",
          );
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <Page title="Audit" menuButton={menuButton}>
      {error && (
        <div className="notice error" role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}
      {!error && !entries.length && (
        <p className="empty-line">No audit entries yet.</p>
      )}
      {!!entries.length && (
        <table className="data-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Target</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td>
                  <time dateTime={entry.at}>
                    {new Date(entry.at).toLocaleString()}
                  </time>
                </td>
                <td>{entry.actorUsername}</td>
                <td>{entry.action}</td>
                <td>{entry.target}</td>
                <td data-outcome={entry.outcome}>{entry.outcome}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}
