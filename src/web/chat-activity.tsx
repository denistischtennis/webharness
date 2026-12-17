import { X } from "lucide-react";
import { useState } from "react";
import type { SessionSnapshot } from "../shared/session.ts";
import { formatDuration } from "./chat-transcript.tsx";
export function ActivityOverview({
  tasks,
  subagents,
  onSubagentAction,
}: Pick<SessionSnapshot, "tasks" | "subagents"> & {
  onSubagentAction: (
    action:
      | { action: "cancel"; id: string }
      | { action: "steer"; id: string; message: string },
  ) => Promise<boolean>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [message, setMessage] = useState("");
  const [agentFilter, setAgentFilter] = useState("all");
  if (!tasks.length && !subagents.length) return null;
  const completedTasks = tasks.filter(({ status }) => status === "completed");
  const activeTasks = tasks.filter(({ status }) => status !== "completed");
  const agents = [...new Set(subagents.map(({ agent }) => agent))].sort();
  const visibleAgents = subagents.filter(
    ({ agent, status }) =>
      (agentFilter === "all" || agent === agentFilter) &&
      (statusFilter === "all" ||
        (statusFilter === "running"
          ? status === "running" || status === "pending"
          : statusFilter === "failed"
            ? status === "failed" || status === "aborted"
            : status === statusFilter)),
  );
  const agentGroups = [
    {
      id: "running",
      label: "Running",
      agents: visibleAgents.filter(
        ({ status }) => status === "running" || status === "pending",
      ),
    },
    {
      id: "completed",
      label: "Completed",
      agents: visibleAgents.filter(({ status }) => status === "completed"),
    },
    {
      id: "failed",
      label: "Failed",
      agents: visibleAgents.filter(
        ({ status }) => status === "failed" || status === "aborted",
      ),
    },
  ];
  const selected = subagents.find(({ id }) => id === selectedId) ?? null;
  const agentRow = (subagent: SessionSnapshot["subagents"][number]) => {
    const depth = subagent.parentId ? 1 : 0;
    return (
      <li data-status={subagent.status} data-depth={depth} key={subagent.id}>
        <button
          type="button"
          className="subagent-row"
          onClick={() => setSelectedId(subagent.id)}
        >
          <span className="activity-status" aria-hidden="true" />
          <span className="activity-content">
            <strong>{subagent.agent}</strong>
            <span>{subagent.task}</span>
            {subagent.currentStep && <small>{subagent.currentStep}</small>}
          </span>
          <small>
            {subagent.currentTool ?? subagent.status.replaceAll("_", " ")}
            {subagent.durationMs !== null &&
              ` · ${formatDuration(subagent.durationMs)}`}
          </small>
        </button>
      </li>
    );
  };
  return (
    <div className="activity-overview">
      {!!tasks.length && (
        <section className="activity-panel" aria-label="Tasks">
          <header>
            <strong>Tasks</strong>
            <span>
              {completedTasks.length}/{tasks.length}
            </span>
          </header>
          {!!activeTasks.length && (
            <ul aria-label="Running tasks">
              {activeTasks.map((task) => (
                <li data-status={task.status} key={task.content}>
                  <span className="activity-status" aria-hidden="true" />
                  <span>{task.content}</span>
                </li>
              ))}
            </ul>
          )}
          {!!completedTasks.length && (
            <details className="activity-completed">
              <summary>Completed · {completedTasks.length}</summary>
              <ul>
                {completedTasks.map((task) => (
                  <li data-status={task.status} key={task.content}>
                    <span className="activity-status" aria-hidden="true" />
                    <span>{task.content}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
      {!!subagents.length && (
        <section className="activity-panel" aria-label="Subagents">
          <header className="activity-panel-header">
            <strong>Subagents</strong>
            <span>{subagents.length}</span>
          </header>
          <div className="activity-filters">
            <label>
              <span>Status</span>
              <select
                aria-label="Filter subagents by status"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.currentTarget.value)}
              >
                <option value="all">All</option>
                <option value="running">Running</option>
                <option value="completed">Completed</option>
                <option value="failed">Failed</option>
              </select>
            </label>
            <label>
              <span>Agent</span>
              <select
                aria-label="Filter subagents by agent"
                value={agentFilter}
                onChange={(event) => setAgentFilter(event.currentTarget.value)}
              >
                <option value="all">All agents</option>
                {agents.map((agent) => (
                  <option value={agent} key={agent}>
                    {agent}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {agentGroups.map((group) =>
            group.agents.length ? (
              group.id === "completed" ? (
                <details className="activity-group" key={group.id}>
                  <summary>
                    {group.label} · {group.agents.length}
                  </summary>
                  <ul>{group.agents.map(agentRow)}</ul>
                </details>
              ) : (
                <section
                  className={`activity-group activity-group-${group.id}`}
                  aria-label={`${group.label} agents`}
                  key={group.id}
                >
                  <h3>
                    {group.label} · {group.agents.length}
                  </h3>
                  <ul>{group.agents.map(agentRow)}</ul>
                </section>
              )
            ) : null,
          )}
        </section>
      )}
      {selected && (
        <div className="subagent-details">
          <aside
            className="subagent-dialog"
            role="dialog"
            aria-labelledby="subagent-title"
          >
            <header className="subagent-dialog-header">
              <div className="subagent-dialog-heading">
                <strong id="subagent-title">{selected.agent}</strong>
                <span className="subagent-dialog-status">
                  {selected.status.replaceAll("_", " ")}
                </span>
              </div>
              <button
                type="button"
                className="icon"
                aria-label="Close subagent details"
                onClick={() => setSelectedId(null)}
              >
                <X size={17} />
              </button>
            </header>
            <p>{selected.task}</p>
            <dl className="subagent-dialog-details">
              <dt className="subagent-dialog-term">Parent</dt>
              <dd className="subagent-dialog-value">
                {selected.parentId ?? "Main agent"}
              </dd>
              {selected.currentStep && (
                <>
                  <dt className="subagent-dialog-term">Current step</dt>
                  <dd className="subagent-dialog-value">
                    {selected.currentStep}
                  </dd>
                </>
              )}
              {selected.completionPercent !== null && (
                <>
                  <dt className="subagent-dialog-term">Progress</dt>
                  <dd className="subagent-dialog-value">
                    {selected.completionPercent}%
                  </dd>
                </>
              )}
              {selected.model && (
                <>
                  <dt className="subagent-dialog-term">Model</dt>
                  <dd className="subagent-dialog-value">{selected.model}</dd>
                </>
              )}
              {selected.currentTool && (
                <>
                  <dt className="subagent-dialog-term">Current tool</dt>
                  <dd className="subagent-dialog-value">
                    {selected.currentTool}
                  </dd>
                </>
              )}
              {selected.durationMs !== null && (
                <>
                  <dt className="subagent-dialog-term">Duration</dt>
                  <dd className="subagent-dialog-value">
                    {formatDuration(selected.durationMs)}
                  </dd>
                </>
              )}
              {selected.tokens !== null && (
                <>
                  <dt className="subagent-dialog-term">Tokens</dt>
                  <dd className="subagent-dialog-value">
                    {selected.tokens.toLocaleString()}
                  </dd>
                </>
              )}
              {selected.contextTokens !== null &&
                selected.contextWindow !== null && (
                  <>
                    <dt className="subagent-dialog-term">Context</dt>
                    <dd className="subagent-dialog-value">
                      {selected.contextTokens.toLocaleString()} /{" "}
                      {selected.contextWindow.toLocaleString()}
                    </dd>
                  </>
                )}
              {selected.cost !== null && (
                <>
                  <dt className="subagent-dialog-term">Cost</dt>
                  <dd className="subagent-dialog-value">
                    ${selected.cost.toFixed(4)}
                  </dd>
                </>
              )}
            </dl>
            {!!selected.recentTools.length && (
              <section className="subagent-tools" aria-label="Recent tools">
                <strong>Recent tools</strong>
                {[...new Set(selected.recentTools)].map((tool) => (
                  <code key={tool}>{tool}</code>
                ))}
              </section>
            )}
            {selected.output && <pre>{selected.output}</pre>}
            {selected.error && (
              <div className="notice error">{selected.error}</div>
            )}
            {(selected.controls.cancel || selected.controls.steer) && (
              <div className="subagent-controls">
                {selected.controls.steer && (
                  <label>
                    Message
                    <textarea
                      aria-label="Message subagent"
                      value={message}
                      onChange={(event) =>
                        setMessage(event.currentTarget.value)
                      }
                    />
                  </label>
                )}
                <div>
                  {selected.controls.steer && (
                    <button
                      type="button"
                      className="primary"
                      disabled={!message.trim()}
                      onClick={() =>
                        void onSubagentAction({
                          action: "steer",
                          id: selected.id,
                          message: message.trim(),
                        }).then((accepted) => accepted && setMessage(""))
                      }
                    >
                      Send message
                    </button>
                  )}
                  {selected.controls.cancel && (
                    <button
                      type="button"
                      className="danger-action"
                      onClick={() =>
                        void onSubagentAction({
                          action: "cancel",
                          id: selected.id,
                        })
                      }
                    >
                      Cancel subagent
                    </button>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
