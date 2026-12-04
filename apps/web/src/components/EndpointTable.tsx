import { useMemo, useState } from "react";
import { api } from "../api/client";
import type { ErrorSample, PlanJson, StepRow } from "../api/types";
import { useResource } from "../hooks/useResource";
import { EChart } from "./EChart";
import { Icon } from "./Icon";
import { Sparkline } from "./Sparkline";
import { TimingBars } from "./TimingBars";
import { Button, EmptyState, ErrorNotice, Input, LoadingBlock } from "./ui";
import { buildHistogramOption } from "../lib/charts";
import { classNames, formatInt, formatMs, formatPercent } from "../lib/format";
import { findStepContext } from "../lib/plan";

type SortKey = "stepId" | "requests" | "p95" | "p99" | "errorRate" | "timeouts" | "failures";

function heatLatency(value: number | null): string {
  if (value === null) return "";
  if (value < 200) return "heat good";
  if (value < 500) return "heat warn";
  if (value < 1000) return "heat bad";
  return "heat critical";
}

function heatError(value: number): string {
  if (value <= 0.001) return "heat good";
  if (value <= 0.02) return "heat warn";
  if (value <= 0.05) return "heat bad";
  return "heat critical";
}

function sortValue(step: StepRow, key: SortKey): number | string {
  switch (key) {
    case "stepId":
      return step.stepId;
    case "p95":
      return step.p95 ?? Number.POSITIVE_INFINITY;
    case "p99":
      return step.p99 ?? Number.POSITIVE_INFINITY;
    default:
      return step[key];
  }
}

export function EndpointTable({
  runId,
  plan,
  steps,
  rangeActive,
  rangeLabel,
  rangeErrorCount,
  onClearRange,
}: {
  runId: string;
  plan: PlanJson | null;
  steps: StepRow[];
  rangeActive: boolean;
  rangeLabel: string | null;
  rangeErrorCount: number;
  onClearRange: () => void;
}) {
  const [sortKey, setSortKey] = useState<SortKey>("requests");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  const decorated = useMemo(
    () =>
      steps.map((step) => {
        const context = findStepContext(plan, step.stepId);
        return { step, context };
      }),
    [steps, plan],
  );

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const rows = decorated.filter(({ step, context }) => {
      if (!needle) return true;
      const haystack = [
        step.stepId,
        context.step?.method ?? "",
        context.step?.path ?? "",
        context.groupName ?? "",
        context.blockName ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
    rows.sort((a, b) => {
      const left = sortValue(a.step, sortKey);
      const right = sortValue(b.step, sortKey);
      const direction = sortDir === "asc" ? 1 : -1;
      if (typeof left === "string" || typeof right === "string") {
        return String(left).localeCompare(String(right)) * direction;
      }
      return (left - right) * direction;
    });
    return rows;
  }, [decorated, filter, sortKey, sortDir]);

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((current) => (current === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "stepId" ? "asc" : "desc");
    }
  }

  function ariaSort(key: SortKey): "ascending" | "descending" | "none" {
    if (sortKey !== key) return "none";
    return sortDir === "asc" ? "ascending" : "descending";
  }

  const SortHeader = ({ label, column, numeric, className }: { label: string; column: SortKey; numeric?: boolean; className?: string }) => (
    <th scope="col" aria-sort={ariaSort(column)} className={classNames(numeric && "num", className)}>
      <button type="button" className="sort-btn" onClick={() => toggleSort(column)}>
        {label}
        <Icon name="sort" size={12} className={classNames("sort-icon", sortKey === column && "sort-icon-active")} />
      </button>
    </th>
  );

  return (
    <div className="endpoint-table">
      <div className="table-toolbar">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Filter endpoints</span>
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter by step, method, path…"
            type="search"
          />
        </label>
        <span className="result-count">{visible.length} of {steps.length}</span>
        {rangeActive && (
          <div className="range-chip" role="status">
            <Icon name="clock" size={13} />
            <span>{rangeLabel} · {rangeErrorCount} error sample{rangeErrorCount === 1 ? "" : "s"} in range</span>
            <button type="button" className="icon-btn icon-btn-sm" onClick={onClearRange} aria-label="Clear timeline range filter">
              <Icon name="x" size={12} />
            </button>
          </div>
        )}
      </div>

      {rangeActive && (
        <p className="table-note">
          Range selected: the table is filtered to steps with error samples inside the window. Step aggregates remain whole-run.
        </p>
      )}

      {visible.length === 0 ? (
        <EmptyState
          title={rangeActive ? "No endpoint errors in this range" : filter ? "No endpoints match" : "No endpoint data"}
          description={
            rangeActive
              ? "Widen the timeline selection or clear the range filter to see all endpoints."
              : filter
                ? "Adjust the filter text or clear it."
                : "The run has no aggregated step data yet."
          }
          action={rangeActive ? <Button size="sm" onClick={onClearRange}>Clear range</Button> : undefined}
        />
      ) : (
        <div className="table-scroll">
          <table className="data-table endpoint-rows">
            <caption className="sr-only">Endpoint summary, expandable for histograms and error samples</caption>
            <thead>
              <tr>
                <SortHeader label="Endpoint" column="stepId" />
                <SortHeader label="Requests" column="requests" numeric />
                <SortHeader label="p95" column="p95" numeric />
                <SortHeader label="p99" column="p99" numeric />
                <SortHeader label="Error" column="errorRate" numeric />
                <SortHeader label="Timeouts" column="timeouts" numeric />
                <th scope="col">Latency distribution</th>
                <th scope="col" aria-label="Details" />
              </tr>
            </thead>
            <tbody>
              {visible.map(({ step, context }) => {
                const open = expanded === step.stepId;
                return (
                  <EndpointRow
                    key={step.stepId}
                    runId={runId}
                    step={step}
                    method={context.step?.method ?? null}
                    path={context.step?.path ?? null}
                    groupName={context.groupName}
                    open={open}
                    onToggle={() => setExpanded(open ? null : step.stepId)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function EndpointRow({
  runId,
  step,
  method,
  path,
  groupName,
  open,
  onToggle,
}: {
  runId: string;
  step: StepRow;
  method: string | null;
  path: string | null;
  groupName: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className={classNames(open && "row-open")}>
        <td className="cell-endpoint">
          <div className="endpoint-line">
            {method && <span className={classNames("method-tag", `method-${method.toLowerCase()}`)}>{method}</span>}
            <span className="endpoint-path mono">{path ?? step.stepId}</span>
          </div>
          <span className="cell-sub">
            {step.stepId}
            {groupName ? ` · ${groupName}` : ""}
          </span>
        </td>
        <td className="num mono">{formatInt(step.requests)}</td>
        <td className={classNames("num mono", heatLatency(step.p95))}>{formatMs(step.p95)}</td>
        <td className="num mono">{formatMs(step.p99)}</td>
        <td className={classNames("num mono", heatError(step.errorRate))}>{formatPercent(step.errorRate)}</td>
        <td className="num mono">{formatInt(step.timeouts)}</td>
        <td>
          <Sparkline histogram={step.histogram} label={`${step.stepId} latency distribution`} />
        </td>
        <td className="cell-action">
          <button
            type="button"
            className="icon-btn"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${step.stepId} details`}
            onClick={onToggle}
          >
            <Icon name={open ? "chevronDown" : "chevronRight"} size={15} />
          </button>
        </td>
      </tr>
      {open && (
        <tr className="detail-row">
          <td colSpan={8}>
            <StepDetail runId={runId} step={step} />
          </td>
        </tr>
      )}
    </>
  );
}

function StepDetail({ runId, step }: { runId: string; step: StepRow }) {
  const histogram = useResource((signal) => api.getHistogram(runId, { stepId: step.stepId }, signal), [runId, step.stepId]);
  const errors = useResource((signal) => api.getErrors(runId, { stepId: step.stepId, limit: 25 }, signal), [runId, step.stepId]);
  const option = useMemo(
    () => (histogram.data ? buildHistogramOption(histogram.data.histogram) : null),
    [histogram.data],
  );

  return (
    <div className="step-detail">
      <div className="step-detail-grid">
        <div className="detail-block">
          <h4>Latency histogram</h4>
          {histogram.loading && <LoadingBlock rows={3} compact />}
          {histogram.error !== null && <ErrorNotice error={histogram.error} title="Histogram unavailable" onRetry={histogram.reload} />}
          {histogram.data && option && (
            <>
              <EChart option={option} height={170} ariaLabel={`${step.stepId} latency histogram`} />
              <div className="hist-meta">
                <span>n <b className="mono">{formatInt(histogram.data.count)}</b></span>
                <span>p50 <b className="mono">{formatMs(histogram.data.p50)}</b></span>
                <span>p90 <b className="mono">{formatMs(histogram.data.p90)}</b></span>
                <span>p95 <b className="mono">{formatMs(histogram.data.p95)}</b></span>
                <span>p99 <b className="mono">{formatMs(histogram.data.p99)}</b></span>
                <span>max <b className="mono">{formatMs(histogram.data.max)}</b></span>
              </div>
            </>
          )}
        </div>

        <div className="detail-block">
          <h4>Timing breakdown</h4>
          {histogram.data ? <TimingBars timing={histogram.data.timing} /> : histogram.loading ? <LoadingBlock rows={3} compact /> : null}

          <h4 className="detail-subhead">Status codes</h4>
          {histogram.data && (
            <div className="status-chips">
              {histogram.data.status.length === 0 && <span className="muted">No status samples.</span>}
              {histogram.data.status.map((entry) => (
                <span key={entry.key} className={classNames("status-chip", `status-${entry.category.replace(/\W/g, "")}`)}>
                  <b className="mono">{entry.key}</b>
                  <span>{formatInt(entry.count)}</span>
                  <span className="status-category">{entry.category}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="detail-block detail-errors">
        <div className="detail-errors-head">
          <h4>Error samples</h4>
          <span className="muted">{errors.data?.items.length ?? 0} shown</span>
        </div>
        {errors.loading && <LoadingBlock rows={3} compact />}
        {errors.error !== null && <ErrorNotice error={errors.error} title="Error samples unavailable" onRetry={errors.reload} />}
        {errors.data && errors.data.items.length === 0 && <p className="muted">No error samples for this endpoint.</p>}
        {errors.data && errors.data.items.length > 0 && (
          <div className="table-scroll">
            <table className="data-table compact-table">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Status</th>
                  <th scope="col">Category</th>
                  <th scope="col">Code</th>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Snippet</th>
                </tr>
              </thead>
              <tbody>
                {errors.data.items.map((error: ErrorSample, index: number) => (
                  <tr key={`${error.ts}-${index}`}>
                    <td className="mono">{new Date(error.ts).toLocaleTimeString()}</td>
                    <td className="mono">{error.status || "—"}</td>
                    <td><span className="badge badge-bad">{error.category}</span></td>
                    <td className="mono">{error.errorCode ?? "—"}</td>
                    <td className="mono">{error.endpoint ?? error.stepId ?? "—"}</td>
                    <td><code className="snippet" title={error.snippet}>{error.snippet}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

    </div>
  );
}
