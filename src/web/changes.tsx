import { FileDiff, GitBranch, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type GitChange,
  type GitDiffResponse,
  type GitStatusResponse,
  gitDiffResponse,
  gitStatusResponse,
} from "../shared/git.ts";

async function postGit<T>(
  base: string,
  route: string,
  body: object,
  parse: (value: unknown) => T,
): Promise<T> {
  const response = await fetch(`${base}/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "Git changes could not be loaded.",
    );
  return parse(payload);
}

const changeLabel: Record<GitChange["kind"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  untracked: "U",
  conflicted: "!",
};

function Diff({ diff }: { diff: GitDiffResponse }) {
  if (!diff.content)
    return (
      <div className="changes-empty">No textual diff for this change.</div>
    );
  return (
    <section className="git-diff" aria-label={`Diff for ${diff.path}`}>
      {diff.binary && <p className="binary-change">Binary change</p>}
      <pre>
        {(() => {
          let offset = 0;
          return diff.content.split("\n").map((line) => {
            const key = `${offset}:${line}`;
            offset += line.length + 1;
            return (
              <span
                className={`diff-line ${
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "diff-add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "diff-delete"
                      : line.startsWith("@@")
                        ? "diff-hunk"
                        : ""
                }`}
                key={key}
              >
                {line || " "}
                {"\n"}
              </span>
            );
          });
        })()}
      </pre>
      {diff.truncated && (
        <p className="changes-limit">Diff display limit reached.</p>
      )}
    </section>
  );
}

export function GitChanges({
  base,
  active,
  refreshKey,
}: {
  base: string;
  active: boolean;
  refreshKey: number;
}) {
  const [status, setStatus] = useState<GitStatusResponse | null>(null);
  const [selected, setSelected] = useState<GitChange | null>(null);
  const [diff, setDiff] = useState<GitDiffResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedRef = useRef<GitChange | null>(null);
  const diffToken = useRef(0);
  const statusToken = useRef(0);

  const refresh = useCallback(async () => {
    if (!active) return;
    const token = ++statusToken.current;
    setBusy(true);
    setError(null);
    try {
      const next = await postGit(base, "git-status", {}, (value) =>
        gitStatusResponse.parse(value),
      );
      if (token !== statusToken.current) return;
      setStatus(next);
      const current = selectedRef.current;
      if (
        !current ||
        !next.changes.some(
          ({ area, path }) => area === current.area && path === current.path,
        )
      ) {
        selectedRef.current = null;
        setSelected(null);
        setDiff(null);
        ++diffToken.current;
      }
    } catch (failure) {
      if (token !== statusToken.current) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Git changes could not be loaded.",
      );
    } finally {
      if (token === statusToken.current) setBusy(false);
    }
  }, [active, base]);

  useEffect(() => {
    if (refreshKey >= 0) void refresh();
  }, [refresh, refreshKey]);

  async function openChange(change: GitChange) {
    const token = ++diffToken.current;
    selectedRef.current = change;
    setSelected(change);
    setDiff(null);
    setBusy(true);
    setError(null);
    try {
      const next = await postGit(
        base,
        "git-diff",
        { path: change.path, area: change.area },
        (value) => gitDiffResponse.parse(value),
      );
      if (token === diffToken.current) setDiff(next);
    } catch (failure) {
      if (token === diffToken.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Git diff could not be loaded.",
        );
    } finally {
      if (token === diffToken.current) setBusy(false);
    }
  }

  const staged = status?.changes.filter(({ area }) => area === "staged") ?? [];
  const unstaged =
    status?.changes.filter(({ area }) => area === "unstaged") ?? [];

  return (
    <section className="git-changes" aria-label="Git changes" hidden={!active}>
      <header className="changes-header">
        <div>
          <GitBranch size={14} />
          <strong>
            {status === null ? "Loading…" : (status.branch ?? "Detached HEAD")}
          </strong>
          {status?.head && <code>{status.head.slice(0, 8)}</code>}
        </div>
        <button
          type="button"
          className="file-viewer-icon-button"
          aria-label="Refresh Git changes"
          disabled={busy}
          onClick={() => void refresh()}
        >
          <RefreshCw size={14} />
        </button>
      </header>
      {error && <p className="file-tree-error">{error}</p>}
      {status && !status.repository ? (
        <div className="changes-empty">
          This workspace is not a Git repository.
        </div>
      ) : (
        <div className="changes-layout">
          <div className="changes-list">
            {(["staged", "unstaged"] as const).map((area) => {
              const changes = area === "staged" ? staged : unstaged;
              return (
                <section key={area}>
                  <h3>{area === "staged" ? "Staged" : "Changes"}</h3>
                  {!changes.length && <p>None</p>}
                  {changes.map((change) => (
                    <button
                      type="button"
                      className={
                        selected?.path === change.path &&
                        selected.area === change.area
                          ? "change-row active"
                          : "change-row"
                      }
                      key={`${change.area}:${change.path}`}
                      title={change.path}
                      onClick={() => void openChange(change)}
                    >
                      <span className={`change-kind ${change.kind}`}>
                        {changeLabel[change.kind]}
                      </span>
                      <span>{change.path}</span>
                    </button>
                  ))}
                </section>
              );
            })}
            {status?.truncated && (
              <p className="changes-limit">Change list limit reached.</p>
            )}
          </div>
          <div className="changes-detail">
            {diff ? (
              <Diff diff={diff} />
            ) : (
              <div className="changes-empty">
                <FileDiff size={20} />
                <span>
                  {busy ? "Loading changes…" : "Select a changed file"}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
