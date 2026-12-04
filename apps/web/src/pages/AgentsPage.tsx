import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { AgentDto } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Badge, Button, EmptyState, LoadingBlock, Panel, type BadgeTone } from "../components/ui";
import { Icon } from "../components/Icon";
import { formatDateTime, formatInt, formatRelative } from "../lib/format";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";

function agentTone(status: string): BadgeTone {
  if (status === "online") return "good";
  if (status === "busy") return "info";
  if (status === "offline") return "neutral";
  return "neutral";
}

function runTone(status: string): BadgeTone {
  if (status === "running") return "info";
  if (status === "queued" || status === "pending") return "warn";
  if (status === "completed") return "good";
  if (status === "failed") return "bad";
  return "neutral";
}

export function AgentsPage() {
  const agents = useResource((signal) => api.listAgents(signal), []);
  const [live, setLive] = useState<AgentDto[] | null>(null);
  const [streamError, setStreamError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api
      .streamAgents((items) => {
        setLive(items);
        setStreamError(false);
      }, controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) setStreamError(true);
      });
    return () => controller.abort();
  }, []);

  const items = live ?? agents.data?.items ?? [];
  const busy = items.filter((agent) => agent.status === "busy").length;
  const online = items.filter((agent) => agent.status !== "offline").length;

  return (
    <div className="page">
      <PageHeader
        title="Agents"
        eyebrow="Execution fleet"
        description="Agents claim queued runs, stream metric windows and report generator health. This view updates live as work is claimed and finished."
        actions={
          <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={agents.reload} loading={agents.loading}>
            Refresh
          </Button>
        }
      />

      {agents.error !== null && <ErrorState error={agents.error} onRetry={agents.reload} />}
      {streamError && (
        <p className="page-footnote">
          <Icon name="alert" size={13} /> Live stream unavailable; use Refresh. The fleet keeps working.
        </p>
      )}

      <div className="agent-stats">
        <div className="agent-stat">
          <span className="label">Registered</span>
          <strong>{formatInt(items.length)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Reporting</span>
          <strong>{formatInt(online)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Working now</span>
          <strong>{formatInt(busy)}</strong>
        </div>
      </div>

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {agents.loading && live === null && items.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="agents" size={26} />}
            title="No agents registered"
            description="Start an agent with its token. It registers, then polls the orchestration API for queued runs and streams status as work completes."
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table agents-table">
              <caption className="sr-only">Registered agents</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col">Current work</th>
                  <th scope="col">Last finished</th>
                  <th scope="col" className="num">Completed</th>
                  <th scope="col" className="num">Failed</th>
                  <th scope="col" className="num">Max VUs</th>
                  <th scope="col">Heartbeat</th>
                  <th scope="col">Labels</th>
                </tr>
              </thead>
              <tbody>
                {items.map((agent: AgentDto) => (
                  <tr key={agent.id}>
                    <td>
                      <span className="cell-strong">{agent.name}</span>
                      <span className="cell-sub mono">
                        {agent.id.slice(0, 8)} · {agent.region ?? "no region"}
                        {agent.version ? ` · ${agent.version}` : ""}
                      </span>
                    </td>
                    <td>
                      <Badge tone={agentTone(agent.status)}>{agent.status}</Badge>
                    </td>
                    <td>
                      {agent.currentRun ? (
                        <div className="agent-run-cell">
                          <Link className="run-link" to={`/runs/${agent.currentRun.id}`}>
                            {agent.currentRun.planName ?? agent.currentRun.id.slice(0, 8)}
                          </Link>
                          <Badge tone={runTone(agent.currentRun.status)}>{agent.currentRun.status}</Badge>
                          <span className="cell-sub mono">
                            {agent.currentRun.startedAt ? `started ${formatRelative(agent.currentRun.startedAt)}` : "claimed"}
                          </span>
                        </div>
                      ) : (
                        <span className="muted">Idle</span>
                      )}
                    </td>
                    <td>
                      {agent.lastRun ? (
                        <div className="agent-run-cell">
                          <Link className="run-link" to={`/runs/${agent.lastRun.id}`}>
                            {agent.lastRun.planName ?? agent.lastRun.id.slice(0, 8)}
                          </Link>
                          <Badge tone={runTone(agent.lastRun.status)}>{agent.lastRun.status}</Badge>
                          <span className="cell-sub mono">
                            {agent.lastRun.endedAt ? formatRelative(agent.lastRun.endedAt) : "—"}
                          </span>
                        </div>
                      ) : (
                        <span className="muted">No finished runs</span>
                      )}
                    </td>
                    <td className="num mono">{formatInt(agent.completedCount)}</td>
                    <td className="num mono">{formatInt(agent.failedCount)}</td>
                    <td className="num mono">{formatInt(agent.maxVus)}</td>
                    <td>
                      <span>{agent.lastHeartbeatAt ? formatRelative(agent.lastHeartbeatAt) : "never"}</span>
                      <span className="cell-sub mono">{agent.lastHeartbeatAt ? formatDateTime(agent.lastHeartbeatAt) : "—"}</span>
                    </td>
                    <td>
                      {Object.keys(agent.labels ?? {}).length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <div className="badge-row">
                          {Object.entries(agent.labels).map(([key, value]) => (
                            <span key={key} className="badge badge-neutral mono" title={JSON.stringify(value)}>
                              {key}={typeof value === "string" ? value : JSON.stringify(value)}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="page-footnote">
        <Icon name="shield" size={13} /> Agent tokens are scoped to agent routes and run ingest; they never hold database credentials.
      </p>
    </div>
  );
}
