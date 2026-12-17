import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import type { WorkspaceUsage } from "../shared/portal.ts";
import type { SessionSnapshot } from "../shared/session.ts";
import { formatDuration } from "./chat-transcript.tsx";

function downloadText(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ContextControl({
  snapshot,
  usage,
  modelCapacity,
  canCompact,
  compacting,
  onCompact,
}: {
  snapshot: SessionSnapshot;
  usage?: WorkspaceUsage;
  modelCapacity?: { contextWindow?: number; maxOutputTokens?: number };
  canCompact: boolean;
  compacting: boolean;
  onCompact: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const rows = snapshot.usageTurns;
  const sessionCost = rows.reduce((sum, turn) => sum + (turn.cost ?? 0), 0);
  const sessionTokens = rows.reduce((sum, turn) => sum + (turn.tokens ?? 0), 0);
  const sessionDuration = rows.reduce((sum, turn) => sum + turn.durationMs, 0);
  const configuredContextWindow = modelCapacity?.contextWindow;
  // The agent-reported window is authoritative; the model catalog can lag
  // behind a model switch.
  const contextWindow = snapshot.usage?.size ?? configuredContextWindow;
  const contextPercent =
    snapshot.usage && contextWindow
      ? (snapshot.usage.used / contextWindow) * 100
      : null;
  const ringPercent = Math.min(100, Math.max(0, contextPercent ?? 0));
  const ringTone =
    ringPercent > 90
      ? "var(--danger)"
      : ringPercent > 70
        ? "var(--warning)"
        : "var(--muted)";
  const circumference = 2 * Math.PI * 8;
  function exportUsage(format: "json" | "csv") {
    if (format === "json") {
      downloadText(
        "session-usage.json",
        "application/json",
        `${JSON.stringify({ session: { tokens: sessionTokens, cost: sessionCost, durationMs: sessionDuration }, account: usage?.account ?? null, workspace: usage?.workspace ?? null, turns: rows }, null, 2)}\n`,
      );
      return;
    }
    const quote = (value: unknown) =>
      `"${String(value ?? "").replaceAll('"', '""')}"`;
    const csv = [
      [
        "id",
        "startedAt",
        "durationMs",
        "tokens",
        "contextTokens",
        "contextWindow",
        "cost",
      ],
      ...rows.map((turn) => [
        turn.id,
        turn.startedAt,
        turn.durationMs,
        turn.tokens,
        turn.contextTokens,
        turn.contextWindow,
        turn.cost,
      ]),
    ]
      .map((row) => row.map(quote).join(","))
      .join("\n");
    downloadText("session-usage.csv", "text/csv", `${csv}\n`);
  }
  return (
    <div className="context-control">
      <button
        type="button"
        className="context-ring-button"
        aria-label="Context information"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          snapshot.usage
            ? contextWindow
              ? `${Math.round(ringPercent)}% · ${snapshot.usage.used.toLocaleString()} / ${contextWindow.toLocaleString()} tokens`
              : `${snapshot.usage.used.toLocaleString()} tokens used`
            : contextWindow
              ? `Context window · ${contextWindow.toLocaleString()} tokens`
              : "Context information"
        }
        onClick={() => setOpen((value) => !value)}
      >
        {compacting ? (
          <LoaderCircle className="context-ring-spinner" size={17} />
        ) : (
          <span className="context-ring" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 20 20" aria-hidden="true">
              <circle
                cx="10"
                cy="10"
                r="8"
                fill="none"
                stroke="var(--border)"
                strokeWidth="2.5"
              />
              {contextPercent !== null && (
                <circle
                  cx="10"
                  cy="10"
                  r="8"
                  fill="none"
                  stroke={ringTone}
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={circumference * (1 - ringPercent / 100)}
                  transform="rotate(-90 10 10)"
                />
              )}
            </svg>
            <span style={{ color: ringTone }}>
              {contextPercent === null ? "–" : Math.round(ringPercent)}
            </span>
          </span>
        )}
      </button>
      {open && (
        <section
          className="context-popover"
          role="dialog"
          aria-label="Context information"
        >
          <header>
            <strong>Context</strong>
            {contextPercent !== null && (
              <span style={{ color: ringTone }}>
                {Math.round(ringPercent)}%
              </span>
            )}
          </header>
          {snapshot.usage || contextWindow ? (
            <div className="context-usage">
              <strong>
                {snapshot.usage
                  ? contextWindow
                    ? `${snapshot.usage.used.toLocaleString()} / ${contextWindow.toLocaleString()}`
                    : `${snapshot.usage.used.toLocaleString()} tokens used`
                  : contextWindow?.toLocaleString()}
              </strong>
              {snapshot.usage && contextWindow && (
                <span className="context-meter">
                  <span
                    style={{ width: `${ringPercent}%`, background: ringTone }}
                  />
                </span>
              )}
              <small>
                {contextWindow
                  ? `Window ${contextWindow.toLocaleString()} tokens`
                  : "Context window not reported by the agent yet."}
                {modelCapacity?.maxOutputTokens
                  ? ` · Max output ${modelCapacity.maxOutputTokens.toLocaleString()}`
                  : ""}
              </small>
            </div>
          ) : (
            <p className="context-unavailable">
              Live context usage is unavailable.
            </p>
          )}
          <dl className="context-stats">
            <div>
              <dt>Turns</dt>
              <dd>{rows.length.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Session tokens</dt>
              <dd>{sessionTokens.toLocaleString()}</dd>
            </div>
            <div>
              <dt>Session cost</dt>
              <dd>${sessionCost.toFixed(4)}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{formatDuration(sessionDuration)}</dd>
            </div>
            {usage && (
              <div>
                <dt>Workspace spend</dt>
                <dd>${usage.workspace.spendUsd.toFixed(4)}</dd>
              </div>
            )}
            {usage && (
              <div>
                <dt>Account spend</dt>
                <dd>${usage.account.spendUsd.toFixed(4)}</dd>
              </div>
            )}
            {usage?.account.budgetUsd !== null &&
              usage?.account.budgetUsd !== undefined && (
                <div>
                  <dt>Budget remaining</dt>
                  <dd>
                    $
                    {Math.max(
                      0,
                      usage.account.budgetUsd - usage.account.spendUsd,
                    ).toFixed(4)}
                  </dd>
                </div>
              )}
          </dl>
          {canCompact && (
            <button
              type="button"
              className="context-compact"
              disabled={compacting || snapshot.status !== "ready"}
              onClick={() => {
                setOpen(false);
                void onCompact();
              }}
            >
              {compacting ? "Compacting…" : "Compact context"}
            </button>
          )}
          <div className="context-actions">
            <button type="button" onClick={() => exportUsage("json")}>
              Export JSON
            </button>
            <button type="button" onClick={() => exportUsage("csv")}>
              Export CSV
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
