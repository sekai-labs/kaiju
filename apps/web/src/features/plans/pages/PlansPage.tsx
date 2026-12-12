import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../shared/api/client";
import type { PlanSummary } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, EmptyState, Input, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { DeleteModal } from "../../../shared/components/DeleteModal";
import { useAuth } from "../../../shared/auth/AuthContext";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { formatDateTime, shortHash, shortId } from "../../../shared/lib/format";
import { stepCount } from "../services/plan";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

export function PlansPage() {
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const [deleting, setDeleting] = useState<PlanSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const plans = useResource(
    (signal) =>
      api.listPlansPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const items = plans.data?.items ?? [];
  const total = plans.data?.total ?? 0;
  const searching = q.length > 0;

  async function removePlan() {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deletePlan(deleting.id);
      setDeleting(null);
      plans.reload();
    } catch (cause) {
      setDeleteError(cause);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Plans"
        eyebrow="Test specifications"
        description="Immutable plan versions, their scenarios, and the baseline each run is measured against."
        actions={
          <Link to="/plans/new" className="btn btn-primary btn-md">
            <Icon name="plus" size={14} />
            <span>New plan</span>
          </Link>
        }
      />

      <div className="filter-bar" role="search" aria-label="Plan filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search plans</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search plans…"
            aria-label="Search plans"
          />
        </label>
        <div className="filter-spacer" />
        {plans.data && (
          <span className="result-count">
            {total} plan{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {plans.error !== null && <ErrorState error={plans.error} onRetry={plans.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {plans.loading && !plans.data ? (
          <LoadingBlock rows={7} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="plans" size={26} />}
            title={searching ? "No plans match this search" : "No plans in this project"}
            description={
              searching
                ? "Try a different plan name or description, or clear the search to see the full list."
                : "A plan defines groups, executors, steps and SLOs. Create one with the visual editor or paste JSON."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : (
                <Link to="/plans/new" className="btn btn-primary btn-md">
                  <Icon name="plus" size={14} />
                  <span>Create the first plan</span>
                </Link>
              )
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table plans-table">
              <caption className="sr-only">Plans in this project</caption>
              <thead>
                <tr>
                  <th scope="col">Plan</th>
                  <th scope="col">Version</th>
                  <th scope="col" className="num">Groups</th>
                  <th scope="col" className="num">Steps</th>
                  <th scope="col">Baseline</th>
                  <th scope="col">Updated</th>
                  <th scope="col" aria-label="Open" />
                </tr>
              </thead>
              <tbody>
                {items.map((plan: PlanSummary) => (
                  <tr key={plan.id}>
                    <td>
                      <Link to={`/plans/${plan.id}`} className="plan-link">
                        <span className="cell-strong">{plan.name}</span>
                        {plan.description && <span className="cell-sub plan-description">{plan.description}</span>}
                      </Link>
                    </td>
                    <td>
                      <Badge tone="neutral">v{plan.version ?? "?"}</Badge>
                      <span className="cell-sub mono">{shortHash(plan.hash)}</span>
                    </td>
                    <td className="num mono">{plan.plan?.groups.length ?? "—"}</td>
                    <td className="num mono">{plan.plan ? stepCount(plan.plan) : "—"}</td>
                    <td>
                      {plan.pinnedBaselineRunId ? (
                        <Link className="mono link" to={`/runs/${plan.pinnedBaselineRunId}`}>
                          {shortId(plan.pinnedBaselineRunId)}
                        </Link>
                      ) : (
                        <span className="muted">none</span>
                      )}
                    </td>
                    <td className="mono">{formatDateTime(plan.updatedAt)}</td>
                    <td className="cell-action">
                      <div className="row-actions">
                        {user?.role === "admin" && (
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Delete plan ${plan.name}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(plan);
                            }}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        )}
                        <Link to={`/plans/${plan.id}`} className="icon-btn" aria-label={`Open plan ${plan.name}`}>
                          <Icon name="chevronRight" size={15} />
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && (
          <Pagination
            total={total}
            limit={pagination.limit}
            offset={pagination.offset}
            onOffsetChange={pagination.setOffset}
            onLimitChange={pagination.setLimit}
            loading={plans.loading}
            itemLabel="plans"
          />
        )}
      </Panel>
      <p className="page-footnote">
        <Icon name="shield" size={13} /> Saving a changed plan appends an immutable version. Existing runs keep the version they executed.
      </p>

      <DeleteModal
        open={deleting !== null}
        title={`Delete ${deleting?.name ?? "plan"}?`}
        description="This permanently deletes the plan, its versions, every run created from it, and campaigns built on those versions. This cannot be undone."
        confirmLabel="Delete plan"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void removePlan()}
      />
    </div>
  );
}
