import type { BadgeTone } from "./ui";
import { Badge } from "./ui";

const verdictTone: Record<string, BadgeTone> = { pass: "good", fail: "bad", inconclusive: "warn" };
const statusTone: Record<string, BadgeTone> = {
  completed: "neutral",
  running: "info",
  queued: "warn",
  pending: "warn",
  failed: "bad",
  cancelled: "neutral",
};

export function VerdictBadge({ verdict, large = false }: { verdict: string | null | undefined; large?: boolean }) {
  if (!verdict) return <span className="muted">—</span>;
  return (
    <Badge tone={verdictTone[verdict] ?? "neutral"} className={large ? "badge-lg" : undefined}>
      {verdict.toUpperCase()}
    </Badge>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={statusTone[status] ?? "neutral"} className={status === "running" ? "badge-live" : undefined}>
      {status}
    </Badge>
  );
}

export function GeneratorBadge({ limited }: { limited: boolean }) {
  return limited ? (
    <Badge tone="warn" title="The generator could not sustain the requested load">
      generator-limited
    </Badge>
  ) : (
    <span className="muted">—</span>
  );
}

export function BaselineBadge({ pinned }: { pinned: boolean }) {
  return pinned ? <Badge tone="info">baseline</Badge> : null;
}

export function ApprovalBadge({ required }: { required: boolean }) {
  return required ? <Badge tone="warn">awaiting approval</Badge> : null;
}

export function RegressionBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <Badge tone="bad" title={`${count} regression${count === 1 ? "" : "s"} vs baseline`}>
      regression ×{count}
    </Badge>
  );
}
