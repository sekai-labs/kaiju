import type { PlanGroup, PlanStep } from "../../../shared/api/types";
import { isBlockRef } from "./plan";

/** Custom MIME type so the visual editor can tell its drags apart from text/column drags. */
export const PLAN_DND_MIME = "application/x-kaiju-plan-item";

export type PlanDragPayload =
  | { kind: "group"; index: number; id: string; label: string }
  | {
      kind: "step";
      scope: "group";
      groupIndex: number;
      index: number;
      blockRef: boolean;
      label: string;
    }
  | {
      kind: "step";
      scope: "lifecycle";
      lifecycle: "setup" | "teardown";
      index: number;
      blockRef: boolean;
      label: string;
    };

export type DropTarget =
  | { kind: "group"; index: number; position: "before" | "after" }
  | {
      kind: "step";
      scope: "group";
      groupIndex: number;
      index: number;
      position: "before" | "after" | "end";
    }
  | {
      kind: "step";
      scope: "lifecycle";
      lifecycle: "setup" | "teardown";
      index: number;
      position: "before" | "after" | "end";
    };

export interface ReorderMenuAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  hint?: string;
}

export interface ReorderMenuGroup {
  heading: string;
  actions: ReorderMenuAction[];
}

export type MoveStepResult =
  | {
      ok: true;
      groups: PlanGroup[];
      step: PlanStep | { block: string };
      toGroupIndex: number;
      /** Final zero-based index in the target group's step list. */
      toIndex: number;
      rateAdded: boolean;
      changed: boolean;
    }
  | { ok: false; reason: string };

export function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), length));
}

/** Remove an item and insert it at a final index in the resulting list. */
export function reorderToFinal<T>(items: T[], from: number, finalIndex: number): T[] {
  if (from < 0 || from >= items.length) return items;
  const copy = [...items];
  const [item] = copy.splice(from, 1);
  copy.splice(clampIndex(finalIndex, copy.length), 0, item);
  return copy;
}

/** Final index for "insert before/after target" when source and target share a list. */
export function dropFinalIndex(
  from: number,
  target: number,
  position: "before" | "after",
): number {
  if (from === target) return from;
  if (position === "before") return from < target ? target - 1 : target;
  return from < target ? target : target + 1;
}

export function insertAt<T>(items: T[], item: T, index: number): T[] {
  const copy = [...items];
  copy.splice(clampIndex(index, copy.length), 0, item);
  return copy;
}

/** Reorder groups. A same-index drop is a no-op. */
export function moveGroup(
  groups: PlanGroup[],
  fromIndex: number,
  toIndex: number,
  position: "before" | "after",
): PlanGroup[] {
  if (fromIndex === toIndex) return groups;
  return reorderToFinal(groups, fromIndex, dropFinalIndex(fromIndex, toIndex, position));
}

/**
 * Move a step within one group or across groups.
 *
 * Block references stay in their own group: their expanded steps live in the
 * shared block, so a move could put an unsupported reference into a
 * per-endpoint-rate group. API steps moved into a per-endpoint-rate group get
 * the required rate defaulted, preserving valid plan JSON.
 */
export function moveGroupStep(
  groups: PlanGroup[],
  fromGroupIndex: number,
  fromIndex: number,
  toGroupIndex: number,
  toStepIndex: number,
  position: "before" | "after" | "end",
): MoveStepResult {
  const source = groups[fromGroupIndex];
  const target = groups[toGroupIndex];
  if (!source) return { ok: false, reason: "The source group no longer exists." };
  if (!target) return { ok: false, reason: "The destination group no longer exists." };
  const step = source.steps[fromIndex];
  if (!step) return { ok: false, reason: "That step no longer exists." };

  const sameGroup = fromGroupIndex === toGroupIndex;
  if (sameGroup && position !== "end" && fromIndex === toStepIndex) {
    return {
      ok: true,
      groups,
      step,
      toGroupIndex,
      toIndex: fromIndex,
      rateAdded: false,
      changed: false,
    };
  }
  if (!sameGroup && isBlockRef(step)) {
    return {
      ok: false,
      reason: `Block reference ${step.block} stays in its group; move it only within that group.`,
    };
  }

  let prepared: PlanStep | { block: string } = step;
  let rateAdded = false;
  if (
    !sameGroup &&
    !isBlockRef(step) &&
    target.executor === "per-endpoint-rate" &&
    step.rate === undefined
  ) {
    prepared = { ...step, rate: 1 };
    rateAdded = true;
  }

  if (sameGroup) {
    const final =
      position === "end"
        ? Math.max(0, source.steps.length - 1)
        : dropFinalIndex(fromIndex, toStepIndex, position);
    const nextSteps = reorderToFinal(source.steps, fromIndex, final);
    const changed = nextSteps.some((candidate, index) => candidate !== source.steps[index]);
    return {
      ok: true,
      groups: changed
        ? groups.map((group, index) => (index === fromGroupIndex ? { ...group, steps: nextSteps } : group))
        : groups,
      step: prepared,
      toGroupIndex,
      toIndex: final,
      rateAdded: false,
      changed,
    };
  }

  const insertIndex =
    position === "end"
      ? target.steps.length
      : clampIndex(toStepIndex + (position === "after" ? 1 : 0), target.steps.length);
  const nextSource: PlanGroup = { ...source, steps: source.steps.filter((_, index) => index !== fromIndex) };
  const nextTarget: PlanGroup = { ...target, steps: insertAt(target.steps, prepared, insertIndex) };
  return {
    ok: true,
    groups: groups.map((group, index) => {
      if (index === fromGroupIndex) return nextSource;
      if (index === toGroupIndex) return nextTarget;
      return group;
    }),
    step: prepared,
    toGroupIndex,
    toIndex: insertIndex,
    rateAdded,
    changed: true,
  };
}

export function stepLabel(step: PlanStep | { block: string }): string {
  if (isBlockRef(step)) return `block ${step.block}`;
  const path = step.path ? ` ${step.path}` : "";
  return `${step.method}${path} (${step.id})`;
}

export function stepKey(step: PlanStep | { block: string }): string {
  return isBlockRef(step) ? `block:${step.block}` : `step:${step.id}`;
}

/** Structural equality used for dirty-field comparison. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameValue(value, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => key in right && sameValue(left[key], right[key]));
  }
  return false;
}
