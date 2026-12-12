import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { CampaignCell, CampaignRun } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { EChart } from "../../../shared/components/EChart";
import { ExportDialog } from "../../exports/components/ExportDialog";
import { Badge, Button, EmptyState, FormError, LoadingBlock, Modal, Panel, Select } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { StatusBadge, VerdictBadge } from "../../../shared/components/StatusBadges";
import { buildCampaignCapacityOption } from "../../../shared/lib/charts";
import {
  classNames,
  formatDateTime,
  formatDecimal,
  formatInt,
  formatMs,
  formatPercent,
  shortId,
} from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

type HeatMetric = "p95" | "errorRate";

function cellLabel(cell: { vus: number | null; rps: number | null }): string {
  const vu = cell.vus === null ? "—" : String(cell.vus);
  const rps = cell.rps === null ? "—" : String(cell.rps);
  return `VU ${vu} / RPS ${rps}`;
}

function varianceRange(metric: { min: number; max: number } | null, format: (value: number | null) => string): string {
  if (!metric) return "—";
  return `${format(metric.min)}–${format(metric.max)}`;
}

function heatStyle(value: number | null, max: number, metric: HeatMetric): { backgroundColor?: string } {
  if (value === null) return {};
  const ratio = metric === "p95" ? Math.min(1, max > 0 ? value / max : 0) : Math.min(1, value / 0.05);
  const hue = 142 - 142 * ratio;
  return { backgroundColor: `hsla(${hue}, 68%, 42%, ${0.12 + ratio * 0.38})` };
}

function varyTone(cell: CampaignCell): "good" | "bad" | "warn" {
  return cell.verdict === "pass" ? "good" : cell.verdict === "fail" ? "bad" : "warn";
}

export function CampaignDetailPage() {
  const { campaignId = "" } = useParams();
  const campaignRes = useResource((signal) => api.getCampaign(campaignId, signal), [campaignId]);
  const campaign = campaignRes.data;
  const [heatMetric, setHeatMetric] = useState<HeatMetric>("p95");
  const [exportOpen, setExportOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<unknown>(null);

  useEffect(() => {
    if (!campaign || !["queued", "running"].includes(campaign.status)) return;
    const timer = window.setInterval(campaignRes.reload, 5000);
    return () => window.clearInterval(timer);
  }, [campaign?.status, campaignRes.reload]);

  const capacityOption = useMemo(
    () => (campaign ? buildCampaignCapacityOption(campaign) : null),
    [campaign],
  );

  const heatMax = useMemo(() => {
    if (!campaign) return 0;
    const values = campaign.heatmap.cells.flatMap((cell) =>
      campaign.heatmap.steps.map((step) => cell.steps[step]?.[heatMetric] ?? 0),
    );
    return Math.max(0, ...values);
  }, [campaign, heatMetric]);

  const groupedRuns = useMemo(() => {
    if (!campaign) return [];
    const groups = new Map<string, { cell: { vus: number | null; rps: number | null }; runs: CampaignRun[] }>();
    for (const run of campaign.runs) {
      const key = `${run.cell.vus ?? "-"}|${run.cell.rps ?? "-"}`;
      const group = groups.get(key) ?? { cell: run.cell, runs: [] };
      group.runs.push(run);
      groups.set(key, group);
    }
    return Array.from(groups.values()).sort((a, b) => (a.cell.vus ?? -1) - (b.cell.vus ?? -1) || (a.cell.rps ?? -1) - (b.cell.rps ?? -1));
  }, [campaign]);

  async function stopCampaign() {
    setStopping(true);
    setStopError(null);
    try {
      await api.stopCampaign(campaignId);
      setStopOpen(false);
      campaignRes.reload();
    } catch (cause) {
      setStopError(cause);
    } finally {
      setStopping(false);
    }
  }

  if (campaignRes.error !== null && !campaign) {
    return (
      <div className="page">
        <PageHeader eyebrow="Campaign" title={`Campaign ${shortId(campaignId)}`} />
        <ErrorState error={campaignRes.error} onRetry={campaignRes.reload} />
      </div>
    );
  }

  if (!campaign) {
    return (
      <div className="page">
        <PageHeader eyebrow="Campaign" title={`Campaign ${shortId(campaignId)}`} />
        <LoadingBlock rows={10} />
      </div>
    );
  }

  const active = ["queued", "running"].includes(campaign.status);

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/campaigns">Campaigns</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page">{campaign.name}</span>
      </nav>

      <PageHeader
        eyebrow="Campaign · capacity matrix"
        title={campaign.name}
        meta={
          <>
            <StatusBadge status={campaign.status} />
            <span className="muted">{campaign.planName ?? "plan"}</span>
            <span className="muted">{campaign.environmentName ?? "no environment"}</span>
            <span className="muted mono">{formatDateTime(campaign.createdAt)}</span>
            <span className="muted">{campaign.runs.length} runs</span>
          </>
        }
        actions={
          <>
            <Link to="/campaigns" className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>Campaigns</span>
            </Link>
            <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={campaignRes.reload} loading={campaignRes.loading}>
              Refresh
            </Button>
            <Button
              variant="default"
              icon={<Icon name="download" size={14} />}
              onClick={() => setExportOpen(true)}
              disabled={!campaign.runs.some((run) => ["completed", "failed", "cancelled"].includes(run.status))}
            >
              Export
            </Button>
            {active && (
              <Button variant="danger" icon={<Icon name="stop" size={14} />} onClick={() => setStopOpen(true)}>
                Stop campaign
              </Button>
            )}
          </>
        }
      />

      <div className="campaign-stats">
        <div className="stat"><span className="label">Max sustainable</span><strong className="mono">{campaign.capacity.maxSustainableRps === null ? "—" : `${formatDecimal(campaign.capacity.maxSustainableRps, 1)} req/s`}</strong></div>
        <div className="stat"><span className="label">Knee</span><strong className="mono">{campaign.capacity.kneeRps === null ? "—" : `${formatDecimal(campaign.capacity.kneeRps, 1)} req/s`}</strong></div>
        <div className="stat"><span className="label">Probe drift</span><strong className={classNames("mono", campaign.probeDriftPercent !== null && campaign.probeDriftPercent > 5 && "text-warn")}>{campaign.probeDriftPercent === null ? "n/a" : `${campaign.probeDriftPercent.toFixed(1)}%`}</strong></div>
        <div className="stat"><span className="label">Cells</span><strong className="mono">{campaign.cells.length}</strong></div>
        <div className="stat"><span className="label">Matrix</span><strong className="mono">{campaign.vuLevels.length || "—"} VU × {campaign.rpsLevels.length || "—"} RPS × {campaign.repeats}</strong></div>
      </div>

      <Panel
        title="Capacity curve"
        subtitle="Each point is a completed cell: achieved throughput against p95. Colors show verdict; markers show capacity estimates."
        bodyClassName="chart-panel-body"
      >
        {campaign.capacity.points.length === 0 ? (
          <EmptyState
            title="No capacity points yet"
            description={active ? "The curve appears as cells complete. This page polls every 5 seconds." : "No completed runs with summaries in this campaign."}
          />
        ) : (
          <>
            {capacityOption && <EChart option={capacityOption} height={330} ariaLabel="Campaign capacity curve: achieved RPS versus p95 latency by verdict" />}
            <div className="capacity-legend">
              <span><i className="dot dot-pass" /> pass</span>
              <span><i className="dot dot-fail" /> fail</span>
              <span><i className="dot dot-inconclusive" /> inconclusive</span>
            </div>
          </>
        )}
      </Panel>

      <div className="campaign-mid">
        <Panel
          title="Endpoint × cell heatmap"
          subtitle="Median p95 or error rate per step, per cell. Hover for exact values."
          actions={
            <Select value={heatMetric} onChange={(event) => setHeatMetric(event.target.value as HeatMetric)} aria-label="Heatmap metric">
              <option value="p95">p95 latency</option>
              <option value="errorRate">error rate</option>
            </Select>
          }
          bodyClassName="heatmap-panel"
        >
          {campaign.heatmap.steps.length === 0 || campaign.heatmap.cells.length === 0 ? (
            <p className="muted">No step heatmap data yet.</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table heatmap-table">
                <thead>
                  <tr>
                    <th scope="col">Step</th>
                    {campaign.heatmap.cells.map((cell) => (
                      <th scope="col" key={cell.key} className="heatmap-col">
                        <span className="mono">{cell.vus === null ? "—" : cell.vus} / {cell.rps === null ? "—" : cell.rps}</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {campaign.heatmap.steps.map((step) => (
                    <tr key={step}>
                      <th scope="row" className="heatmap-step mono">{step}</th>
                      {campaign.heatmap.cells.map((cell) => {
                        const value = cell.steps[step]?.[heatMetric] ?? null;
                        return (
                          <td
                            key={cell.key}
                            className="heatmap-cell mono"
                            style={heatStyle(value, heatMax, heatMetric)}
                            title={`${cellLabel(cell)} · ${step} · ${heatMetric === "p95" ? formatMs(value) : formatPercent(value)}`}
                          >
                            {value === null ? "—" : heatMetric === "p95" ? formatMs(value) : formatPercent(value)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="table-note">Column headers are VUs / RPS. Blank cells mean no samples for that step in that cell.</p>
        </Panel>

        <Panel title="Probes" subtitle="Low-rate probes bracket each cell to expose environment drift.">
          {campaign.probes.length === 0 ? (
            <p className="muted">No probes recorded.</p>
          ) : (
            <>
              {campaign.probeDriftPercent !== null && (
                <div className={classNames("probe-drift", campaign.probeDriftPercent > 5 ? "probe-drift-warn" : "probe-drift-ok")}>
                  <span className="label">p95 drift before → after</span>
                  <strong className="mono">{campaign.probeDriftPercent.toFixed(1)}%</strong>
                  <span className="field-hint">
                    {campaign.probeDriftPercent > 5 ? "Environment drift detected; compare with variance before trusting the curve." : "Within tolerance."}
                  </span>
                </div>
              )}
              <div className="table-scroll">
                <table className="data-table compact-table">
                  <thead>
                    <tr>
                      <th scope="col">Role</th>
                      <th scope="col">Cell</th>
                      <th scope="col" className="num">RPS</th>
                      <th scope="col" className="num">p95</th>
                      <th scope="col" className="num">Error</th>
                      <th scope="col">Run</th>
                    </tr>
                  </thead>
                  <tbody>
                    {campaign.probes.map((probe) => (
                      <tr key={probe.runId}>
                        <td><span className="badge badge-neutral">{probe.role}</span></td>
                        <td className="mono">{cellLabel(probe.cell)}</td>
                        <td className="num mono">{probe.rps === null ? "—" : formatDecimal(probe.rps, 1)}</td>
                        <td className="num mono">{formatMs(probe.p95)}</td>
                        <td className="num mono">{probe.errorRate === null ? "—" : formatPercent(probe.errorRate)}</td>
                        <td><Link className="mono link" to={`/runs/${probe.runId}`}>{shortId(probe.runId)}</Link></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Panel>
      </div>

      <Panel title="Variance by cell" subtitle="Median, range and standard deviation across repeats. Drift flags environments where repeat spread is suspicious.">
        {campaign.cells.length === 0 ? (
          <p className="muted">No repeated cells yet.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table variance-table">
              <thead>
                <tr>
                  <th scope="col">Cell</th>
                  <th scope="col" className="num">Pass / fail</th>
                  <th scope="col">Verdict</th>
                  <th scope="col" className="num">p95 median</th>
                  <th scope="col" className="num">p95 min–max</th>
                  <th scope="col" className="num">p95 σ</th>
                  <th scope="col" className="num">Error median</th>
                  <th scope="col" className="num">Error σ</th>
                  <th scope="col" className="num">RPS median</th>
                  <th scope="col" className="num">Dropped median</th>
                  <th scope="col">Drift</th>
                </tr>
              </thead>
              <tbody>
                {campaign.cells.map((cell) => (
                  <tr key={cell.key}>
                    <td className="mono">{cellLabel(cell)}</td>
                    <td className="num mono">{cell.passCount} / {cell.failCount}</td>
                    <td><Badge tone={varyTone(cell)}>{cell.verdict}</Badge></td>
                    <td className="num mono">{formatMs(cell.metrics.p95?.median ?? null)}</td>
                    <td className="num mono">{varianceRange(cell.metrics.p95, (value) => formatMs(value))}</td>
                    <td className="num mono">{formatMs(cell.metrics.p95?.stddev ?? null, 1)}</td>
                    <td className="num mono">{formatPercent(cell.metrics.errorRate?.median ?? null)}</td>
                    <td className="num mono">{formatPercent(cell.metrics.errorRate?.stddev ?? null)}</td>
                    <td className="num mono">{formatDecimal(cell.metrics.rps?.median ?? null, 1)}</td>
                    <td className="num mono">{formatInt(cell.metrics.dropped?.median ?? null)}</td>
                    <td>{cell.driftSuspected ? <Badge tone="warn">drift suspected</Badge> : <span className="muted">stable</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Runs by cell" subtitle="Every queued run, grouped by VU/RPS cell. Probes appear in their cell group." bodyClassName="table-panel-body">
        {campaign.runs.length === 0 ? (
          <p className="muted" style={{ padding: 14 }}>No runs queued.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table campaign-runs-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Role</th>
                  <th scope="col" className="num">Repeat</th>
                  <th scope="col">Status</th>
                  <th scope="col">Verdict</th>
                  <th scope="col" className="num">RPS</th>
                  <th scope="col" className="num">p95</th>
                  <th scope="col" className="num">Error</th>
                  <th scope="col">Started</th>
                  <th scope="col" aria-label="Open run" />
                </tr>
              </thead>
              {groupedRuns.map((group) => (
                <tbody key={`${group.cell.vus}-${group.cell.rps}`}>
                  <tr className="run-group-row">
                    <td colSpan={10}>
                      <span className="mono">{cellLabel(group.cell)}</span>
                      <span className="muted"> · {group.runs.length} run{group.runs.length === 1 ? "" : "s"}</span>
                    </td>
                  </tr>
                  {group.runs.map((run) => (
                    <tr key={run.runId}>
                      <td className="mono">{run.sequence}</td>
                      <td><span className="badge badge-neutral">{run.role}</span></td>
                      <td className="num mono">{run.repeat}</td>
                      <td><StatusBadge status={run.status} /></td>
                      <td><VerdictBadge verdict={run.verdict} /></td>
                      <td className="num mono">{run.metrics ? formatDecimal(run.metrics.rps, 1) : run.achievedRps === null ? "—" : formatDecimal(run.achievedRps, 1)}</td>
                      <td className="num mono">{formatMs(run.metrics?.p95 ?? null)}</td>
                      <td className="num mono">{formatPercent(run.metrics?.errorRate ?? null)}</td>
                      <td className="mono">{formatDateTime(run.startedAt)}</td>
                      <td className="cell-action">
                        <Link to={`/runs/${run.runId}`} className="icon-btn" aria-label={`Open run ${shortId(run.runId)}`}>
                          <Icon name="chevronRight" size={15} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Configuration">
        <div className="campaign-config-grid">
          <dl className="fact-list">
            <div className="fact"><dt>VU levels</dt><dd className="mono">{campaign.vuLevels.join(", ") || "—"}</dd></div>
            <div className="fact"><dt>RPS levels</dt><dd className="mono">{campaign.rpsLevels.join(", ") || "—"}</dd></div>
            <div className="fact"><dt>Repeats</dt><dd className="mono">{campaign.repeats}</dd></div>
            <div className="fact"><dt>Randomized</dt><dd>{campaign.randomize ? "yes" : "no"}</dd></div>
          </dl>
          <dl className="fact-list">
            <div className="fact"><dt>Baseline probe</dt><dd className="mono">{campaign.baselineProbe ? `${campaign.baselineProbe.rps}/s · ${campaign.baselineProbe.duration}` : "none"}</dd></div>
            <div className="fact"><dt>Breakpoint</dt><dd className="mono">{campaign.breakpoint ? `${campaign.breakpoint.startRps}→${campaign.breakpoint.maxRps} by ${campaign.breakpoint.stepRps} · ${campaign.breakpoint.stepDuration}` : "none"}</dd></div>
            <div className="fact"><dt>Plan version</dt><dd className="mono">{shortId(campaign.planVersionId)}</dd></div>
            <div className="fact"><dt>Environment</dt><dd>{campaign.environmentName ?? "none"}</dd></div>
          </dl>
        </div>
      </Panel>

      <ExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        scope={{ type: "campaign", campaignId: campaign.id }}
        title={`Export ${campaign.name}`}
      />

      <Modal
        open={stopOpen}
        onClose={() => setStopOpen(false)}
        title="Stop this campaign?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setStopOpen(false)}>Keep running</Button>
            <Button variant="danger" loading={stopping} onClick={stopCampaign} icon={<Icon name="stop" size={14} />}>
              Stop campaign
            </Button>
          </>
        }
      >
        <p>Pending campaign runs are cancelled. In-flight runs are asked to stop cooperatively; recorded metrics remain.</p>
        {stopError !== null && <FormError>{errorMessage(stopError)}</FormError>}
      </Modal>
    </div>
  );
}
