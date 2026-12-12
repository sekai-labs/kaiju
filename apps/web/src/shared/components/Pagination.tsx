import { useCallback, useEffect, useState } from "react";
import { classNames } from "../lib/format";
import { Icon } from "./Icon";

export const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

/** Delays a rapidly changing value (such as a search input) before fetching. */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}

export interface PaginationState {
  limit: number;
  offset: number;
  setOffset: (offset: number) => void;
  setLimit: (limit: number) => void;
}

/**
 * Offset state that snaps back to the first page whenever the query key
 * changes, without an extra render/fetch caused by a reset effect.
 */
export function usePagination(resetKey: unknown = "", initialLimit: number = 25): PaginationState {
  const key = JSON.stringify(resetKey);
  const [state, setState] = useState({ key, limit: initialLimit, offset: 0 });

  const offset = state.key === key ? state.offset : 0;

  const setOffset = useCallback(
    (next: number) => setState((current) => ({ ...current, key, offset: Math.max(0, next) })),
    [key],
  );

  const setLimit = useCallback(
    (next: number) => setState((current) => ({ ...current, key, limit: next, offset: 0 })),
    [key],
  );

  return { limit: state.limit, offset, setOffset, setLimit };
}

export interface PaginationProps {
  total: number;
  limit: number;
  offset: number;
  onOffsetChange: (offset: number) => void;
  onLimitChange: (limit: number) => void;
  loading?: boolean;
  disabled?: boolean;
  itemLabel?: string;
  className?: string;
}

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70";

/** Compact, keyboard-friendly pagination footer for server-paged tables. */
export function Pagination({
  total,
  limit,
  offset,
  onOffsetChange,
  onLimitChange,
  loading = false,
  disabled = false,
  itemLabel = "items",
  className,
}: PaginationProps) {
  const safeLimit = limit > 0 ? limit : 25;
  const pageCount = Math.max(1, Math.ceil(total / safeLimit));
  const page = Math.min(pageCount, Math.floor(offset / safeLimit) + 1);
  const from = total === 0 ? 0 : Math.min(offset + 1, total);
  const to = Math.min(offset + safeLimit, total);
  const busy = loading || disabled;
  const canPrevious = offset > 0;
  const canNext = offset + safeLimit < total;

  return (
    <nav
      aria-label={`${itemLabel} pagination`}
      aria-busy={loading || undefined}
      className={classNames(
        "mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-white/10 px-1 pt-3 text-xs text-slate-400",
        className,
      )}
    >
      <p className="font-mono tabular-nums text-slate-300" aria-live="polite">
        {total === 0 ? `0 ${itemLabel}` : `${from}–${to} of ${total} ${itemLabel}`}
        {loading && <span className="ml-2 text-slate-500">Loading…</span>}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5">
          <span className="sr-only">Rows per page</span>
          <span aria-hidden="true">Rows</span>
          <select
            value={safeLimit}
            disabled={busy}
            onChange={(event) => onLimitChange(Number(event.target.value))}
            className={classNames(
              "h-7 rounded-md border border-white/10 bg-slate-900/80 px-2 text-xs text-slate-200",
              "disabled:cursor-not-allowed disabled:opacity-50",
              focusRing,
            )}
          >
            {PAGE_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onOffsetChange(Math.max(0, offset - safeLimit))}
            disabled={!canPrevious || busy}
            aria-label="Previous page"
            className={classNames(
              "inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 font-medium text-slate-200",
              "transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white/5",
              focusRing,
            )}
          >
            <Icon name="arrowLeft" size={13} />
            <span>Previous</span>
          </button>

          <span className="min-w-20 text-center font-mono tabular-nums text-slate-400">
            Page {page} / {pageCount}
          </span>

          <button
            type="button"
            onClick={() => onOffsetChange(offset + safeLimit)}
            disabled={!canNext || busy}
            aria-label="Next page"
            className={classNames(
              "inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 font-medium text-slate-200",
              "transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white/5",
              focusRing,
            )}
          >
            <span>Next</span>
            <Icon name="chevronRight" size={13} />
          </button>
        </div>
      </div>
    </nav>
  );
}
