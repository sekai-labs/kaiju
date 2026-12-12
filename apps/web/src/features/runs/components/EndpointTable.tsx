import { useMemo, useState } from "react";
import type { PlanJson, StepRow } from "../../../shared/api/types";
import { Icon } from "../../../shared/components/Icon";
import { Sparkline } from "../../../shared/components/Sparkline";
import { EndpointDrawer } from "./EndpointDrawer";
import { EmptyState, Input } from "../../../shared/components/ui";
import { classNames, formatInt, formatMs, formatPercent } from "../../../shared/lib/format";
import { findStepContext } from "../../plans/services/plan";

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
  const [selected, setSelected] = useState<{ step: StepRow; method: string | null; path: string | null; groupName: string | null; feature: string | null } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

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
        context.feature ?? "",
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
          Range selected: endpoint rows remain whole-run aggregates; the range only counts error samples.
        </p>
      )}

      {visible.length === 0 ? (
        <EmptyState
          title={filter ? "No endpoints match" : "No endpoint data"}
          description={
            filter
              ? "Adjust the filter text or clear it."
              : "The run has no aggregated step data yet."
          }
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
                const open = drawerOpen && selected?.step.stepId === step.stepId;
                return (
                  <EndpointRow
                    key={step.stepId}
                    step={step}
                    method={context.step?.method ?? null}
                    path={context.step?.path ?? null}
                    groupName={context.groupName}
                    feature={context.feature}
                    open={open}
                    onToggle={() => {
                      if (drawerOpen && selected?.step.stepId === step.stepId) {
                        setDrawerOpen(false);
                        return;
                      }
                      setSelected({
                        step,
                        method: context.step?.method ?? null,
                        path: context.step?.path ?? null,
                        groupName: context.groupName,
                        feature: context.feature,
                      });
                      setDrawerOpen(true);
                    }}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <EndpointDrawer
        runId={runId}
        open={drawerOpen}
        step={steps.find((candidate) => candidate.stepId === selected?.step.stepId) ?? selected?.step ?? null}
        method={selected?.method ?? null}
        path={selected?.path ?? null}
        groupName={selected?.groupName ?? null}
        feature={selected?.feature ?? null}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}

function EndpointRow({
  step,
  method,
  path,
  groupName,
  feature,
  open,
  onToggle,
}: {
  step: StepRow;
  method: string | null;
  path: string | null;
  groupName: string | null;
  feature: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <tr
      className={classNames(open && "row-open", "cursor-pointer")}
      tabIndex={0}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
        }
      }}
    >
      <td className="cell-endpoint">
        <div className="endpoint-line">
          {method && <span className={classNames("method-tag", `method-${method.toLowerCase()}`)}>{method}</span>}
          <span className="endpoint-path mono">{path ?? step.stepId}</span>
        </div>
        <span className="cell-sub">
          {step.stepId}
          {feature ? ` · ${feature}` : groupName ? ` · ${groupName}` : ""}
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
          aria-label={open ? `Close ${step.stepId} details` : `Open ${step.stepId} details`}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <Icon name="chevronRight" size={15} />
        </button>
      </td>
    </tr>
  );
}
