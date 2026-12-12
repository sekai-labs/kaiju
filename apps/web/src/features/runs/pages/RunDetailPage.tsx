import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { Annotation, RunDetail, SloResult, StepRow, TimelinePoint, Verdict } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import { EChart } from "../../../shared/components/EChart";
import { EndpointTable } from "../components/EndpointTable";
import { ComparisonPanel } from "../components/ComparisonPanel";
import { TopOffenders } from "../components/TopOffenders";
import { AnnotationsPanel } from "../components/AnnotationsPanel";
import { ExportDialog } from "../../exports/components/ExportDialog";
import { ApprovalBadge, GeneratorBadge, StatusBadge, VerdictBadge } from "../../../shared/components/StatusBadges";
import { Badge, Button, EmptyState, FormError, LoadingBlock, Modal, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import {
  buildAgentResourcesOption,
  buildErrorsOption,
  buildLatencyTimelineOption,
  buildThroughputVuOption,
} from "../../../shared/lib/charts";
import {
  classNames,
  formatDateTime,
  formatDecimal,
  formatDuration,
  formatInt,
  formatMs,
  formatPercent,
  formatTime,
  runDuration,
  shortId,
} from "../../../shared/lib/format";
import { plannedTargetRps } from "../../plans/services/plan";
import { countRangeErrors, selectTimelineRange, type TimelineRange } from "../services/timeline";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

interface RunBundle {
  detail: RunDetail;
  timeline: TimelinePoint[];
  steps: StepRow[];
}

export function RunDetailPage() {
  const { runId = "" } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const bundle = useResource<RunBundle>(async (signal) => {
    const [detail, timeline, steps] = await Promise.all([
      api.getRun(runId, signal),
      api.getTimeline(runId, undefined, signal),
      api.getSteps(runId, signal),
    ]);
    return { detail, timeline: timeline.items, steps: steps.items };
  }, [runId]);
  const errors = useResource((signal) => api.getErrors(runId, { limit: 500 }, signal), [runId]);
  const logs = useResource((signal) => api.getRunLogs(runId, 500, signal), [runId]);
  const agentSamples = useResource((signal) => api.getAgentSamples(runId, 200, signal), [runId]);

  const [range, setRange] = useState<TimelineRange | null>(null);
  const [chartReset, setChartReset] = useState(0);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<unknown>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approvalError, setApprovalError] = useState<unknown>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [liveAt, setLiveAt] = useState<string | null>(null);
  const [liveDisconnected, setLiveDisconnected] = useState(false);
  const setBundle = bundle.setData;
  const streamAbort = useRef<AbortController | null>(null);

  const data = bundle.data;
  const timeline = data?.timeline ?? [];
  const run = data?.detail.run;
  const shards = run?.shards ?? [];
  const summary =
    data?.detail.summary && data.detail.summary.overall.requests > 0 ? data.detail.summary : null;
  const comparison = data?.detail.comparison ?? null;
  const steps = data?.steps ?? [];

  useEffect(() => {
    if (data) setAnnotations(data.detail.annotations);
  }, [data]);

  const runStatus = data?.detail.run.status;
  const isRunActive = Boolean(runStatus && runStatus !== "completed" && runStatus !== "failed" && runStatus !== "cancelled");

  useEffect(() => {
    if (!runId || !isRunActive) return;
    const controller = new AbortController();
    streamAbort.current?.abort();
    streamAbort.current = controller;
    let cancelled = false;
    let attempt = 0;

    const connect = async () => {
      while (!cancelled && !controller.signal.aborted) {
        try {
          await api.streamRun(
            runId,
            (snapshot) => {
              setLiveAt(snapshot.serverTime);
              setLiveDisconnected(false);
              setBundle((previous) => {
                if (!previous) return previous;
                const summary = snapshot.summary ?? previous.detail.summary;
                const steps = summary
                  ? Object.entries(summary.steps)
                      .map(([stepId, step]) => ({ ...step, stepId }))
                      .sort((a, b) => b.requests - a.requests)
                  : previous.steps;
                return {
                  detail: {
                    ...previous.detail,
                    run: {
                      ...previous.detail.run,
                      status: snapshot.status,
                      verdict: snapshot.verdict,
                      cancelRequested: snapshot.cancelRequested,
                    },
                    summary,
                  },
                  timeline: snapshot.points,
                  steps,
                };
              });
            },
            controller.signal,
          );
          return;
        } catch (cause: unknown) {
          if (cancelled || controller.signal.aborted) return;
          if (cause instanceof DOMException && cause.name === "AbortError") return;
          attempt += 1;
          setLiveDisconnected(true);
          if (attempt >= 6) return;
          await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** attempt)));
        }
      }
    };
    void connect();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [runId, isRunActive, setBundle]);

  const throughputVuOption = useMemo(() => buildThroughputVuOption(timeline), [timeline]);
  const errorsOption = useMemo(() => buildErrorsOption(timeline), [timeline]);
  const latencyOption = useMemo(() => buildLatencyTimelineOption(timeline), [timeline]);
  const agentResourceOption = useMemo(
    () => buildAgentResourcesOption(agentSamples.data?.items ?? []),
    [agentSamples.data?.items],
  );
  const activeRange = range && !range.full ? range : null;
  const rangeErrorCount = activeRange ? countRangeErrors(errors.data?.items ?? [], activeRange) : 0;
  const rangeLabel = activeRange?.from && activeRange.to
    ? `${formatTime(activeRange.from)} – ${formatTime(activeRange.to)}`
    : null;

  function handleRangeChange(next: { start: number; end: number } | null) {
    if (!next || timeline.length === 0) {
      setRange(null);
      return;
    }
    setRange(selectTimelineRange(timeline, next.start, next.end));
  }

  function clearRange() {
    setRange(null);
    setChartReset((value) => value + 1);
  }

  async function stopRun() {
    setStopping(true);
    setStopError(null);
    try {
      await api.stopRun(runId);
      setStopOpen(false);
      bundle.reload();
    } catch (cause) {
      setStopError(cause);
    } finally {
      setStopping(false);
    }
  }

  async function deleteRun() {
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteRun(runId);
      setDeleteOpen(false);
      navigate("/runs");
    } catch (cause) {
      setDeleteError(cause);
    } finally {
      setDeleting(false);
    }
  }

  async function approveRun() {
    setApproving(true);
    setApprovalError(null);
    try {
      await api.approveRun(runId);
      bundle.reload();
    } catch (cause) {
      setApprovalError(cause);
    } finally {
      setApproving(false);
    }
  }

  async function rejectRun() {
    setApproving(true);
    setApprovalError(null);
    try {
      await api.rejectRun(runId);
      setRejectOpen(false);
      bundle.reload();
    } catch (cause) {
      setApprovalError(cause);
    } finally {
      setApproving(false);
    }
  }

  if (bundle.error !== null && !data) {
    return (
      <div className="page">
        <PageHeader eyebrow="Run" title={`Run ${shortId(runId)}`} />
        <ErrorState error={bundle.error} onRetry={bundle.reload} />
      </div>
    );
  }

  if (!data || !run) {
    return (
      <div className="page">
        <PageHeader eyebrow="Run" title={`Run ${shortId(runId)}`} />
        <LoadingBlock rows={10} />
      </div>
    );
  }

  const active = run.status === "queued" || run.status === "running";
  const duration = runDuration(run) ?? summary?.durationSeconds ?? null;
  const targetRps = plannedTargetRps(run.plan);
  const achievedRps = summary?.overall.rps ?? run.achievedRps ?? null;
  const targetRatio = targetRps && achievedRps !== null && targetRps > 0 ? achievedRps / targetRps : null;
  const overall = summary?.overall;

  return (
    <div className="page run-detail">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/runs">Runs</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page" className="mono">{shortId(run.id)}</span>
      </nav>

      <PageHeader
        eyebrow={`Run · ${run.mode}`}
        title={
          <span className="run-title">
            {run.planName ?? run.plan?.name ?? "Run"}
            <span className="run-title-id mono">#{shortId(run.id)}</span>
          </span>
        }
        meta={
          <>
            <StatusBadge status={run.status} />
            {active && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                </span>
                Live
                {liveAt && <span className="font-mono opacity-70">{formatTime(liveAt)}</span>}
              </span>
            )}
            {active && liveDisconnected && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                Reconnecting…
              </span>
            )}
            <VerdictBadge verdict={summary?.verdict.status ?? run.verdict} />
            <ApprovalBadge required={run.approvalRequired} />
            {!active && <GeneratorBadge limited={run.generatorLimited || Boolean(summary?.generatorLimited)} />}
            {run.planId && (
              <Link to={`/plans/${run.planId}`} className="meta-link">
                {run.planName ?? "plan"} <span className="mono">v{run.planVersion ?? "?"}</span>
              </Link>
            )}
            <span className="muted">{run.environmentName ?? "no environment"}</span>
            <span className="muted mono">{formatDateTime(run.startedAt ?? run.createdAt)}</span>
            {duration !== null && <span className="muted">duration {formatDuration(duration)}</span>}
          </>
        }
        actions={
          <>
            <Link to="/runs" className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>Runs</span>
            </Link>
            <Button
              variant="ghost"
              icon={<Icon name="refresh" size={14} />}
              onClick={() => { bundle.reload(); errors.reload(); }}
            >
              Refresh
            </Button>
            <Button
              variant="default"
              icon={<Icon name="download" size={14} />}
              onClick={() => setExportOpen(true)}
              disabled={!["completed", "failed", "cancelled"].includes(run.status)}
            >
              Export
            </Button>
            {run.approvalRequired && user?.role === "admin" && (
              <>
                <Button variant="primary" loading={approving} icon={<Icon name="check" size={14} />} onClick={approveRun}>
                  Approve
                </Button>
                <Button variant="danger" disabled={approving} icon={<Icon name="x" size={14} />} onClick={() => setRejectOpen(true)}>
                  Reject
                </Button>
              </>
            )}
            {active && (
              <Button variant="danger" icon={<Icon name="stop" size={14} />} onClick={() => setStopOpen(true)}>
                Stop run
              </Button>
            )}
            {user?.role === "admin" && run.status !== "running" && (
              <Button variant="ghost" icon={<Icon name="trash" size={14} />} onClick={() => setDeleteOpen(true)}>
                Delete
              </Button>
            )}
          </>
        }
      />

      {run.approvalRequired && (
        <div className="notice notice-warn" role="status">
          <Icon name="alert" size={16} />
          <div className="notice-body">
            <strong>This run is awaiting approval</strong>
            <p>
              Its VU/RPS profile exceeds the project approval threshold. {user?.role === "admin"
                ? "Approve to queue it for an agent, or reject to cancel it."
                : "An admin must approve it before an agent can claim it."}
            </p>
            {run.approvalRequired && user?.role === "admin" && (
              <div className="form-actions">
                <Button size="sm" variant="primary" loading={approving} onClick={approveRun} icon={<Icon name="check" size={13} />}>
                  Approve run
                </Button>
                <Button size="sm" variant="danger" disabled={approving} onClick={() => setRejectOpen(true)} icon={<Icon name="x" size={13} />}>
                  Reject run
                </Button>
              </div>
            )}
            {approvalError !== null && <FormError>{errorMessage(approvalError)}</FormError>}
          </div>
        </div>
      )}

      {(run.error || run.abortReason) && (
        <div className="notice notice-bad" role="alert">
          <Icon name="alert" size={16} />
          <div className="notice-body">
            {run.error && <><strong>Run error</strong><p className="mono">{run.error}</p></>}
            {run.abortReason && <><strong>Aborted</strong><p>{run.abortReason}</p></>}
          </div>
        </div>
      )}

      <VerdictBanner
        verdict={summary?.verdict ?? null}
        fallback={run.verdict}
        hasSummary={Boolean(summary)}
        runStatus={run.status}
      />

      {run.capacityPlan?.adjusted && (
        <div className="notice notice-info">
          <Icon name="agents" size={16} />
          <div className="notice-body">
            <strong>Load auto-adjusted to agent capacity</strong>
            <p>
              Scaled from {formatInt(run.capacityPlan.requested.vus)} VUs
              {run.capacityPlan.requested.rps !== null ? ` (${formatInt(run.capacityPlan.requested.rps)} RPS)` : ""} to{" "}
              {formatInt(run.capacityPlan.recommended.vus)} VUs
              {run.capacityPlan.recommended.rps !== null ? ` (${formatInt(run.capacityPlan.recommended.rps)} RPS)` : ""} across{" "}
              {run.capacityPlan.allocations.length} agent(s).
            </p>
          </div>
        </div>
      )}

      {!active && (summary?.generatorLimited || run.generatorLimited) && (
        <div className="notice notice-warn">
          <Icon name="alert" size={16} />
          <div className="notice-body">
            <strong>Generator-limited run</strong>
            <p>The load generator could not sustain the requested load. Throughput and latency may understate target capacity.</p>
            {summary?.generatorEvidence && summary.generatorEvidence.length > 0 && (
              <ul className="tight-list">
                {summary.generatorEvidence.map((item) => <li key={item}>{item}</li>)}
              </ul>
            )}
          </div>
        </div>
      )}

      {!summary && (
        <div className="notice notice-info">
          <Icon name="clock" size={16} />
          <div className="notice-body">
            <strong>{active ? "Run in progress" : "Summary not computed"}</strong>
            <p>{active ? "Waiting for the first metric window. KPIs update every 2 seconds while the run is active." : "The API has not stored a summary for this run yet. Refresh after the agent reports completion."}</p>
          </div>
        </div>
      )}

      <section className="kpi-grid" aria-label="Run KPIs">
        <KpiTile
          label="Requests"
          value={overall ? formatInt(overall.requests) : "—"}
          sub={overall ? <>{formatInt(overall.failures)} failed · {formatInt(overall.timeouts)} timeouts · {formatInt(overall.iterations)} iterations</> : "awaiting summary"}
        />
        <KpiTile
          label="Throughput"
          value={achievedRps !== null ? `${formatDecimal(achievedRps, 1)} req/s` : "—"}
          tone={targetRatio !== null && targetRatio < 0.9 ? "warn" : undefined}
          sub={
            targetRps !== null ? (
              <>
                arrival target {formatDecimal(targetRps, 1)}/s
                {targetRatio !== null && <span className={classNames("kpi-ratio", targetRatio < 0.9 ? "text-warn" : "text-good")}> · {formatPercent(targetRatio, 0)}</span>}
              </>
            ) : (
              "no arrival-rate target in plan"
            )
          }
          meter={targetRatio !== null ? Math.min(1, targetRatio) : undefined}
        />
        <KpiTile
          label="Error rate"
          value={overall ? formatPercent(overall.errorRate) : "—"}
          tone={overall ? (overall.errorRate > 0.02 ? "bad" : overall.errorRate > 0.005 ? "warn" : "good") : undefined}
          sub={overall ? <>timeouts {formatPercent(overall.timeoutRate)} · {formatInt(overall.failures)} failures</> : "awaiting summary"}
        />
        <KpiTile
          label="Latency"
          value={overall ? formatMs(overall.p95) : "—"}
          valueSuffix="p95"
          sub={overall ? <>p50 {formatMs(overall.p50)} · p99 {formatMs(overall.p99)} · avg {formatMs(overall.avg)}</> : "awaiting summary"}
          tone={overall?.p95 && overall.p95 > (summary?.requestTimeoutMs ?? Infinity) * 0.8 ? "bad" : undefined}
        />
        <KpiTile
          label="Dropped iterations"
          value={overall ? formatInt(overall.dropped) : "—"}
          tone={overall && overall.dropped > 0 ? "warn" : undefined}
          sub={overall ? (overall.dropped > 0 ? "iterations could not start in time" : "no dropped iterations") : "awaiting summary"}
        />
        <KpiTile
          label="Generator health"
          value={active ? "—" : summary?.generatorLimited || run.generatorLimited ? "Limited" : summary ? "Healthy" : "—"}
          tone={!active && (summary?.generatorLimited || run.generatorLimited) ? "warn" : undefined}
          sub={
            active
              ? "available after the run finishes"
              : summary?.generatorEvidence?.length
                ? `${summary.generatorEvidence.length} evidence line${summary.generatorEvidence.length === 1 ? "" : "s"}`
                : "no throttling evidence"
          }
        />
      </section>

      <div className="run-layout">
        <div className="run-main">
          <Panel
            title="Throughput & Virtual Users"
            subtitle="Requests/s (left) and active VUs (right). Drag or zoom to scope error samples below."
            actions={
              activeRange ? (
                <Button size="sm" variant="ghost" icon={<Icon name="x" size={13} />} onClick={clearRange}>
                  Reset zoom
                </Button>
              ) : undefined
            }
            bodyClassName="chart-panel-body"
          >
            {timeline.length === 0 ? (
              <EmptyState
                title="No timeline points"
                description={active ? "Metric windows have not arrived yet. Refresh while the run executes." : "The run recorded no test-phase metric windows."}
              />
            ) : (
              <>
                <EChart
                  option={throughputVuOption}
                  height={280}
                  resetKey={chartReset}
                  ariaLabel="Run throughput and virtual users"
                  onRangeChange={handleRangeChange}
                />
                <div className="chart-foot">
                  <span className="mono">{timeline.length} buckets</span>
                  {range ? (
                    <span className="mono">
                      range {formatTime(range.points[0]?.ts ?? timeline[0].ts)} – {formatTime(range.points[range.points.length - 1]?.ts ?? timeline[0].ts)}
                      {" · "}{formatInt(range.points.reduce((sum, point) => sum + point.requests, 0))} requests
                      {range.full ? " · full run" : ""}
                    </span>
                  ) : (
                    <span className="text-slate-400">full run — no range selected</span>
                  )}
                  {activeRange && <span className="text-slate-400">Range scopes the error-sample count below; KPIs and endpoint aggregates stay run-wide.</span>}
                </div>
              </>
            )}
          </Panel>

          {timeline.length > 0 && (
            <div className="run-charts-grid">
              <Panel
                title="Errors & Timeouts"
                subtitle="Error rate (%) alongside failures, timeouts, and dropped iterations."
                bodyClassName="chart-panel-body"
              >
                <EChart
                  option={errorsOption}
                  height={240}
                  resetKey={chartReset}
                  ariaLabel="Run errors, timeouts, and error rate"
                />
              </Panel>
              <Panel
                title="Latency Percentiles"
                subtitle="Response time p50, p95, and p99 (ms) over the run."
                bodyClassName="chart-panel-body"
              >
                <EChart
                  option={latencyOption}
                  height={240}
                  resetKey={chartReset}
                  ariaLabel="Run latency percentiles"
                />
              </Panel>
            </div>
          )}

          {((agentSamples.data?.items.length ?? 0) > 0 || run.agentId || shards.length > 0) && (
            <Panel
              title="Agent Resource Telemetry"
              subtitle="Live CPU (%) and Memory (MB) across participating agents. Click an agent to inspect its full process and network details."
              bodyClassName="chart-panel-body"
            >
              {(run.agentId || shards.some((s) => s.agentId)) && (
                <div className="agent-chip-row">
                  {shards.length > 0 ? (
                    shards.map((shard) =>
                      shard.agentId ? (
                        <Link key={shard.id} to={`/agents/${shard.agentId}`} className="agent-chip">
                          <span className="cell-strong">{shard.agentName ?? shortId(shard.agentId)}</span>
                          <span className="mono muted">{shard.executionSegment ?? `${shard.shardIndex + 1}/${shard.shardCount}`}</span>
                          <StatusBadge status={shard.status} />
                        </Link>
                      ) : (
                        <span key={shard.id} className="agent-chip agent-chip-muted">
                          <span>Unassigned shard {shard.shardIndex + 1}/{shard.shardCount}</span>
                          <StatusBadge status={shard.status} />
                        </span>
                      ),
                    )
                  ) : run.agentId ? (
                    <Link to={`/agents/${run.agentId}`} className="agent-chip">
                      <span className="cell-strong">{run.agentName ?? shortId(run.agentId)}</span>
                      <StatusBadge status={run.status} />
                    </Link>
                  ) : null}
                </div>
              )}
              {(agentSamples.data?.items.length ?? 0) > 0 ? (
                <EChart
                  option={agentResourceOption}
                  height={230}
                  ariaLabel="Participating agents CPU and memory usage"
                />
              ) : (
                <p className="muted" style={{ padding: "8px 0" }}>
                  {active ? "Waiting for agent CPU and memory samples…" : "No agent resource samples recorded for this run."}
                </p>
              )}
            </Panel>
          )}

          <Panel
            title="Endpoints"
            subtitle="Step-level aggregates from the computed summary. Open a row for histograms, timing and error samples."
            bodyClassName="endpoint-panel-body"
          >
            <EndpointTable
              runId={runId}
              plan={run.plan}
              steps={steps}
              rangeActive={Boolean(activeRange)}
              rangeLabel={rangeLabel}
              rangeErrorCount={rangeErrorCount}
              onClearRange={clearRange}
            />
          </Panel>
        </div>

        <aside className="run-side" aria-label="Run context">
          <TopOffenders steps={steps} plan={run.plan} />
          <Panel title="Run context">
            <dl className="fact-list">
              <Fact label="Status" value={<StatusBadge status={run.status} />} />
              <Fact label="Started" value={formatDateTime(run.startedAt)} />
              <Fact label="Ended" value={formatDateTime(run.endedAt)} />
              <Fact label="Duration" value={duration !== null ? formatDuration(duration) : "—"} />
              <Fact label="Timeout" value={formatDuration(run.timeoutSeconds)} />
              <Fact label="Warmup" value={formatDuration(run.warmupSeconds)} />
              <Fact label="Request timeout" value={summary ? formatMs(summary.requestTimeoutMs) : "—"} />
              <Fact label="Environment" value={run.environmentName ?? "none"} />
              <Fact
                label="Agent"
                value={
                  run.agentId ? (
                    <Link to={`/agents/${run.agentId}`} className="run-link">
                      {run.agentName ?? shortId(run.agentId)}
                    </Link>
                  ) : (
                    run.agentName ?? (shards.length > 1 ? `${shards.length} shards` : "unassigned")
                  )
                }
              />
              <Fact label="k6" value={<span className="mono">{run.k6Version ?? "—"}</span>} />
              <Fact label="Build" value={<span className="mono">{run.buildSha ?? "—"}</span>} />
              <Fact label="Plan version" value={<span className="mono">v{run.planVersion ?? "?"}</span>} />
              <Fact label="Created" value={formatDateTime(run.createdAt)} />
            </dl>
          </Panel>
          {shards.length > 1 && (
            <Panel title="Agent shards" subtitle="One k6 execution segment per shard; all metrics merge into this run.">
              <ul className="group-list">
                {shards.map((shard) => (
                  <li key={shard.id}>
                    <div className="group-head">
                      <span className="cell-strong mono">
                        {shard.shardIndex + 1}/{shard.shardCount}
                      </span>
                      <StatusBadge status={shard.status} />
                    </div>
                    <div className="group-meta mono">
                      {shard.agentId ? (
                        <Link to={`/agents/${shard.agentId}`} className="run-link">
                          {shard.agentName ?? shortId(shard.agentId)}
                        </Link>
                      ) : (
                        <span>{shard.agentName ?? "unassigned"}</span>
                      )}
                      <span>{shard.executionSegment ?? "—"}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          <Panel title="Groups">
            {summary && Object.keys(summary.groups).length > 0 ? (
              <ul className="group-list">
                {Object.entries(summary.groups).map(([groupId, group]) => (
                  <li key={groupId}>
                    <div className="group-head">
                      <span className="cell-strong">{groupId}</span>
                      <span className="mono muted">{formatDecimal(group.rps, 1)}/s</span>
                    </div>
                    <div className="group-meta mono">
                      <span>{formatInt(group.requests)} req</span>
                      <span>{formatMs(group.p95)} p95</span>
                      <span className={group.errorRate > 0.02 ? "text-bad" : ""}>{formatPercent(group.errorRate)} err</span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No group summaries.</p>
            )}
          </Panel>
        </aside>
      </div>

      <ComparisonPanel comparison={comparison} planId={run.planId} runId={run.id} onPinned={bundle.reload} />

      <AnnotationsPanel
        runId={run.id}
        annotations={annotations}
        defaultTs={run.startedAt}
        onAdded={(annotation) => setAnnotations((current) => [...current, annotation])}
      />

      {(logs.data?.items.length ?? 0) > 0 && (
        <Panel title={`Execution logs (${logs.data!.items.length})`}>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Level</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {logs.data!.items.slice(-100).map((entry, index) => (
                  <tr key={`${entry.ts}-${index}`}>
                    <td className="mono">{formatTime(entry.ts)}</td>
                    <td><Badge tone={entry.level === "error" ? "bad" : entry.level === "warn" ? "warn" : "neutral"}>{entry.level}</Badge></td>
                    <td className="mono">{entry.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <ExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        scope={{ type: "run", runIds: [run.id] }}
        title="Export run"
      />

      <Modal
        open={rejectOpen}
        onClose={() => setRejectOpen(false)}
        title="Reject this run?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRejectOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={approving} onClick={rejectRun} icon={<Icon name="x" size={14} />}>
              Reject run
            </Button>
          </>
        }
      >
        <p>Rejecting cancels the pending run before it is dispatched. It cannot be approved afterwards.</p>
        {approvalError !== null && <FormError>{errorMessage(approvalError)}</FormError>}
      </Modal>

      <Modal
        open={stopOpen}
        onClose={() => setStopOpen(false)}
        title="Stop this run?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setStopOpen(false)}>Keep running</Button>
            <Button variant="danger" loading={stopping} onClick={stopRun} icon={<Icon name="stop" size={14} />}>
              Stop run
            </Button>
          </>
        }
      >
        <p>
          Stopping is cooperative: the agent finishes its current iteration and the run is marked cancelled.
          Recorded metrics stay available.
        </p>
        {stopError !== null && <FormError>{errorMessage(stopError)}</FormError>}
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`Delete run ${shortId(run.id)}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={deleting} onClick={deleteRun} icon={<Icon name="trash" size={14} />}>
              Delete run
            </Button>
          </>
        }
      >
        <p>
          Deleting removes this run and all of its recorded metrics, logs, and error samples. This cannot be undone.
        </p>
        {deleteError !== null && <FormError>{errorMessage(deleteError)}</FormError>}
      </Modal>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function KpiTile({
  label,
  value,
  valueSuffix,
  sub,
  tone,
  meter,
}: {
  label: string;
  value: string;
  valueSuffix?: string;
  sub: React.ReactNode;
  tone?: "good" | "warn" | "bad";
  meter?: number;
}) {
  return (
    <div className={classNames("kpi", tone && `kpi-${tone}`)}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value mono">
        {value}
        {valueSuffix && <span className="kpi-suffix">{valueSuffix}</span>}
      </div>
      {meter !== undefined && (
        <div className="kpi-meter" role="img" aria-label={`${Math.round(meter * 100)}% of target throughput`}>
          <span style={{ width: `${Math.max(0, Math.min(1, meter)) * 100}%` }} />
        </div>
      )}
      <div className="kpi-sub">{sub}</div>
    </div>
  );
}

function formatSloValue(metric: string, value: number | null): string {
  if (value === null) return "—";
  if (metric === "errorRate" || metric === "timeoutRate") return formatPercent(value);
  if (metric === "rps") return `${formatDecimal(value, 1)}/s`;
  if (metric === "droppedIterations") return formatInt(value);
  return formatMs(value);
}

function VerdictBanner({
  verdict,
  fallback,
  hasSummary,
  runStatus,
}: {
  verdict: Verdict | null;
  fallback: string | null;
  hasSummary: boolean;
  runStatus: string;
}) {
  const status = verdict?.status ?? fallback ?? null;
  const active = runStatus === "pending" || runStatus === "queued" || runStatus === "running";
  if (active) {
    return (
      <section className="verdict-banner verdict-pending" aria-label="Verdict">
        <div className="verdict-head">
          <span className="verdict-glyph" aria-hidden="true">…</span>
          <div>
            <h2>{runStatus === "pending" ? "Summary pending" : "Run in progress"}</h2>
            <p>
              {runStatus === "pending"
                ? "This stage has not started yet."
                : "The verdict is computed when the run completes."}
            </p>
          </div>
        </div>
      </section>
    );
  }
  if (!hasSummary && !status) {
    return (
      <section className="verdict-banner verdict-pending" aria-label="Verdict">
        <div className="verdict-head">
          <span className="verdict-glyph" aria-hidden="true">…</span>
          <div>
            <h2>Summary pending</h2>
            <p>The verdict is computed when the run completes.</p>
          </div>
        </div>
      </section>
    );
  }
  const tone = status === "pass" ? "pass" : status === "fail" ? "fail" : "inconclusive";
  const title = status === "pass" ? "All SLOs satisfied" : status === "fail" ? "SLO breach detected" : "Verdict inconclusive";
  const reasonList = verdict?.reasons ?? [];
  return (
    <section className={classNames("verdict-banner", `verdict-${tone}`)} aria-label="Verdict">
      <div className="verdict-head">
        <VerdictBadge verdict={status} large />
        <div>
          <h2>{title}</h2>
          <p>
            {status === "pass"
              ? "Every configured service-level objective passed for this run."
              : status === "fail"
                ? reasonList.length > 0
                  ? `${reasonList.length} objective${reasonList.length === 1 ? "" : "s"} failed. Review the reasons and offending endpoints below.`
                  : "The run is marked failed, but no SLO reasons were recorded. Check the run logs and shard errors."
                : "The run finished without enough signal to decide. Check the reasons and generator evidence."}
          </p>
        </div>
      </div>
      {reasonList.length > 0 && (
        <ul className="verdict-reasons">
          {reasonList.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>
      )}
      {verdict && verdict.slos.length > 0 && (
        <div className="slo-strip">
          {verdict.slos.map((slo: SloResult) => (
            <span
              key={slo.id}
              className={classNames("slo-chip", slo.passed ? "slo-pass" : "slo-fail")}
              title={slo.note ?? slo.description ?? slo.id}
            >
              <Icon name={slo.passed ? "check" : "x"} size={12} />
              <span className="mono">{slo.id}</span>
              <span className="slo-detail">
                {slo.metric} {slo.op} {formatSloValue(slo.metric, slo.target)} · actual {formatSloValue(slo.metric, slo.actual)}
              </span>
            </span>
          ))}
        </div>
      )}
      {verdict && verdict.slos.length === 0 && <p className="muted">No SLOs configured; verdict derives from run completion and generator state.</p>}
    </section>
  );
}
