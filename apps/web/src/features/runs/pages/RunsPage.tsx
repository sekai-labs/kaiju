import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { PlanSummary, RunComparison, RunDto } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import {
  ApprovalBadge,
  BaselineBadge,
  GeneratorBadge,
  RegressionBadge,
  StatusBadge,
  VerdictBadge,
} from "../../../shared/components/StatusBadges";
import { Button, EmptyState, FormError, Input, LoadingBlock, Modal, Panel, Select } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { ExportDialog } from "../../exports/components/ExportDialog";
import { formatDateTime, formatDecimal, formatDuration, runDuration, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

const STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "pending", label: "Awaiting approval" },
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" },
];

function regressionCount(comparison: RunComparison | null): number {
  if (!comparison) return 0;
  const metricRegressions = Object.values(comparison.metrics).filter((metric) => metric.regression).length;
  return Math.max(comparison.regressions.length, metricRegressions);
}

export function RunsPage() {
  const { user } = useAuth();
  const initialPlan = new URLSearchParams(window.location.search).get("planId") ?? "";
  const [plan, setPlan] = useState(initialPlan);
  const [status, setStatus] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q, plan, status]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [exportOpen, setExportOpen] = useState(false);
  const [busyRun, setBusyRun] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [rejecting, setRejecting] = useState<RunDto | null>(null);

  const plans = useResource((signal) => api.listPlans(signal), []);
  const runs = useResource(async (signal) => {
    const page = await api.listRunsPage(
      {
        planId: plan || undefined,
        status: status || undefined,
        q: q || undefined,
        limit: pagination.limit,
        offset: pagination.offset,
      },
      signal,
    );
    const comparisons = new Map<string, RunComparison | null>();
    await Promise.all(
      page.items
        .filter((item) => item.status === "completed")
        .map(async (item) => {
          try {
            comparisons.set(item.id, await api.getComparison(item.id, undefined, signal));
          } catch {
            comparisons.set(item.id, null);
          }
        }),
    );
    return { page, comparisons };
  }, [plan, status, q, pagination.limit, pagination.offset]);

  const pinnedByPlan = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const item of plans.data?.items ?? []) map.set(item.id, item.pinnedBaselineRunId);
    return map;
  }, [plans.data]);

  const sorted = useMemo(() => {
    const items = [...(runs.data?.page.items ?? [])];
    items.sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt));
    return items;
  }, [runs.data]);

  const activeFilters = Boolean(plan || status || q);
  const allSelected = sorted.length > 0 && sorted.every((run) => selected.has(run.id));
  const canApprove = user?.role === "admin";

  function resetFilters() {
    setPlan("");
    setStatus("");
    setSearchInput("");
    setSelected(new Set());
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? new Set(sorted.map((run) => run.id)) : new Set());
  }

  function toggleOne(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function approve(run: RunDto) {
    setBusyRun(run.id);
    setActionError(null);
    try {
      await api.approveRun(run.id);
      runs.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusyRun(null);
    }
  }

  async function reject() {
    if (!rejecting) return;
    setBusyRun(rejecting.id);
    setActionError(null);
    try {
      await api.rejectRun(rejecting.id);
      setRejecting(null);
      runs.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusyRun(null);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Runs"
        eyebrow="Execution history"
        description="Every k6 execution, its verdict, approval state, and how it moved against the plan baseline."
        actions={
          <Link to="/plans" className="btn btn-primary btn-md">
            <Icon name="play" size={14} />
            <span>Launch from a plan</span>
          </Link>
        }
      />

      <div className="filter-bar" role="search" aria-label="Run filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search runs</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search runs…"
            aria-label="Search runs"
          />
        </label>
        <label className="filter-field">
          <span>Plan</span>
          <Select value={plan} onChange={(event) => setPlan(event.target.value)} aria-label="Filter by plan">
            <option value="">All plans</option>
            {(plans.data?.items ?? []).map((item: PlanSummary) => (
              <option key={item.id} value={item.id}>
                {item.name} · v{item.version ?? "?"}
              </option>
            ))}
          </Select>
        </label>
        <label className="filter-field">
          <span>Status</span>
          <Select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
        </label>
        {activeFilters && (
          <Button variant="ghost" size="sm" icon={<Icon name="x" size={13} />} onClick={resetFilters}>
            Clear
          </Button>
        )}
        <div className="filter-spacer" />
        {runs.data && (
          <span className="result-count">
            {runs.data.page.total} run{runs.data.page.total === 1 ? "" : "s"}
            {activeFilters ? " matching" : ""}
          </span>
        )}
        <Button
          variant="default"
          size="sm"
          icon={<Icon name="download" size={14} />}
          disabled={selected.size === 0}
          onClick={() => setExportOpen(true)}
        >
          Export{selected.size > 0 ? ` ${selected.size}` : " selected"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          icon={<Icon name="refresh" size={14} />}
          onClick={() => { runs.reload(); plans.reload(); }}
          aria-label="Refresh runs"
        >
          Refresh
        </Button>
      </div>

      {actionError !== null && (
        <FormError>
          <strong>Approval action failed</strong>
          <p>{errorMessage(actionError)}</p>
        </FormError>
      )}
      {runs.error !== null && <ErrorState error={runs.error} onRetry={runs.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {runs.loading && !runs.data ? (
          <LoadingBlock rows={8} />
        ) : sorted.length === 0 ? (
          <EmptyState
            icon={<Icon name="runs" size={26} />}
            title={activeFilters ? "No runs match these filters" : "No runs yet"}
            description={
              activeFilters
                ? "Clear the plan, status or search filters to see the full execution history."
                : "Open a plan and launch it against an environment to record the first run."
            }
            action={
              activeFilters ? (
                <Button variant="default" onClick={resetFilters}>Clear filters</Button>
              ) : (
                <Link to="/plans" className="btn btn-primary btn-md">Go to plans</Link>
              )
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table runs-table min-w-[1180px]">
              <caption className="sr-only">Runs, newest first</caption>
              <thead>
                <tr>
                  <th scope="col" className="select-cell w-[34px]">
                    <input
                      type="checkbox"
                      className="checkbox"
                      checked={allSelected}
                      onChange={(event) => toggleAll(event.target.checked)}
                      aria-label="Select all runs on this page"
                    />
                  </th>
                  <th scope="col" className="w-[180px]">Run</th>
                  <th scope="col" className="w-[260px]">Plan</th>
                  <th scope="col" className="w-[110px]">Environment</th>
                  <th scope="col" className="w-[128px]">Status / verdict</th>
                  <th scope="col" className="num w-[64px]">RPS</th>
                  <th scope="col" className="w-[190px]">Signals</th>
                  <th scope="col" className="w-[138px]">Baseline</th>
                  <th scope="col" className="num w-[84px]">Duration</th>
                  <th scope="col" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {sorted.map((run: RunDto) => {
                  const comparison = runs.data?.comparisons.get(run.id) ?? null;
                  const pinned = run.planId ? pinnedByPlan.get(run.planId) === run.id : false;
                  const regressions = regressionCount(comparison);
                  const duration = runDuration(run);
                  return (
                    <tr key={run.id} className={selected.has(run.id) ? "row-selected" : undefined}>
                      <td className="select-cell">
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={selected.has(run.id)}
                          onChange={() => toggleOne(run.id)}
                          aria-label={`Select run ${shortId(run.id)}`}
                        />
                      </td>
                      <td className="cell-run">
                        <Link to={`/runs/${run.id}`} className="run-link mono">
                          {shortId(run.id)}
                        </Link>
                        <span className="cell-sub">{formatDateTime(run.startedAt ?? run.createdAt)}</span>
                      </td>
                      <td>
                        <span className="cell-strong block max-w-[260px] truncate" title={run.planName ?? undefined}>
                          {run.planName ?? "—"}
                        </span>
                        <span className="cell-sub">v{run.planVersion ?? "?"} · {shortId(run.planVersionId)}</span>
                      </td>
                      <td>{run.environmentName ?? <span className="muted">none</span>}</td>
                      <td>
                        <div className="flex flex-col items-start gap-1">
                          <StatusBadge status={run.status} />
                          <VerdictBadge verdict={run.verdict} />
                        </div>
                      </td>
                      <td className="num mono">{run.achievedRps === null ? "—" : formatDecimal(run.achievedRps, 1)}</td>
                      <td>
                        <div className="badge-row">
                          <ApprovalBadge required={run.approvalRequired} />
                          <GeneratorBadge limited={run.generatorLimited} />
                          {run.cancelRequested && <span className="badge badge-warn">cancel requested</span>}
                          {run.suiteRunId && <span className="badge badge-info">suite</span>}
                        </div>
                      </td>
                      <td>
                        <div className="badge-row">
                          <BaselineBadge pinned={pinned} />
                          <RegressionBadge count={regressions} />
                          {!pinned && regressions === 0 && run.status === "completed" && (
                            <span className="muted">clean</span>
                          )}
                          {run.status !== "completed" && !run.approvalRequired && <span className="muted">—</span>}
                        </div>
                      </td>
                      <td className="num mono">{duration === null ? "—" : formatDuration(duration)}</td>
                      <td className="cell-action">
                        <div className="row-actions">
                          {run.approvalRequired && canApprove && (
                            <>
                              <button
                                type="button"
                                className="icon-btn"
                                title="Approve and queue run"
                                aria-label={`Approve run ${shortId(run.id)}`}
                                disabled={busyRun === run.id}
                                onClick={() => approve(run)}
                              >
                                <Icon name="check" size={14} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                title="Reject run"
                                aria-label={`Reject run ${shortId(run.id)}`}
                                disabled={busyRun === run.id}
                                onClick={() => setRejecting(run)}
                              >
                                <Icon name="x" size={14} />
                              </button>
                            </>
                          )}
                          <Link to={`/runs/${run.id}`} className="icon-btn" aria-label={`Open run ${shortId(run.id)}`}>
                            <Icon name="chevronRight" size={15} />
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {(runs.data?.page.total ?? 0) > 0 && (
          <Pagination
            total={runs.data?.page.total ?? 0}
            limit={pagination.limit}
            offset={pagination.offset}
            onOffsetChange={pagination.setOffset}
            onLimitChange={pagination.setLimit}
            loading={runs.loading}
            itemLabel="runs"
          />
        )}
      </Panel>

      <ExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        scope={selected.size > 0 ? { type: "runs", runIds: Array.from(selected) } : null}
        title={`Export ${selected.size} run${selected.size === 1 ? "" : "s"}`}
      />

      <Modal
        open={rejecting !== null}
        onClose={() => setRejecting(null)}
        title="Reject this run?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRejecting(null)}>Cancel</Button>
            <Button variant="danger" loading={busyRun === rejecting?.id} onClick={reject} icon={<Icon name="x" size={14} />}>
              Reject run
            </Button>
          </>
        }
      >
        <p>
          Rejecting cancels the pending run with the reason recorded by the API. The run is never dispatched
          to an agent and the originating suite, if any, continues according to its failure policy.
        </p>
        {rejecting && <p className="mono muted">{rejecting.planName ?? "run"} · v{rejecting.planVersion ?? "?"} · {shortId(rejecting.id)}</p>}
        {actionError !== null && <FormError>{errorMessage(actionError)}</FormError>}
      </Modal>
    </div>
  );
}
