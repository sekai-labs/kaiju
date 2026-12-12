import type { TimingAverages } from "../../../shared/api/types";
import { formatMs } from "../../../shared/lib/format";

const ORDER: Array<{ key: keyof TimingAverages; label: string }> = [
  { key: "blocked", label: "blocked" },
  { key: "connecting", label: "connecting" },
  { key: "tls", label: "TLS" },
  { key: "sending", label: "sending" },
  { key: "waiting", label: "waiting (TTFB)" },
  { key: "receiving", label: "receiving" },
];

const COLORS: Record<keyof TimingAverages, string> = {
  blocked: "#5b6b82",
  connecting: "#4cc9f0",
  tls: "#38bdf8",
  sending: "#a3e635",
  waiting: "#f0a03c",
  receiving: "#6ee7b7",
};

export function TimingBars({ timing }: { timing: TimingAverages }) {
  const total = ORDER.reduce((sum, item) => sum + Math.max(0, timing[item.key] ?? 0), 0);
  if (total <= 0) return <p className="muted">No timing samples recorded.</p>;
  return (
    <div className="timing-bars">
      <div className="timing-stack" role="img" aria-label="Average request timing breakdown">
        {ORDER.map((item) => {
          const value = Math.max(0, timing[item.key] ?? 0);
          const percent = (value / total) * 100;
          if (percent < 0.2) return null;
          return (
            <span
              key={item.key}
              className="timing-segment"
              style={{ width: `${percent}%`, backgroundColor: COLORS[item.key] }}
              title={`${item.label}: ${formatMs(value, 1)} (${percent.toFixed(1)}%)`}
            />
          );
        })}
      </div>
      <dl className="timing-legend">
        {ORDER.map((item) => (
          <div key={item.key}>
            <dt>
              <span className="timing-swatch" style={{ backgroundColor: COLORS[item.key] }} aria-hidden="true" />
              {item.label}
            </dt>
            <dd className="mono">{formatMs(timing[item.key], 1)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
