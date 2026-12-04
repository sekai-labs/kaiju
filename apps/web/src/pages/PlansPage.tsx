import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { PlanSummary } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Badge, EmptyState, LoadingBlock, Panel } from "../components/ui";
import { Icon } from "../components/Icon";
import { formatDateTime, shortHash, shortId } from "../lib/format";
import { stepCount } from "../lib/plan";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";

export function PlansPage() {
  const plans = useResource((signal) => api.listPlans(signal), []);
  const items = plans.data?.items ?? [];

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

      {plans.error !== null && <ErrorState error={plans.error} onRetry={plans.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {plans.loading && !plans.data ? (
          <LoadingBlock rows={7} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="plans" size={26} />}
            title="No plans in this project"
            description="A plan defines groups, executors, steps and SLOs. Create one with the visual editor or paste JSON."
            action={
              <Link to="/plans/new" className="btn btn-primary btn-md">
                <Icon name="plus" size={14} />
                <span>Create the first plan</span>
              </Link>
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
                      <Link to={`/plans/${plan.id}`} className="icon-btn" aria-label={`Open plan ${plan.name}`}>
                        <Icon name="chevronRight" size={15} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="page-footnote">
        <Icon name="shield" size={13} /> Saving a changed plan appends an immutable version. Existing runs keep the version they executed.
      </p>
    </div>
  );
}
