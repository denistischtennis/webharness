import { ChevronRight, RefreshCw } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { z } from "zod";
import {
  type ActivityReport,
  activityReport,
  type DiagnosticReport,
  diagnosticReport,
  type PublicWorkspace,
  type UsageReport,
  usageReport,
} from "../shared/portal.ts";
import {
  taskDashboard,
  taskRunResult,
  type WorkspaceFileLocation,
} from "../shared/session.ts";
import { Page } from "./page.tsx";
import {
  parsePortalResponse as parse,
  portalRequest as request,
} from "./portal-client.ts";
import { useResource } from "./resource.ts";

function downloadJson(name: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([`${JSON.stringify(value, null, 2)}\n`], {
      type: "application/json",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ActivityPage({
  workspaces,
  menuButton,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
}) {
  const [report, setReport] = useState<ActivityReport | null>(null);
  const [status, setStatus] = useState("all");
  const [agent, setAgent] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const load = useCallback(async () => {
    const current = ++requestId.current;
    try {
      const next = parse(activityReport, await request("GET", "/activity"));
      if (current !== requestId.current) return;
      setReport(next);
      setError(null);
    } catch (failure) {
      if (current !== requestId.current) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Activity could not be loaded.",
      );
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 2_000);
    return () => window.clearInterval(timer);
  }, [load]);
  const agents = [
    ...new Set(
      (report?.workspaces ?? []).flatMap((workspace) =>
        workspace.sessions.flatMap((session) =>
          session.subagents.map(({ agent: name }) => name),
        ),
      ),
    ),
  ].sort();
  const items = (report?.workspaces ?? []).flatMap((workspace) =>
    workspace.sessions.flatMap((session) => [
      ...session.tasks.map((task) => ({
        kind: "task" as const,
        workspace,
        session,
        task,
      })),
      ...session.subagents.map((subagent) => ({
        kind: "subagent" as const,
        workspace,
        session,
        subagent,
      })),
    ]),
  );
  const filtered = items.filter((item) => {
    const itemStatus =
      item.kind === "task" ? item.task.status : item.subagent.status;
    const itemAgent = item.kind === "subagent" ? item.subagent.agent : null;
    return (
      (status === "all" || itemStatus === status) &&
      (agent === "all" || itemAgent === agent)
    );
  });
  return (
    <Page
      title="Activity"
      menuButton={menuButton}
      actions={
        <button type="button" className="secondary" onClick={() => void load()}>
          <RefreshCw size={14} /> Refresh
        </button>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      <div className="operation-filters">
        <label>
          Status
          <select
            aria-label="Filter activity by status"
            value={status}
            onChange={(event) => setStatus(event.currentTarget.value)}
          >
            <option value="all">All</option>
            <option value="pending">Pending</option>
            <option value="in_progress">In progress</option>
            <option value="running">Running</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="aborted">Aborted</option>
          </select>
        </label>
        <label>
          Agent
          <select
            aria-label="Filter activity by agent"
            value={agent}
            onChange={(event) => setAgent(event.currentTarget.value)}
          >
            <option value="all">All agents</option>
            {agents.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!report && !error && <p className="empty-line">Loading activity…</p>}
      {report && !filtered.length && (
        <p className="empty-line">No matching tasks or subagents.</p>
      )}
      <section className="activity-dashboard" aria-label="Workspace activity">
        {filtered.map((item) => {
          const workspaceName =
            workspaces.find(({ id }) => id === item.workspace.id)?.name ??
            item.workspace.name;
          return item.kind === "task" ? (
            <details
              className="operation-card activity-card"
              key={`${item.workspace.id}:${item.session.id}:task:${item.task.id}`}
              open={item.task.status !== "completed"}
            >
              <summary>
                <ChevronRight size={14} />
                <span className="activity-card-title">
                  <strong>{item.task.content}</strong>
                  <small>
                    {workspaceName} · {item.session.name}
                  </small>
                </span>
                <span>{item.task.status.replaceAll("_", " ")}</span>
              </summary>
              <dl>
                <dt>Priority</dt>
                <dd>{item.task.priority ?? "not supplied"}</dd>
                <dt>Phase</dt>
                <dd>{item.task.phase ?? "not supplied"}</dd>
                <dt>Dependencies</dt>
                <dd>{item.task.dependsOn.join(", ") || "none supplied"}</dd>
                <dt>Blocker</dt>
                <dd>{item.task.blockedBy ?? "none supplied"}</dd>
              </dl>
            </details>
          ) : (
            <details
              className="operation-card activity-card"
              data-depth={item.subagent.parentId ? "1" : "0"}
              key={`${item.workspace.id}:${item.session.id}:agent:${item.subagent.id}`}
              open={
                item.subagent.status === "running" ||
                item.subagent.status === "failed"
              }
            >
              <summary>
                <ChevronRight size={14} />
                <span className="activity-card-title">
                  <strong>{item.subagent.agent}</strong>
                  <small>{item.subagent.task}</small>
                </span>
                <span>{item.subagent.status.replaceAll("_", " ")}</span>
              </summary>
              <dl>
                <dt>Workspace</dt>
                <dd>{workspaceName}</dd>
                <dt>Session</dt>
                <dd>{item.session.name}</dd>
                <dt>Parent</dt>
                <dd>{item.subagent.parentId ?? "main agent"}</dd>
                <dt>Current step</dt>
                <dd>{item.subagent.currentStep ?? "not supplied"}</dd>
                <dt>Current tool</dt>
                <dd>{item.subagent.currentTool ?? "none"}</dd>
                <dt>Runtime</dt>
                <dd>
                  {item.subagent.durationMs === null
                    ? "not supplied"
                    : `${(item.subagent.durationMs / 1_000).toFixed(1)}s`}
                </dd>
              </dl>
            </details>
          );
        })}
      </section>
    </Page>
  );
}

export function DiagnosticsPage({ menuButton }: { menuButton: ReactNode }) {
  const {
    data: report,
    error,
    refresh: load,
  } = useResource(async () =>
    diagnosticReport.parse(await request("GET", "/diagnostics")),
  );
  return (
    <Page
      title="Diagnostics"
      menuButton={menuButton}
      actions={
        <>
          <button
            type="button"
            className="secondary"
            onClick={() => void load()}
          >
            <RefreshCw size={14} /> Refresh
          </button>
          <button
            type="button"
            className="secondary"
            disabled={!report}
            onClick={() => report && downloadJson("diagnostics.json", report)}
          >
            Export redacted JSON
          </button>
        </>
      }
    >
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {report && (
        <section className="operations-grid" aria-label="System health">
          {["api", "database", "runtime", "modelGateway"].map((key) => (
            <section className="operation-card" key={key}>
              <strong>{key}</strong>
              <span>{String(report[key as keyof DiagnosticReport])}</span>
            </section>
          ))}
          {(
            [
              ["API version", report.apiVersion],
              ["Runtime version", report.runtimeVersion ?? "unknown"],
              [
                "Web version",
                report.webVersion
                  ? `${report.webVersion.version ?? "unknown"}${report.webVersion.gitSha ? `+${report.webVersion.gitSha}` : ""}`
                  : "unknown",
              ],
            ] as const
          ).map(([label, value]) => (
            <section className="operation-card" key={label}>
              <strong>{label}</strong>
              <span>{value}</span>
            </section>
          ))}
          {report.metrics &&
            (
              [
                ["HTTP requests", String(report.metrics.api.httpRequests)],
                [
                  "Provisioning completed",
                  `${report.metrics.api.provisioningCompleted} (avg ${Math.round(report.metrics.api.provisioningAverageMs)} ms)`,
                ],
                [
                  "Workspaces created / deleted",
                  `${report.metrics.api.workspacesCreated} / ${report.metrics.api.workspacesDeleted}`,
                ],
                [
                  "SSE connected / disconnected",
                  `${report.metrics.api.sseConnected} / ${report.metrics.api.sseDisconnected}`,
                ],
                ...(report.metrics.runtime
                  ? [
                      ["Runtime starts", String(report.metrics.runtime.starts)],
                      ["Runtime stops", String(report.metrics.runtime.stops)],
                      [
                        "Runtime idle stops",
                        String(report.metrics.runtime.idleStops),
                      ],
                      [
                        "Runtime migrations",
                        String(report.metrics.runtime.migrations),
                      ],
                    ]
                  : []),
                ...(report.metrics.gateway
                  ? [
                      [
                        "Gateway requests",
                        String(report.metrics.gateway.requests),
                      ],
                      [
                        "Gateway upstream errors",
                        String(report.metrics.gateway.upstreamErrors),
                      ],
                      [
                        "Gateway settlements",
                        String(report.metrics.gateway.settlements),
                      ],
                      [
                        "Gateway avg latency",
                        `${Math.round(report.metrics.gateway.averageLatencyMs)} ms`,
                      ],
                      [
                        "Reservations reset at startup",
                        String(report.metrics.gateway.reservationsReset),
                      ],
                    ]
                  : []),
              ] as const
            ).map(([label, value]) => (
              <section className="operation-card" key={label}>
                <strong>{label}</strong>
                <span>{value}</span>
              </section>
            ))}
          {report.workspaces.map((workspace) => (
            <section className="operation-card wide" key={workspace.id}>
              <h2>{workspace.name}</h2>
              <dl>
                <dt>Harness</dt>
                <dd>
                  {workspace.harness} {workspace.harnessVersion ?? ""}
                </dd>
                <dt>Container</dt>
                <dd>{workspace.container}</dd>
                <dt>Runner</dt>
                <dd>{workspace.runner}</dd>
                <dt>Base image</dt>
                <dd>{workspace.image ?? "—"}</dd>
                <dt>Bundle</dt>
                <dd>{workspace.bundleVersion ?? "—"}</dd>
                <dt>MCP</dt>
                <dd>{workspace.mcp ?? "—"}</dd>
              </dl>
            </section>
          ))}
        </section>
      )}
    </Page>
  );
}

export function UsagePage({
  workspaces,
  menuButton,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
}) {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const requestId = useRef(0);
  const load = useCallback(async () => {
    const current = ++requestId.current;
    try {
      const next = usageReport.parse(
        await request("POST", "/account/usage", {
          ...(workspaceId ? { workspaceId } : {}),
          ...(model ? { model } : {}),
          limit: 500,
        }),
      );
      if (current !== requestId.current) return;
      setReport(next);
      setError(null);
    } catch (failure) {
      if (current !== requestId.current) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Usage could not be loaded.",
      );
    }
  }, [workspaceId, model]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    const timer = window.setTimeout(() => setModel(modelInput), 250);
    return () => window.clearTimeout(timer);
  }, [modelInput]);

  async function applyRetention(before: string) {
    const cutoff = new Date(`${before}T00:00:00`);
    if (
      Number.isNaN(cutoff.getTime()) ||
      !window.confirm(
        `Delete all usage entries before ${before}? This cannot be undone.`,
      )
    )
      return;
    setDeleting(true);
    setError(null);
    try {
      await request("POST", "/account/usage/delete", {
        before: cutoff.toISOString(),
      });
      await load();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Retention could not be applied.",
      );
    } finally {
      setDeleting(false);
    }
  }
  return (
    <Page
      title="Persistent usage"
      menuButton={menuButton}
      actions={
        <button
          type="button"
          className="secondary"
          disabled={!report}
          onClick={() => report && downloadJson("usage.json", report)}
        >
          Export JSON
        </button>
      }
    >
      <div className="operation-filters">
        <label>
          Workspace
          <select
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.currentTarget.value)}
          >
            <option value="">All</option>
            {workspaces.map((workspace) => (
              <option value={workspace.id} key={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <input
            value={modelInput}
            onChange={(event) => setModelInput(event.currentTarget.value)}
          />
        </label>
      </div>
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {report && (
        <>
          <div className="usage-thresholds">
            {report.thresholds.map(({ percent, reached }) => (
              <span data-reached={reached} key={percent}>
                {percent}%
              </span>
            ))}
          </div>
          <table className="operations-table">
            <thead>
              <tr>
                <th>At</th>
                <th>Workspace</th>
                <th>Model</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {report.entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{new Date(entry.at).toLocaleString()}</td>
                  <td>
                    {workspaces.find(({ id }) => id === entry.workspaceId)
                      ?.name ?? entry.workspaceId}
                  </td>
                  <td>{entry.model}</td>
                  <td>{entry.inputTokens ?? "—"}</td>
                  <td>{entry.outputTokens ?? "—"}</td>
                  <td>${entry.costUsd.toFixed(4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const before = String(
                new FormData(event.currentTarget).get("before"),
              );
              if (before) void applyRetention(before);
            }}
          >
            <label>
              Delete entries before <input name="before" type="date" required />
            </label>
            <button
              type="submit"
              className="secondary danger-action"
              disabled={deleting}
            >
              Apply retention
            </button>
          </form>
        </>
      )}
    </Page>
  );
}

export function TasksPage({
  workspaces,
  menuButton,
  onReveal,
}: {
  workspaces: PublicWorkspace[];
  menuButton: ReactNode;
  onReveal: (workspace: string, file: WorkspaceFileLocation) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? "");
  useEffect(() => {
    setWorkspaceId((current) =>
      workspaces.some(({ id }) => id === current)
        ? current
        : (workspaces[0]?.id ?? ""),
    );
  }, [workspaces]);
  const [dashboard, setDashboard] = useState<z.infer<
    typeof taskDashboard
  > | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestId = useRef(0);
  const busyRef = useRef(false);
  const load = useCallback(async () => {
    const request = ++requestId.current;
    if (!workspaceId) {
      setDashboard(null);
      return;
    }
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/tasks`);
      const payload = await response.json().catch(() => null);
      if (request !== requestId.current) return;
      if (!response.ok)
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Tests and builds could not be loaded.",
        );
      setDashboard(taskDashboard.parse(payload));
      setError(null);
    } catch (failure) {
      if (request !== requestId.current) return;
      setDashboard(null);
      setError(
        failure instanceof Error
          ? failure.message
          : "Tests and builds could not be loaded.",
      );
    }
  }, [workspaceId]);
  useEffect(() => void load(), [load]);
  async function run(command: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/tasks-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Task run failed.",
        );
      taskRunResult.parse(payload);
      setError(null);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Task run failed.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return (
    <Page title="Tests & builds" menuButton={menuButton}>
      <label>
        Workspace
        <select
          value={workspaceId}
          disabled={busy}
          onChange={(event) => setWorkspaceId(event.currentTarget.value)}
        >
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {dashboard && (
        <div className="task-dashboard">
          {dashboard.commands.map((command) => (
            <button
              type="button"
              className="secondary"
              disabled={busy || !command.available}
              key={command.id}
              onClick={() => void run(command.id)}
            >
              Run {command.label}
            </button>
          ))}
          {dashboard.latest.map((run, index) => (
            <details
              className="operation-card task-run"
              key={run.id}
              open={index === 0 || run.status === "failed"}
            >
              <summary>
                <ChevronRight size={14} />
                <strong>{run.command}</strong>
                <span data-status={run.status}>{run.status}</span>
                <small>{run.durationMs} ms</small>
              </summary>
              {run.previous && (
                <p>
                  Previous: {run.previous.status} · {run.previous.durationMs} ms
                </p>
              )}
              {!!run.locations.length && (
                <div className="task-run-locations">
                  {run.locations.map((location) => (
                    <button
                      type="button"
                      className="tool-location-link"
                      key={`${location.path}:${location.line}`}
                      onClick={() => onReveal(workspaceId, location)}
                    >
                      {location.path}:{location.line}
                    </button>
                  ))}
                </div>
              )}
              <pre>{run.output}</pre>
            </details>
          ))}
        </div>
      )}
    </Page>
  );
}
