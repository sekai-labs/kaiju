import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { SuiteDto } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Badge, EmptyState, LoadingBlock, Panel } from "../components/ui";
import { Icon } from "../components/Icon";
import { formatDateTime, shortId } from "../lib/format";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";

export function SuitesPage() {
  const suites = useResource((signal) => api.listSuites(signal), []);
  const items = suites.data?.items ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Suites"
        eyebrow="Ordered test sequences"
        description="Bundle plan versions with environments into a sequential or parallel execution suite."
        actions={
          <Link to="/suites/new" className="btn btn-primary btn-md">
            <Icon name="plus" size={14} />
            <span>New suite</span>
          </Link>
        }
      />
      {suites.error !== null && <ErrorState error={suites.error} onRetry={suites.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {suites.loading && items.length === 0 ? (
          <LoadingBlock rows={5} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="layers" size={26} />}
            title="No suites yet"
            description="A suite runs several plan versions in order (or all at once) and tracks each item as a normal run."
            action={<Link to="/suites/new" className="btn btn-primary btn-md">Create a suite</Link>}
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table suites-table">
              <caption className="sr-only">Suites</caption>
              <thead>
                <tr>
                  <th scope="col">Suite</th>
                  <th scope="col">Mode</th>
                  <th scope="col" className="num">Items</th>
                  <th scope="col">Continue on failure</th>
                  <th scope="col">Updated</th>
                  <th scope="col" aria-label="Open" />
                </tr>
              </thead>
              <tbody>
                {items.map((suite: SuiteDto) => (
                  <tr key={suite.id}>
                    <td>
                      <Link to={`/suites/${suite.id}`} className="run-link">{suite.name}</Link>
                      <span className="cell-sub mono">{shortId(suite.id)}</span>
                    </td>
                    <td><Badge tone={suite.config.mode === "parallel" ? "info" : "neutral"}>{suite.config.mode}</Badge></td>
                    <td className="num mono">{suite.config.items.length}</td>
                    <td>{suite.config.continueOnFailure ? "yes" : "no"}</td>
                    <td className="mono">{formatDateTime(suite.updatedAt)}</td>
                    <td className="cell-action">
                      <Link to={`/suites/${suite.id}`} className="icon-btn" aria-label={`Open suite ${suite.name}`}>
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
    </div>
  );
}
