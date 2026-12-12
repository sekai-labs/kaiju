import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../shared/api/client";
import type { SuiteDto } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, EmptyState, Input, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { DeleteModal } from "../../../shared/components/DeleteModal";
import { useAuth } from "../../../shared/auth/AuthContext";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { formatDateTime, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

export function SuitesPage() {
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const [deleting, setDeleting] = useState<SuiteDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const suites = useResource(
    (signal) =>
      api.listSuitesPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const items = suites.data?.items ?? [];
  const total = suites.data?.total ?? 0;
  const searching = q.length > 0;

  async function removeSuite() {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteSuite(deleting.id);
      setDeleting(null);
      suites.reload();
    } catch (cause) {
      setDeleteError(cause);
    } finally {
      setDeleteBusy(false);
    }
  }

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

      <div className="filter-bar" role="search" aria-label="Suite filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search suites</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search suites…"
            aria-label="Search suites"
          />
        </label>
        <div className="filter-spacer" />
        {suites.data && (
          <span className="result-count">
            {total} suite{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {suites.error !== null && <ErrorState error={suites.error} onRetry={suites.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {suites.loading && !suites.data ? (
          <LoadingBlock rows={5} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="layers" size={26} />}
            title={searching ? "No suites match this search" : "No suites yet"}
            description={
              searching
                ? "Try a different suite name or clear the search to see the full list."
                : "A suite runs several plan versions in order (or all at once) and tracks each item as a normal run."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : (
                <Link to="/suites/new" className="btn btn-primary btn-md">Create a suite</Link>
              )
            }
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
                      <div className="row-actions">
                        {user?.role === "admin" && (
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Delete suite ${suite.name}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(suite);
                            }}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        )}
                        <Link to={`/suites/${suite.id}`} className="icon-btn" aria-label={`Open suite ${suite.name}`}>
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
            loading={suites.loading}
            itemLabel="suites"
          />
        )}
      </Panel>

      <DeleteModal
        open={deleting !== null}
        title={`Delete ${deleting?.name ?? "suite"}?`}
        description="This deletes the suite and its suite-run history. Runs already executed remain as normal runs but are no longer linked to a suite."
        confirmLabel="Delete suite"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void removeSuite()}
      />
    </div>
  );
}
