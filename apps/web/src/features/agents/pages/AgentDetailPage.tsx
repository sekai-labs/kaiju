import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { AgentDetailDto, AgentDto } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, Button, EmptyState, FormError, LoadingBlock, Panel, type BadgeTone } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { formatBytes, formatDateTime, formatDecimal, formatInt, formatRelative, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

function agentTone(status: string): BadgeTone {
  if (status === "online") return "good";
  if (status === "busy") return "info";
  return "neutral";
}

function runTone(status: string): BadgeTone {
  if (status === "running") return "info";
  if (status === "queued" || status === "pending") return "warn";
  if (status === "completed") return "good";
  if (status === "failed") return "bad";
  return "neutral";
}

export function AgentDetailPage() {
  const { agentId = "" } = useParams();
  const { user } = useAuth();
  const detail = useResource((signal) => api.getAgent(agentId, signal), [agentId]);
  const [livePatch, setLivePatch] = useState<AgentDto | null>(null);
  const [updating, setUpdating] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const connect = async () => {
      try {
        await api.streamAgents(
          (items) => {
            const match = items.find((item) => item.id === agentId);
            if (match) setLivePatch(match);
          },
          controller.signal,
        );
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          // Non-fatal: manual refresh and initial load remain available.
        }
      }
    };
    void connect();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [agentId]);

  const agent: AgentDetailDto | null = detail.data
    ? livePatch
      ? { ...detail.data, ...livePatch, recentProcesses: detail.data.recentProcesses }
      : detail.data
    : null;

  async function toggleStatus() {
    if (!agent) return;
    setUpdating(true);
    setActionError(null);
    try {
      const nextStatus = agent.status === "disabled" ? "online" : "disabled";
      await api.updateAgent(agent.id, { status: nextStatus });
      detail.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setUpdating(false);
    }
  }

  async function enableAutoCapacity() {
    if (!agent) return;
    setUpdating(true);
    setActionError(null);
    try {
      await api.updateAgent(agent.id, { capacityMode: "auto" });
      detail.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setUpdating(false);
    }
  }

  if (detail.error !== null && !agent) {
    return (
      <div className="page">
        <PageHeader eyebrow="Agent" title={`Agent ${shortId(agentId)}`} />
        <ErrorState error={detail.error} onRetry={detail.reload} />
      </div>
    );
  }

  if (!agent) {
    return (
      <div className="page">
        <PageHeader eyebrow="Agent" title={`Agent ${shortId(agentId)}`} />
        <LoadingBlock rows={8} />
      </div>
    );
  }

  const cpuPct = agent.cpuPercent !== null && agent.cpuPercent !== undefined
    ? Math.max(0, Math.min(100, agent.cpuPercent))
    : null;
  const memPct =
    agent.memoryTotalBytes && agent.memoryUsedBytes !== null && agent.memoryUsedBytes !== undefined
      ? Math.max(0, Math.min(100, (agent.memoryUsedBytes / agent.memoryTotalBytes) * 100))
      : null;

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/agents">Agents</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page" className="mono">{agent.name}</span>
      </nav>

      <PageHeader
        eyebrow={`Agent · ${agent.region ?? "no region"}`}
        title={
          <span className="run-title">
            <span>{agent.name}</span>
            <Badge tone={agentTone(agent.status)}>{agent.status}</Badge>
            {agent.updateAvailable && (
              <Badge tone="warn">
                Update {agent.latestVersion ? `v${agent.latestVersion}` : "available"}
              </Badge>
            )}
          </span>
        }
        meta={
          <>
            <span className="mono">{agent.id}</span>
            {agent.version && <span className="mono">v{agent.version}</span>}
            <span className="muted">
              heartbeat {agent.lastHeartbeatAt ? formatRelative(agent.lastHeartbeatAt) : "never"}
            </span>
          </>
        }
        actions={
          <>
            <Link to="/agents" className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>All agents</span>
            </Link>
            {user?.role === "admin" && agent.capacityMode === "manual" && (
              <Button variant="default" onClick={enableAutoCapacity} loading={updating}>
                Switch to Auto VUs
              </Button>
            )}
            {user?.role === "admin" && (
              <Button
                variant={agent.status === "disabled" ? "primary" : "default"}
                onClick={toggleStatus}
                loading={updating}
              >
                {agent.status === "disabled" ? "Enable agent" : "Disable agent"}
              </Button>
            )}
            <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={detail.reload} loading={detail.loading}>
              Refresh
            </Button>
          </>
        }
      />

      {actionError !== null && (
        <FormError>
          <strong>Could not update agent</strong>
          <p>{errorMessage(actionError)}</p>
        </FormError>
      )}

      <section className="agent-telemetry-grid" aria-label="Live resource telemetry">
        <Panel title="CPU" subtitle={agent.cpuCores != null ? `${formatDecimal(agent.cpuCores, 2)} effective cores` : "Awaiting heartbeat"}>
          <div className="telemetry-metric">
            <strong className="mono telemetry-value">{cpuPct !== null ? `${formatDecimal(cpuPct, 1)}%` : "—"}</strong>
            <div className="telemetry-bar" aria-hidden="true">
              <div className="telemetry-bar-fill telemetry-bar-cpu" style={{ width: `${cpuPct ?? 0}%` }} />
            </div>
            <span className="cell-sub mono">
              {agent.resourcesUpdatedAt ? `updated ${formatRelative(agent.resourcesUpdatedAt)}` : "no telemetry yet"}
            </span>
          </div>
        </Panel>

        <Panel
          title="Memory (RAM)"
          subtitle={agent.memoryTotalBytes != null ? `Limit ${formatBytes(agent.memoryTotalBytes)}` : "Awaiting heartbeat"}
        >
          <div className="telemetry-metric">
            <strong className="mono telemetry-value">
              {agent.memoryUsedBytes != null ? formatBytes(agent.memoryUsedBytes) : "—"}
              {memPct !== null ? <span className="muted"> ({formatDecimal(memPct, 0)}%)</span> : null}
            </strong>
            <div className="telemetry-bar" aria-hidden="true">
              <div className="telemetry-bar-fill telemetry-bar-mem" style={{ width: `${memPct ?? 0}%` }} />
            </div>
            <span className="cell-sub mono">
              {agent.memoryTotalBytes != null && agent.memoryUsedBytes != null
                ? `${formatBytes(Math.max(0, agent.memoryTotalBytes - agent.memoryUsedBytes))} free`
                : "—"}
            </span>
          </div>
        </Panel>

        <Panel title="Network I/O" subtitle="Interval delta since previous heartbeat">
          <div className="telemetry-metric">
            <div className="telemetry-net-row mono">
              <span>RX</span>
              <strong>{agent.netRxBytes != null ? formatBytes(agent.netRxBytes) : "—"}</strong>
            </div>
            <div className="telemetry-net-row mono">
              <span>TX</span>
              <strong>{agent.netTxBytes != null ? formatBytes(agent.netTxBytes) : "—"}</strong>
            </div>
            <span className="cell-sub mono">host non-loopback interfaces</span>
          </div>
        </Panel>

        <Panel title="VU Capacity" subtitle={agent.capacityMode === "manual" ? "Manual cap override" : "Auto-diagnosed from CPU & RAM"}>
          <div className="telemetry-metric">
            <strong className="mono telemetry-value">{formatInt(agent.maxVus)} VUs</strong>
            <div className="badge-row">
              <Badge tone={agent.capacityMode === "manual" ? "warn" : "info"}>
                {agent.capacityMode ?? "auto"}
              </Badge>
              <Badge tone="good">{formatInt(agent.completedCount)} completed</Badge>
              {agent.failedCount > 0 && <Badge tone="bad">{formatInt(agent.failedCount)} failed</Badge>}
            </div>
            <span className="cell-sub mono">
              {agent.lastHeartbeatAt ? formatDateTime(agent.lastHeartbeatAt) : "never seen"}
            </span>
          </div>
        </Panel>
      </section>

      <Panel
        title="Processes & Run Executions"
        subtitle="Active and recent k6 processes executed on this agent."
        bodyClassName="table-panel-body"
      >
        {agent.recentProcesses.length === 0 ? (
          <EmptyState
            icon={<Icon name="runs" size={24} />}
            title="No processes recorded yet"
            description="When this agent claims a queued run or shard, its execution details and segments appear here."
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Status</th>
                  <th scope="col">Shard / Segment</th>
                  <th scope="col">Started</th>
                  <th scope="col">Ended</th>
                  <th scope="col">Error</th>
                </tr>
              </thead>
              <tbody>
                {agent.recentProcesses.map((proc, index) => (
                  <tr key={`${proc.runId}-${proc.shardIndex ?? "single"}-${index}`}>
                    <td>
                      <Link className="run-link" to={`/runs/${proc.runId}`}>
                        {proc.planName ?? shortId(proc.runId)}
                      </Link>
                      <span className="cell-sub mono">{shortId(proc.runId)}</span>
                    </td>
                    <td>
                      <Badge tone={runTone(proc.status)}>{proc.status}</Badge>
                    </td>
                    <td className="mono">
                      {proc.shardCount && proc.shardIndex !== null
                        ? `${proc.shardIndex + 1}/${proc.shardCount} (${proc.executionSegment ?? "—"})`
                        : "single (full)"}
                    </td>
                    <td>{proc.startedAt ? formatRelative(proc.startedAt) : "—"}</td>
                    <td>{proc.endedAt ? formatRelative(proc.endedAt) : proc.status === "running" ? "active" : "—"}</td>
                    <td className="mono muted">{proc.error ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Labels & Identity">
        <div className="badge-row">
          {Object.keys(agent.labels ?? {}).length === 0 ? (
            <span className="muted">No labels configured.</span>
          ) : (
            Object.entries(agent.labels).map(([key, value]) => (
              <span key={key} className="badge badge-neutral mono">
                {key}={typeof value === "string" ? value : JSON.stringify(value)}
              </span>
            ))
          )}
        </div>
      </Panel>
    </div>
  );
}
