import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { CampaignSummary } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Badge, EmptyState, LoadingBlock, Panel } from "../components/ui";
import { Icon } from "../components/Icon";
import { formatDateTime, shortId } from "../lib/format";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";

function campaignTone(status: string): "good" | "bad" | "info" | "warn" | "neutral" {
  if (status === "completed") return "good";
  if (status === "failed") return "bad";
  if (status === "running" || status === "queued") return "info";
  if (status === "cancelled") return "neutral";
  return "warn";
}

export function CampaignsPage() {
  const campaigns = useResource((signal) => api.listCampaigns(signal), []);
  const items = campaigns.data?.items ?? [];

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
      {campaigns.error !== null && <ErrorState error={campaigns.error} onRetry={campaigns.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {campaigns.loading && items.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="grid" size={26} />}
            title="No campaigns yet"
            description="Sweep VU and RPS levels with repeats to find the sustainable capacity of a plan, then inspect the heatmap and variance."
            action={<Link to="/campaigns/new" className="btn btn-primary btn-md">Create a campaign</Link>}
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
                      <Link to={`/campaigns/${campaign.id}`} className="icon-btn" aria-label={`Open campaign ${campaign.name}`}>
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
