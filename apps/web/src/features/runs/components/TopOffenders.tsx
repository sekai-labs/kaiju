import type { PlanJson, StepRow } from "../../../shared/api/types";
import { Panel } from "../../../shared/components/ui";
import { classNames, formatInt, formatMs, formatPercent } from "../../../shared/lib/format";
import { findStepContext } from "../../plans/services/plan";

export function TopOffenders({ steps, plan }: { steps: StepRow[]; plan: PlanJson | null }) {
  const ranked = [...steps].sort((a, b) => {
    if (b.failures !== a.failures) return b.failures - a.failures;
    return (b.p95 ?? 0) - (a.p95 ?? 0);
  }).slice(0, 4);
  const maxFailures = Math.max(1, ...ranked.map((step) => step.failures));

  return (
    <Panel title="Top offenders" subtitle="Endpoints ranked by failed requests, then p95.">
      {ranked.length === 0 ? (
        <p className="muted">No endpoint data.</p>
      ) : (
        <ol className="offenders">
          {ranked.map((step, index) => {
            const context = findStepContext(plan, step.stepId);
            const failed = step.failures;
            const share = failed / maxFailures;
            return (
              <li key={step.stepId} className="offender">
                <span className="offender-rank mono">{String(index + 1).padStart(2, "0")}</span>
                <div className="offender-main">
                  <div className="offender-title">
                    <span className="endpoint-path mono">{context.step?.path ?? step.stepId}</span>
                    {context.step?.method && (
                      <span className={classNames("method-tag", `method-${context.step.method.toLowerCase()}`)}>
                        {context.step.method}
                      </span>
                    )}
                  </div>
                  <span className="cell-sub">{step.stepId}</span>
                  <div className="offender-bar" aria-hidden="true">
                    <span style={{ width: `${Math.max(2, share * 100)}%` }} />
                  </div>
                </div>
                <div className="offender-stats mono">
                  <span className={failed > 0 ? "text-bad" : ""}>{formatInt(failed)} failed</span>
                  <span>{formatPercent(step.errorRate)}</span>
                  <span>{formatMs(step.p95)} p95</span>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}
