import { CircleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, unwrap } from "./portal-client.ts";

const hashInviteCode = (): string | null =>
  /^#invite=([\w-]{43})$/.exec(window.location.hash)?.[1] ?? null;

export function AuthPanel({ onSuccess }: { onSuccess: () => void }) {
  const prefilled = hashInviteCode();
  const [tab, setTab] = useState<"sign-in" | "redeem">(
    prefilled ? "redeem" : "sign-in",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState(prefilled ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent, run: () => Promise<unknown>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
      onSuccess();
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

  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand auth-brand">
          <span className="brand-wordmark">
            <span>web</span>harness
          </span>
        </div>
        <div className="tabs" role="tablist" aria-label="Authentication">
          <button
            type="button"
            role="tab"
            id="tab-sign-in"
            aria-selected={tab === "sign-in"}
            aria-controls="panel-sign-in"
            onClick={() => setTab("sign-in")}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            id="tab-redeem"
            aria-selected={tab === "redeem"}
            aria-controls="panel-redeem"
            onClick={() => setTab("redeem")}
          >
            Redeem invitation
          </button>
        </div>
        {error && (
          <div className="notice error" role="alert">
            <CircleAlert size={16} />
            <span>{error}</span>
          </div>
        )}
        {tab === "sign-in" ? (
          <form
            className="auth-form"
            id="panel-sign-in"
            role="tabpanel"
            aria-labelledby="tab-sign-in"
            onSubmit={(event) =>
              void submit(event, () =>
                unwrap(
                  api.POST("/api/login", { body: { username, password } }),
                ),
              )
            }
          >
            <label htmlFor="sign-in-username">Username</label>
            <input
              id="sign-in-username"
              type="text"
              required
              maxLength={64}
              autoComplete="username"
              pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
            <label htmlFor="sign-in-password">Password</label>
            <input
              id="sign-in-password"
              type="password"
              maxLength={256}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <button type="submit" className="primary wide" disabled={busy}>
              Sign in
            </button>
          </form>
        ) : (
          <form
            className="auth-form"
            id="panel-redeem"
            role="tabpanel"
            aria-labelledby="tab-redeem"
            onSubmit={(event) =>
              void submit(event, () =>
                unwrap(
                  api.POST("/api/invitations/redeem", {
                    body: { code, password },
                  }),
                ),
              )
            }
          >
            <label htmlFor="redeem-code">Invitation code</label>
            <input
              id="redeem-code"
              type="text"
              required
              pattern="[A-Za-z0-9_\-]{43}"
              spellCheck={false}
              placeholder="Paste the 43-character code"
              value={code}
              onChange={(event) => setCode(event.currentTarget.value)}
            />
            <label htmlFor="redeem-password">Choose a password</label>
            <input
              id="redeem-password"
              type="password"
              maxLength={256}
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
            <button type="submit" className="primary wide" disabled={busy}>
              Redeem invitation
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
