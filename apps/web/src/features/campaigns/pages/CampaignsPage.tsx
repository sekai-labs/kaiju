import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../shared/api/client";
import type { CampaignSummary } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, EmptyState, Input, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { DeleteModal } from "../../../shared/components/DeleteModal";
import { useAuth } from "../../../shared/auth/AuthContext";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { formatDateTime, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

function campaignTone(status: string): "good" | "bad" | "info" | "warn" | "neutral" {
  if (status === "completed") return "good";
  if (status === "failed") return "bad";
  if (status === "running" || status === "queued") return "info";
  if (status === "cancelled") return "neutral";
  return "warn";
}

export function CampaignsPage() {
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const [deleting, setDeleting] = useState<CampaignSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const campaigns = useResource(
    (signal) =>
      api.listCampaignsPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const items = campaigns.data?.items ?? [];
  const total = campaigns.data?.total ?? 0;
  const searching = q.length > 0;

  async function removeCampaign() {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteCampaign(deleting.id);
      setDeleting(null);
      campaigns.reload();
    } catch (cause) {
      setDeleteError(cause);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Campaigns"
        eyebrow="Capacity matrix"
        description="Run a plan across a VU/RPS matrix with repeats, probes and capacity analysis. Every cell is a real k6 run."
        actions={
          <Link to="/campaigns/new" className="btn btn-primary btn-md">
            <Icon name="plus" size={14} />
            <span>New campaign</span>
          </Link>
        }
      />

      <div className="filter-bar" role="search" aria-label="Campaign filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search campaigns</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search campaigns…"
            aria-label="Search campaigns"
          />
        </label>
        <div className="filter-spacer" />
        {campaigns.data && (
          <span className="result-count">
            {total} campaign{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {campaigns.error !== null && <ErrorState error={campaigns.error} onRetry={campaigns.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {campaigns.loading && !campaigns.data ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="grid" size={26} />}
            title={searching ? "No campaigns match this search" : "No campaigns yet"}
            description={
              searching
                ? "Try a different campaign name or clear the search to see the full list."
                : "Sweep VU and RPS levels with repeats to find the sustainable capacity of a plan, then inspect the heatmap and variance."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : (
                <Link to="/campaigns/new" className="btn btn-primary btn-md">Create a campaign</Link>
              )
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table campaigns-table">
              <caption className="sr-only">Campaigns</caption>
              <thead>
                <tr>
                  <th scope="col">Campaign</th>
                  <th scope="col">Status</th>
                  <th scope="col">Plan</th>
                  <th scope="col" className="num">VU levels</th>
                  <th scope="col" className="num">RPS levels</th>
                  <th scope="col" className="num">Repeats</th>
                  <th scope="col" className="num">Runs</th>
                  <th scope="col">Created</th>
                  <th scope="col" aria-label="Open" />
                </tr>
              </thead>
              <tbody>
                {items.map((campaign: CampaignSummary) => (
                  <tr key={campaign.id}>
                    <td>
                      <Link to={`/campaigns/${campaign.id}`} className="run-link">{campaign.name}</Link>
                      <span className="cell-sub mono">{shortId(campaign.id)}</span>
                    </td>
                    <td><Badge tone={campaignTone(campaign.status)}>{campaign.status}</Badge></td>
                    <td>{campaign.planName ?? <span className="muted">—</span>}</td>
                    <td className="num mono">{campaign.vuLevels.join(", ") || "—"}</td>
                    <td className="num mono">{campaign.rpsLevels.join(", ") || "—"}</td>
                    <td className="num mono">{campaign.repeats}</td>
                    <td className="num mono">{campaign.completedCount}/{campaign.runCount}</td>
                    <td className="mono">{formatDateTime(campaign.createdAt)}</td>
                    <td className="cell-action">
                      <div className="row-actions">
                        {user?.role === "admin" && (
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Delete campaign ${campaign.name}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(campaign);
                            }}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        )}
                        <Link to={`/campaigns/${campaign.id}`} className="icon-btn" aria-label={`Open campaign ${campaign.name}`}>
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
            loading={campaigns.loading}
            itemLabel="campaigns"
          />
        )}
      </Panel>

      <DeleteModal
        open={deleting !== null}
        title={`Delete ${deleting?.name ?? "campaign"}?`}
        description="This deletes the campaign matrix. Runs already created by it remain as normal runs and are no longer linked to the campaign."
        confirmLabel="Delete campaign"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void removeCampaign()}
      />
    </div>
  );
}
