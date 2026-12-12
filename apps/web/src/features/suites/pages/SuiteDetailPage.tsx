import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { EnvironmentDto, PlanSummary, SuiteDto, SuiteRunDetail } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, Button, EmptyState, FormError, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { StatusBadge } from "../../../shared/components/StatusBadges";
import { formatDateTime, formatDuration, runDuration, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

interface SuiteBundle {
  suite: SuiteDto;
  runs: SuiteRunDetail[];
}

export function SuiteDetailPage() {
  const { suiteId = "" } = useParams();
  const navigate = useNavigate();
  const bundle = useResource<SuiteBundle>(async (signal) => {
    const [suite, runs] = await Promise.all([
      api.getSuite(suiteId, signal),
      api.listSuiteRuns(suiteId, signal),
    ]);
    return { suite, runs: runs.items };
  }, [suiteId]);
  const plans = useResource((signal) => api.listPlans(signal), []);
  const environments = useResource((signal) => api.listEnvironments(signal), []);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const suite = bundle.data?.suite;
  const runs = bundle.data?.runs ?? [];

  function resolvePlan(versionId: string): string {
    const plan = plans.data?.items.find((candidate: PlanSummary) => candidate.currentVersionId === versionId);
    return plan ? `${plan.name} · v${plan.version ?? "?"}` : shortId(versionId);
  }

  function resolveEnvironment(environmentId: string | null | undefined): string {
    if (!environmentId) return "none";
    return environments.data?.items.find((environment: EnvironmentDto) => environment.id === environmentId)?.name ?? shortId(environmentId);
  }

  async function launch() {
    setRunning(true);
    setError(null);
    try {
      const suiteRun = await api.runSuite(suiteId);
      navigate(`/suite-runs/${suiteRun.id}`);
    } catch (cause) {
      setError(cause);
    } finally {
      setRunning(false);
    }
  }

  if (bundle.error !== null && !suite) {
    return (
      <div className="page">
        <PageHeader eyebrow="Suite" title={`Suite ${shortId(suiteId)}`} />
        <ErrorState error={bundle.error} onRetry={bundle.reload} />
      </div>
    );
  }

  if (!suite) {
    return (
      <div className="page">
        <PageHeader eyebrow="Suite" title={`Suite ${shortId(suiteId)}`} />
        <LoadingBlock rows={8} />
      </div>
    );
  }

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/suites">Suites</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page">{suite.name}</span>
      </nav>

      <PageHeader
        eyebrow="Suite"
        title={suite.name}
        meta={
          <>
            <Badge tone={suite.config.mode === "parallel" ? "info" : "neutral"}>{suite.config.mode}</Badge>
            <span className="muted">{suite.config.items.length} items</span>
            <span className="muted">continue on failure {suite.config.continueOnFailure ? "on" : "off"}</span>
            {suite.config.authProfile && (
              <span className="muted">auth profile <span className="mono">{suite.config.authProfile}</span></span>
            )}
            <span className="muted mono">updated {formatDateTime(suite.updatedAt)}</span>
          </>
        }
        actions={
          <>
            <Link to="/suites" className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>Suites</span>
            </Link>
            <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={bundle.reload} loading={bundle.loading}>
              Refresh
            </Button>
            <Button variant="primary" loading={running} onClick={launch} icon={<Icon name="play" size={14} />}>
              Run suite
            </Button>
          </>
        }
      />

      {error !== null && <FormError><strong>Suite run was not created</strong><p>{errorMessage(error)}</p></FormError>}

      <Panel title="Items" subtitle="Plan versions are immutable; the suite auth profile applies to every item unless the item overrides it.">
        <div className="table-scroll">
          <table className="data-table compact-table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Label</th>
                <th scope="col">Plan version</th>
                <th scope="col">Environment</th>
                <th scope="col">Auth profile</th>
                <th scope="col">Version id</th>
              </tr>
            </thead>
            <tbody>
              {suite.config.items.map((item, index) => (
                <tr key={`${item.planVersionId}-${index}`}>
                  <td className="mono">{index + 1}</td>
                  <td>{item.label ?? <span className="muted">—</span>}</td>
                  <td>{resolvePlan(item.planVersionId)}</td>
                  <td>{resolveEnvironment(item.environmentId)}</td>
                  <td>
                    {item.authProfile ? (
                      <span className="mono">{item.authProfile}</span>
                    ) : suite.config.authProfile ? (
                      <span className="muted">suite · <span className="mono">{suite.config.authProfile}</span></span>
                    ) : (
                      <span className="muted">environment default</span>
                    )}
                  </td>
                  <td className="mono muted">{shortId(item.planVersionId)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Run history" subtitle="Newest first. Each suite run groups its item runs." bodyClassName="table-panel-body">
        {runs.length === 0 ? (
          <EmptyState
            title="No suite runs yet"
            description="Launch the suite to queue its items. Sequential suites release each item as the previous finishes."
            action={<Button variant="primary" onClick={launch} loading={running} icon={<Icon name="play" size={14} />}>Run suite</Button>}
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table suite-runs-table">
              <thead>
                <tr>
                  <th scope="col">Suite run</th>
                  <th scope="col">Status</th>
                  <th scope="col">Mode</th>
                  <th scope="col" className="num">Items</th>
                  <th scope="col">Started</th>
                  <th scope="col" className="num">Duration</th>
                  <th scope="col" aria-label="Open" />
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const completed = run.items.filter((item) => ["completed", "failed", "cancelled"].includes(item.status ?? "")).length;
                  const duration = runDuration({ startedAt: run.startedAt, endedAt: run.endedAt, createdAt: run.createdAt });
                  return (
                    <tr key={run.id}>
                      <td>
                        <Link to={`/suite-runs/${run.id}`} className="run-link mono">{shortId(run.id)}</Link>
                        <span className="cell-sub">{formatDateTime(run.createdAt)}</span>
                      </td>
                      <td><StatusBadge status={run.status} /></td>
                      <td><Badge tone={run.mode === "parallel" ? "info" : "neutral"}>{run.mode}</Badge></td>
                      <td className="num mono">{completed}/{run.items.length}</td>
                      <td className="mono">{formatDateTime(run.startedAt)}</td>
                      <td className="num mono">{duration === null ? "—" : formatDuration(duration)}</td>
                      <td className="cell-action">
                        <Link to={`/suite-runs/${run.id}`} className="icon-btn" aria-label={`Open suite run ${shortId(run.id)}`}>
                          <Icon name="chevronRight" size={15} />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
