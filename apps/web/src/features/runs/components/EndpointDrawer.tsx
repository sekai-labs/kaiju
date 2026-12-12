import { useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { api } from "../../../shared/api/client";
import type { ErrorSample, StepRow, TimingAverages } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { EChart } from "../../../shared/components/EChart";
import { Icon } from "../../../shared/components/Icon";
import { buildHistogramOption } from "../../../shared/lib/charts";
import { formatBytes, formatInt, formatMs, formatPercent } from "../../../shared/lib/format";

const PHASES: Array<{ key: keyof TimingAverages; label: string; color: string; hint: string }> = [
  { key: "blocked", label: "Blocked", color: "bg-slate-500", hint: "time waiting for a free connection slot" },
  { key: "connecting", label: "TCP", color: "bg-sky-500", hint: "TCP three-way handshake" },
  { key: "tls", label: "TLS", color: "bg-violet-500", hint: "TLS negotiation" },
  { key: "sending", label: "Send", color: "bg-amber-500", hint: "request upload" },
  { key: "waiting", label: "TTFB", color: "bg-orange-500", hint: "server processing until first byte" },
  { key: "receiving", label: "Receive", color: "bg-emerald-500", hint: "response download" },
];

function RequestWaterfall({ step }: { step: StepRow }) {
  const timing = step.timing;
  const total = PHASES.reduce((sum, phase) => sum + Math.max(0, timing[phase.key]), 0);
  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h4 className="text-sm font-semibold text-slate-100">Request waterfall</h4>
          <p className="mt-0.5 text-xs text-slate-400">Average timing per request; TCP is the three-way handshake.</p>
        </div>
        <span className="rounded-full bg-white/5 px-2.5 py-1 font-mono text-[11px] text-slate-300">
          {formatMs(step.avg)} avg
        </span>
      </div>

      <div className="flex h-3 w-full overflow-hidden rounded-full bg-slate-800" role="img" aria-label="Request timing breakdown">
        {PHASES.map((phase) => {
          const value = Math.max(0, timing[phase.key]);
          const width = total > 0 ? (value / total) * 100 : 0;
          if (width === 0) return null;
          return (
            <span
              key={phase.key}
              className={`${phase.color} h-full transition-all duration-500`}
              style={{ width: `${width}%` }}
              title={`${phase.label}: ${formatMs(value)} — ${phase.hint}`}
            />
          );
        })}
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
        {PHASES.map((phase) => (
          <div key={phase.key} className="rounded-xl border border-white/5 bg-slate-950/40 px-3 py-2">
            <dt className="flex items-center gap-1.5 text-[11px] uppercase tracking-wide text-slate-400">
              <span className={`h-2 w-2 rounded-full ${phase.color}`} />
              {phase.label}
            </dt>
            <dd className="mt-1 font-mono text-sm text-slate-100">{formatMs(timing[phase.key])}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-4 grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-white/5 bg-slate-950/40 px-3 py-2">
          <div className="text-[11px] uppercase tracking-wide text-slate-400">Request body</div>
          <div className="mt-1 font-mono text-sm text-amber-300">{formatBytes(step.requestSizeAvg)} avg</div>
          <div className="text-[11px] text-slate-500">{formatBytes(step.requestBytes)} total</div>
        </div>
        <div className="rounded-xl border border-white/5 bg-slate-950/40 px-3 py-2">
          <div className="text-[11px] uppercase tracking-wide text-slate-400">Response body</div>
          <div className="mt-1 font-mono text-sm text-emerald-300">{formatBytes(step.responseSizeAvg)} avg</div>
          <div className="text-[11px] text-slate-500">{formatBytes(step.responseBytes)} total</div>
        </div>
      </div>
    </section>
  );
}

function StatusChips({ status }: { status: StepRow["status"] }) {
  return (
    <div className="flex flex-wrap gap-2">
      {Object.entries(status).length === 0 && <span className="text-xs text-slate-500">No status samples.</span>}
      {Object.entries(status).map(([key, entry]) => (
        <span
          key={key}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] ${
            key.startsWith("2")
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              : key.startsWith("3")
                ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
                : "border-red-500/30 bg-red-500/10 text-red-300"
          }`}
        >
          <b>{key}</b>
          <span>{formatInt(entry.count)}</span>
          <span className="opacity-60">{entry.category}</span>
        </span>
      ))}
    </div>
  );
}

export function EndpointDrawer({
  runId,
  open,
  step,
  method,
  path,
  groupName,
  feature,
  onClose,
}: {
  runId: string;
  open: boolean;
  step: StepRow | null;
  method: string | null;
  path: string | null;
  groupName: string | null;
  feature: string | null;
  onClose: () => void;
}) {
  const histogram = useResource(
    async (signal) => (open && step ? api.getHistogram(runId, { stepId: step.stepId }, signal) : null),
    [runId, open ? step?.stepId : null, open ? step?.requests : null],
  );
  const errors = useResource(
    async (signal) =>
      open && step ? api.getErrors(runId, { stepId: step.stepId, limit: 50 }, signal) : { items: [] },
    [runId, open ? step?.stepId : null, open ? step?.requests : null],
  );
  const option = useMemo(
    () => (histogram.data ? buildHistogramOption(histogram.data.histogram) : null),
    [histogram.data],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open, onClose]);

  return createPortal(
    <div className={`fixed inset-0 z-50 ${open ? "pointer-events-auto" : "pointer-events-none"}`} aria-hidden={!open}>
      <div
        className={`absolute inset-0 bg-slate-950/70 backdrop-blur-[2px] transition-opacity duration-300 ${
          open ? "opacity-100" : "opacity-0"
        }`}
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={step ? `Endpoint ${step.stepId}` : "Endpoint details"}
        className={`absolute right-0 top-0 flex h-full w-full max-w-2xl flex-col border-l border-white/10 bg-[#0b111a] shadow-2xl transition-transform duration-300 ease-out ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <header className="flex items-start justify-between gap-4 border-b border-white/10 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              {method && (
                <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300">
                  {method}
                </span>
              )}
              <h3 className="truncate font-mono text-sm text-slate-100">{path ?? step?.stepId ?? "Endpoint"}</h3>
            </div>
            <p className="mt-1 truncate text-xs text-slate-400">
              {step?.stepId}
              {feature ? ` · ${feature}` : groupName ? ` · ${groupName}` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-white/10 bg-white/5 p-2 text-slate-300 transition hover:bg-white/10 hover:text-white"
            aria-label="Close endpoint details"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        {step && (
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <div className="grid grid-cols-3 gap-2">
              {[
                { label: "Requests", value: formatInt(step.requests) },
                { label: "p95", value: formatMs(step.p95) },
                { label: "Error rate", value: formatPercent(step.errorRate) },
              ].map((item) => (
                <div key={item.label} className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <div className="text-[11px] uppercase tracking-wide text-slate-400">{item.label}</div>
                  <div className="mt-1 font-mono text-sm text-slate-100">{item.value}</div>
                </div>
              ))}
            </div>

            <RequestWaterfall step={step} />

            <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
              <h4 className="text-sm font-semibold text-slate-100">Latency distribution</h4>
              {histogram.loading && !histogram.data && <div className="mt-3 h-40 animate-pulse rounded-xl bg-white/5" />}
              {histogram.error !== null && <p className="mt-2 text-xs text-red-300">Histogram unavailable.</p>}
              {histogram.data && option && (
                <>
                  <EChart option={option} height={190} ariaLabel={`${step.stepId} latency histogram`} />
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-slate-400">
                    <span>n {formatInt(histogram.data.count)}</span>
                    <span>p50 {formatMs(histogram.data.p50)}</span>
                    <span>p90 {formatMs(histogram.data.p90)}</span>
                    <span>p95 {formatMs(histogram.data.p95)}</span>
                    <span>p99 {formatMs(histogram.data.p99)}</span>
                    <span>max {formatMs(histogram.data.max)}</span>
                  </div>
                </>
              )}
            </section>

            <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
              <h4 className="mb-3 text-sm font-semibold text-slate-100">Status codes</h4>
              <StatusChips status={step.status} />
            </section>

            <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="text-sm font-semibold text-slate-100">Error samples</h4>
                <span className="text-xs text-slate-500">{errors.data?.items.length ?? 0} shown</span>
              </div>
              {errors.data && errors.data.items.length === 0 && <p className="text-xs text-slate-500">No error samples for this endpoint.</p>}
              {errors.data && errors.data.items.length > 0 && (
                <div className="max-h-64 overflow-auto rounded-xl border border-white/5">
                  <table className="w-full min-w-[560px] text-left text-[11px]">
                    <thead className="sticky top-0 bg-slate-900 text-slate-400">
                      <tr>
                        <th className="px-2 py-2 font-medium">Time</th>
                        <th className="px-2 py-2 font-medium" title="HTTP response status">HTTP status</th>
                        <th className="px-2 py-2 font-medium" title="Protocol or client error code">Error code</th>
                        <th className="px-2 py-2 font-medium">Sample</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {errors.data.items.map((error: ErrorSample, index: number) => (
                        <tr key={`${error.ts}-${index}`} className="align-top text-slate-300">
                          <td className="whitespace-nowrap px-2 py-1.5 font-mono">{new Date(error.ts).toLocaleTimeString()}</td>
                          <td className="px-2 py-1.5 font-mono text-red-300">{error.status || "—"}</td>
                          <td className="px-2 py-1.5 font-mono">{error.errorCode ?? "—"}</td>
                          <td className="px-2 py-1.5 font-mono text-slate-400">
                            {error.snippet.trim() ? (
                              <details className="group">
                                <summary className="cursor-pointer text-sky-300 marker:text-slate-500 hover:text-sky-200">
                                  <span className="line-clamp-2 max-w-[380px] whitespace-pre-wrap break-words text-left">
                                    {error.snippet.trim()}
                                  </span>
                                </summary>
                                <pre className="mt-1 max-h-48 max-w-[560px] overflow-auto whitespace-pre-wrap break-all rounded-md border border-white/10 bg-black/40 p-2 text-[11px] leading-relaxed text-slate-200">
                                  {error.snippet}
                                </pre>
                              </details>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </aside>
    </div>,
    document.body,
  );
}
