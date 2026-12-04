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

export function AgentsPage() {
  const agents = useResource((signal) => api.listAgents(signal), []);
  const items = agents.data?.items ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Agents"
        eyebrow="Execution fleet"
        description="Registered load generators. Agents claim queued runs, stream metric windows and report generator health."
        actions={
          <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={agents.reload} loading={agents.loading}>
            Refresh
          </Button>
        }
      />

      {agents.error !== null && <ErrorState error={agents.error} onRetry={agents.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {agents.loading && items.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="agents" size={26} />}
            title="No agents registered"
            description="Register an agent with a user token (POST /api/agents/register). The returned agent token is shown once and is used for heartbeat, claim and ingest."
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table agents-table">
              <caption className="sr-only">Registered agents</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col">Region</th>
                  <th scope="col" className="num">Max VUs</th>
                  <th scope="col">Version</th>
                  <th scope="col">Last heartbeat</th>
                  <th scope="col">Registered</th>
                  <th scope="col">Labels</th>
                </tr>
              </thead>
              <tbody>
                {items.map((agent: AgentDto) => (
                  <tr key={agent.id}>
                    <td>
                      <span className="cell-strong">{agent.name}</span>
                      <span className="cell-sub mono">{agent.id.slice(0, 8)}</span>
                    </td>
                    <td>
                      <Badge tone={agentTone(agent.status)}>{agent.status}</Badge>
                    </td>
                    <td>{agent.region ?? <span className="muted">—</span>}</td>
                    <td className="num mono">{formatInt(agent.maxVus)}</td>
                    <td className="mono">{agent.version ?? "—"}</td>
                    <td>
                      <span>{agent.lastHeartbeatAt ? formatRelative(agent.lastHeartbeatAt) : "never"}</span>
                      <span className="cell-sub mono">{agent.lastHeartbeatAt ? formatDateTime(agent.lastHeartbeatAt) : "—"}</span>
                    </td>
                    <td className="mono">{formatDateTime(agent.createdAt)}</td>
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
