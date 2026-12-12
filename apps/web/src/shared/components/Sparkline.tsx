import { useMemo } from "react";

/** Compact latency-distribution sparkline built from the real merged histogram. */
export function Sparkline({
  histogram,
  width = 92,
  height = 24,
  label,
}: {
  histogram: number[];
  width?: number;
  height?: number;
  label: string;
}) {
  const bars = useMemo(() => {
    let first = -1;
    let last = -1;
    for (let index = 0; index < histogram.length; index += 1) {
      if ((histogram[index] ?? 0) > 0) {
        if (first === -1) first = index;
        last = index;
      }
    }
    if (first === -1) return [];
    const from = Math.max(0, first - 1);
    const to = Math.min(histogram.length - 1, last + 1);
    const bucketCount = to - from + 1;
    const slots = 28;
    const merged = new Array<number>(slots).fill(0);
    for (let index = from; index <= to; index += 1) {
      const slot = Math.min(slots - 1, Math.floor(((index - from) / bucketCount) * slots));
      merged[slot] += histogram[index] ?? 0;
    }
    const max = Math.max(1, ...merged);
    return merged.map((value) => value / max);
  }, [histogram]);

  if (bars.length === 0) return <span className="spark-empty">no data</span>;
  const gap = 1;
  const barWidth = Math.max(1, (width - gap * (bars.length - 1)) / bars.length);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} className="spark">
      {bars.map((ratio, index) => {
        const barHeight = Math.max(1, ratio * (height - 2));
        return (
          <rect
            key={index}
            x={index * (barWidth + gap)}
            y={height - barHeight}
            width={barWidth}
            height={barHeight}
            rx={barWidth > 2 ? 1 : 0}
            fill={ratio > 0.66 ? "#f0a03c" : ratio > 0.33 ? "#d08a36" : "#5e6f86"}
          />
        );
      })}
    </svg>
  );
}
