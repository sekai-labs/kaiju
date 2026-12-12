import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, Button, FormError, LoadingBlock, Modal, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { StatusBadge, VerdictBadge } from "../../../shared/components/StatusBadges";
import { formatDateTime, formatDuration, formatMs, formatPercent, formatDecimal, runDuration, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

export function SuiteRunDetailPage() {
  const { suiteRunId = "" } = useParams();
  const runRes = useResource((signal) => api.getSuiteRun(suiteRunId, signal), [suiteRunId]);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<unknown>(null);

  const suiteRun = runRes.data;

  useEffect(() => {
    if (!suiteRun || !["queued", "running"].includes(suiteRun.status)) return;
    const timer = window.setInterval(runRes.reload, 5000);
    return () => window.clearInterval(timer);
  }, [suiteRun?.status, runRes.reload]);

  async function stop() {
    setStopping(true);
    setStopError(null);
    try {
      await api.stopSuiteRun(suiteRunId);
      setStopOpen(false);
      runRes.reload();
    } catch (cause) {
      setStopError(cause);
    } finally {
      setStopping(false);
    }
  }

  if (runRes.error !== null && !suiteRun) {
    return (
      <div className="page">
        <PageHeader eyebrow="Suite run" title={`Suite run ${shortId(suiteRunId)}`} />
        <ErrorState error={runRes.error} onRetry={runRes.reload} />
      </div>
    );
  }

  if (!suiteRun) {
    return (
      <div className="page">
        <PageHeader eyebrow="Suite run" title={`Suite run ${shortId(suiteRunId)}`} />
        <LoadingBlock rows={8} />
      </div>
    );
  }

  const active = ["queued", "running"].includes(suiteRun.status);
  const completed = suiteRun.items.filter((item) => ["completed", "failed", "cancelled"].includes(item.status ?? "")).length;
  const failed = suiteRun.items.filter((item) => item.status === "failed" || item.verdict === "fail").length;
  const duration = runDuration({ startedAt: suiteRun.startedAt, endedAt: suiteRun.endedAt, createdAt: suiteRun.createdAt });

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/suites">Suites</Link>
        <Icon name="chevronRight" size={12} />
        <Link to={`/suites/${suiteRun.suiteId}`}>{suiteRun.suiteName}</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page" className="mono">{shortId(suiteRun.id)}</span>
      </nav>

      <PageHeader
        eyebrow={`Suite run · ${suiteRun.mode}`}
        title={`${suiteRun.suiteName} suite run`}
        meta={
          <>
            <StatusBadge status={suiteRun.status} />
            <span className="muted">{completed}/{suiteRun.items.length} items finished</span>
            {failed > 0 && <Badge tone="bad">{failed} failed</Badge>}
            <span className="muted">started {formatDateTime(suiteRun.startedAt)}</span>
            {duration !== null && <span className="muted">duration {formatDuration(duration)}</span>}
          </>
        }
        actions={
          <>
            <Link to={`/suites/${suiteRun.suiteId}`} className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>Suite</span>
            </Link>
            <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={runRes.reload} loading={runRes.loading}>
              Refresh
            </Button>
            {active && (
              <Button variant="danger" icon={<Icon name="stop" size={14} />} onClick={() => setStopOpen(true)}>
                Stop suite run
              </Button>
            )}
          </>
        }
      />

      <div className="suite-run-stats">
        <div className="stat"><span className="label">Status</span><StatusBadge status={suiteRun.status} /></div>
        <div className="stat"><span className="label">Mode</span><Badge tone={suiteRun.mode === "parallel" ? "info" : "neutral"}>{suiteRun.mode}</Badge></div>
        <div className="stat"><span className="label">Finished</span><strong className="mono">{completed}/{suiteRun.items.length}</strong></div>
        <div className="stat"><span className="label">Failed</span><strong className={failed > 0 ? "mono text-bad" : "mono"}>{failed}</strong></div>
      </div>

      <Panel title="Items" subtitle="Each item is an independent run with its own status, verdict and summary." bodyClassName="table-panel-body">
        <div className="table-scroll">
          <table className="data-table suite-items-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Label</th>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Verdict</th>
                <th scope="col" className="num">Requests</th>
                <th scope="col" className="num">RPS</th>
                <th scope="col" className="num">p95</th>
                <th scope="col" className="num">Error</th>
                <th scope="col">Started</th>
                <th scope="col">Ended</th>
              </tr>
            </thead>
            <tbody>
              {suiteRun.items.map((item) => (
                <tr key={item.index}>
                  <td className="mono">{item.index + 1}</td>
                  <td>{item.label ?? <span className="muted">—</span>}</td>
                  <td>
                    {item.runId ? (
                      <Link to={`/runs/${item.runId}`} className="mono link">{shortId(item.runId)}</Link>
                    ) : (
                      <span className="muted">not created</span>
                    )}
                  </td>
                  <td>{item.status ? <StatusBadge status={item.status} /> : <span className="muted">—</span>}</td>
                  <td><VerdictBadge verdict={item.verdict} /></td>
                  <td className="num mono">{item.requests === null ? "—" : item.requests.toLocaleString()}</td>
                  <td className="num mono">{item.achievedRps === null ? "—" : formatDecimal(item.achievedRps, 1)}</td>
                  <td className="num mono">{formatMs(item.p95)}</td>
                  <td className="num mono">{formatPercent(item.errorRate)}</td>
                  <td className="mono">{formatDateTime(item.startedAt)}</td>
                  <td className="mono">{formatDateTime(item.endedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Modal
        open={stopOpen}
        onClose={() => setStopOpen(false)}
        title="Stop this suite run?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setStopOpen(false)}>Keep running</Button>
            <Button variant="danger" loading={stopping} onClick={stop} icon={<Icon name="stop" size={14} />}>
              Stop suite run
            </Button>
          </>
        }
      >
        <p>Pending items are cancelled and in-flight runs are asked to stop. Completed item results remain available.</p>
        {stopError !== null && <FormError>{errorMessage(stopError)}</FormError>}
      </Modal>
    </div>
  );
}
