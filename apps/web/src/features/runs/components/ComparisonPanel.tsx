import { useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { ComparisonScope, RunComparison } from "../../../shared/api/types";
import { Badge, Button, EmptyState, FormError, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { VerdictBadge } from "../../../shared/components/StatusBadges";
import { classNames, formatInt, formatMs, formatPercent, formatSignedPercent, shortId } from "../../../shared/lib/format";

const METRIC_LABELS: Record<keyof RunComparison["metrics"], string> = {
  p95: "p95 latency",
  p99: "p99 latency",
  errorRate: "error rate",
  rps: "throughput",
  dropped: "dropped iterations",
};

function metricValue(metric: keyof RunComparison["metrics"], value: number | null): string {
  if (value === null) return "—";
  if (metric === "errorRate") return formatPercent(value);
  if (metric === "rps") return `${value.toFixed(1)}/s`;
  if (metric === "dropped") return formatInt(value);
  return formatMs(value);
}

export function ComparisonPanel({
  comparison,
  planId,
  runId,
  onPinned,
}: {
  comparison: RunComparison | null;
  planId: string | null;
  runId: string;
  onPinned: () => void;
}) {
  const [pinning, setPinning] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function pin() {
    if (!planId) return;
    setPinning(true);
    setError(null);
    try {
      await api.pinBaseline(planId, runId);
      onPinned();
    } catch (cause) {
      setError(cause);
    } finally {
      setPinning(false);
    }
  }

  if (!comparison) {
    return (
      <Panel title="Baseline comparison" subtitle="Deltas against the plan's pinned baseline run.">
        <EmptyState
          title="No baseline comparison"
          description={
            planId
              ? "This plan has no pinned baseline run yet, or the baseline has no computed summary. Pin this completed run to compare future executions against it."
              : "This run is not attached to a plan, so it has no baseline."
          }
          action={
            planId ? (
              <Button variant="default" size="sm" onClick={pin} loading={pinning} icon={<Icon name="shield" size={14} />}>
                Pin this run as baseline
              </Button>
            ) : undefined
          }
        />
        {error !== null && <FormError>{errorMessage(error)}</FormError>}
      </Panel>
    );
  }

  const regressionTotal = Object.values(comparison.metrics).filter((metric) => metric.regression).length;
  const stepRows = [...comparison.steps].sort((a, b) => b.requests - a.requests);

  return (
    <Panel
      title="Baseline comparison"
      subtitle={
        <>
          against <Link to={`/runs/${comparison.baselineRunId}`} className="mono link">{shortId(comparison.baselineRunId)}</Link>
          {comparison.pinned && <Badge tone="info" className="inline-badge">pinned baseline</Badge>}
        </>
      }
      actions={
        regressionTotal > 0 ? (
          <Badge tone="bad">{regressionTotal} metric regression{regressionTotal === 1 ? "" : "s"}</Badge>
        ) : (
          <Badge tone="good">no metric regressions</Badge>
        )
      }
    >
      <div className="comparison-verdicts">
        <div>
          <span className="label">current</span>
          <VerdictBadge verdict={comparison.currentVerdict} />
        </div>
        <Icon name="chevronRight" size={14} className="muted" />
        <div>
          <span className="label">baseline</span>
          <VerdictBadge verdict={comparison.baselineVerdict} />
        </div>
      </div>

      <div className="metric-deltas">
        {(Object.keys(METRIC_LABELS) as Array<keyof RunComparison["metrics"]>).map((key) => {
          const metric: ComparisonScope = comparison.metrics[key];
          return (
            <div key={key} className={classNames("metric-delta", metric.regression && "metric-delta-regressed")}>
              <div className="metric-delta-head">
                <span>{METRIC_LABELS[key]}</span>
                {metric.regression && <Badge tone="bad">regressed</Badge>}
              </div>
              <div className="metric-delta-values">
                <span className="actual mono">{metricValue(key, metric.actual)}</span>
                <span className="delta mono">{formatSignedPercent(metric.deltaPercent)}</span>
              </div>
              <div className="metric-delta-base">
                baseline <span className="mono">{metricValue(key, metric.baseline)}</span>
              </div>
            </div>
          );
        })}
      </div>

      {comparison.regressions.length > 0 && (
        <div className="notice notice-bad">
          <Icon name="alert" size={16} />
          <div className="notice-body">
            <strong>Regressions flagged by the summary comparator</strong>
            <ul className="tight-list">
              {comparison.regressions.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </div>
        </div>
      )}

      {stepRows.length > 0 && (
        <div className="table-scroll">
          <table className="data-table compact-table comparison-steps">
            <caption className="sr-only">Per-step comparison against baseline</caption>
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col" className="num">Requests</th>
                <th scope="col" className="num">p95</th>
                <th scope="col" className="num">p95 Δ</th>
                <th scope="col" className="num">Error</th>
                <th scope="col" className="num">Error Δ</th>
              </tr>
            </thead>
            <tbody>
              {stepRows.map((step) => (
                <tr key={step.stepId}>
                  <td className="mono">{step.stepId}</td>
                  <td className="num mono">{formatInt(step.requests)} <span className="muted">/ {formatInt(step.baselineRequests)}</span></td>
                  <td className="num mono">{formatMs(step.p95.actual)}</td>
                  <td className={classNames("num mono", step.p95.regression && "text-bad")}>
                    {formatSignedPercent(step.p95.deltaPercent)}
                  </td>
                  <td className="num mono">{formatPercent(step.errorRate.actual)}</td>
                  <td className={classNames("num mono", step.errorRate.regression && "text-bad")}>
                    {step.errorRate.baseline === null ? "—" : formatSignedPercent(step.errorRate.deltaPercent)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
