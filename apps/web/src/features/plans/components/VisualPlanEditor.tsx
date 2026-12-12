import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AuthProfileDto, DataSheetSummary, Executor, PlanDistribution, PlanGroup, PlanJson, PlanStage, PlanStep, StepBlock, StepSelection } from "../../../shared/api/types";
import { Button, Checkbox, Field, Input, Select, Textarea } from "../../../shared/components/ui";
import { AuthProfilePicker } from "../../environments/components/AuthProfilePicker";
import { Icon } from "../../../shared/components/Icon";
import { KeyValueEditor } from "../../../shared/components/KeyValueEditor";
import {
  EXECUTORS,
  EXECUTOR_FIELDS,
  SELECTIONS,
  TEST_TYPES,
  applyTestType,
  defaultGroup,
  defaultStep,
  isBlockRef,
  presetTimeout,
  uniqueId,
  type TestType,
} from "../services/plan";
import { classNames } from "../../../shared/lib/format";
import {
  PLAN_DND_MIME,
  dropFinalIndex,
  moveGroup,
  moveGroupStep,
  reorderToFinal,
  sameValue,
  stepKey,
  stepLabel,
  type DropTarget,
  type PlanDragPayload,
  type ReorderMenuAction,
  type ReorderMenuGroup,
} from "../services/plan-dnd";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

function GripIcon() {
  return (
    <svg viewBox="0 0 12 12" width={12} height={12} fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="4" cy="2.5" r="1.1" />
      <circle cx="8" cy="2.5" r="1.1" />
      <circle cx="4" cy="6" r="1.1" />
      <circle cx="8" cy="6" r="1.1" />
      <circle cx="4" cy="9.5" r="1.1" />
      <circle cx="8" cy="9.5" r="1.1" />
    </svg>
  );
}

function ReorderHandle({
  label,
  open,
  onOpenChange,
  dragging = false,
  onDragStart,
  onDragEnd,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
  actions = [],
  groups = [],
}: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dragging?: boolean;
  onDragStart: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  actions?: ReorderMenuAction[];
  groups?: ReorderMenuGroup[];
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const draggedRef = useRef(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const closeRef = useRef(onOpenChange);
  closeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 248;
    setPosition({
      top: Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 320)),
      left: Math.min(rect.left, Math.max(8, window.innerWidth - width - 8)),
    });
  }, [open]);

  useEffect(() => {
    if (!open || !position) return;
    const focusFrame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
    });
    function close(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      closeRef.current(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeRef.current(false);
      buttonRef.current?.focus();
    }
    function onViewportChange(event: Event) {
      if (event.type === "scroll" && event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      closeRef.current(false);
    }
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, position]);

  const allActions = [
    ...actions.map((action) => ({ ...action, heading: undefined as string | undefined })),
    ...groups.flatMap((group) => group.actions.map((action) => ({ ...action, heading: group.heading }))),
  ];

  function run(action: ReorderMenuAction) {
    if (action.disabled) return;
    action.onSelect();
    onOpenChange(false);
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (event.key === "End") next = items.length - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
    else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  }

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        draggable
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}. Press Enter for move options, or drag.`}
        title="Drag to reorder. Press Enter for move options."
        className={classNames(
          "inline-flex h-7 w-7 cursor-grab touch-none items-center justify-center rounded-md border border-white/10 bg-slate-950/40 text-slate-400 transition hover:border-sky-400/50 hover:bg-sky-400/10 hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 active:cursor-grabbing motion-reduce:transition-none",
          dragging && "border-sky-400/60 bg-sky-400/10 text-sky-200 opacity-60",
        )}
        onClick={() => {
          if (draggedRef.current) {
            draggedRef.current = false;
            return;
          }
          onOpenChange(!open);
        }}
        onPointerDown={() => {
          draggedRef.current = false;
        }}
        onDragStart={(event) => {
          draggedRef.current = true;
          event.stopPropagation();
          onOpenChange(false);
          onDragStart(event);
        }}
        onDragEnd={onDragEnd}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp" && canMoveUp && onMoveUp) {
            event.preventDefault();
            onMoveUp();
          } else if (event.key === "ArrowDown" && canMoveDown && onMoveDown) {
            event.preventDefault();
            onMoveDown();
          }
        }}
      >
        <GripIcon />
      </button>
      {open && position && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Move ${label}`}
          className="fixed z-50 max-h-80 w-[248px] overflow-y-auto rounded-lg border border-white/15 bg-slate-950/95 p-1 shadow-2xl shadow-black/50 backdrop-blur"
          style={{ top: position.top, left: position.left }}
          onKeyDown={onMenuKeyDown}
        >
          {allActions.map((action, index) => {
            const previous = allActions[index - 1];
            const showHeading = Boolean(action.heading && action.heading !== previous?.heading);
            return (
              <div key={`${action.heading ?? "action"}-${action.label}-${index}`}>
                {showHeading && (
                  <div className="px-2 pb-1 pt-2 text-[9px] font-semibold uppercase tracking-wider text-slate-500">
                    {action.heading}
                  </div>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={action.disabled}
                  className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left text-xs text-slate-200 transition hover:bg-sky-400/10 hover:text-white focus:bg-sky-400/15 focus:text-white focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none"
                  onClick={() => run(action)}
                >
                  <span>{action.label}</span>
                  {action.hint && <span className="text-[10px] leading-snug text-slate-500">{action.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DirtyField({ dirty = false, label, ...rest }: Parameters<typeof Field>[0] & { dirty?: boolean }) {
  return (
    <div
      className={classNames(
        "min-w-0 rounded-md transition-shadow duration-200 motion-reduce:transition-none",
        dirty && "shadow-[0_0_0_1px_rgba(251,191,36,0.55)]",
      )}
    >
      <Field
        label={
          dirty ? (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {label}
              <span className="rounded-sm bg-amber-400/15 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-amber-300">
                changed
              </span>
            </span>
          ) : (
            label
          )
        }
        {...rest}
      />
    </div>
  );
}

const CONTROL_TRANSITION = "transition-shadow duration-200 motion-reduce:transition-none";

function dirtyControl(dirty?: boolean): string {
  return classNames(CONTROL_TRANSITION, dirty && "shadow-[0_0_0_1px_rgba(251,191,36,0.65)]");
}

/** Declare a selected data sheet in plan.datasets so schema validation accepts the reference. */
function ensurePlanDataset(plan: PlanJson, name: string, dataSheets: DataSheetSummary[]): PlanJson {
  const existing = Array.isArray(plan.datasets) ? plan.datasets : [];
  const declared = existing.some(
    (entry) => entry !== null && typeof entry === "object" && "name" in entry && entry.name === name,
  );
  if (declared) return plan;
  const sheet = dataSheets.find((candidate) => candidate.name === name);
  const definition: Record<string, unknown> = { name };
  if (sheet) definition.columns = sheet.columns;
  return { ...plan, datasets: [...existing, definition] };
}

export function VisualPlanEditor({
  plan,
  agents = [],
  dataSheets = [],
  authProfiles = [],
  authProfilesUnavailable = false,
  onChange: onChangeProp,
}: {
  plan: PlanJson;
  agents?: Array<{ id: string; name: string; status: string; labels: Record<string, unknown> }>;
  dataSheets?: DataSheetSummary[];
  authProfiles?: AuthProfileDto[];
  authProfilesUnavailable?: boolean;
  onChange: (next: PlanJson) => void;
}) {
  const baselineRef = useRef<PlanJson>(plan);
  const lastEmittedRef = useRef<PlanJson | null>(null);
  const flipRef = useRef<HTMLDivElement>(null);
  const flipPositionsRef = useRef<Map<string, DOMRect>>(new Map());
  const flashTimerRef = useRef<number | null>(null);
  const [drag, setDrag] = useState<PlanDragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  // A parent reload (save/version load) replaces the plan object without going
  // through this editor's onChange; that is the only time the dirty baseline
  // should move. Edits keep their original baseline until the parent saves.
  useEffect(() => {
    if (lastEmittedRef.current === plan) return;
    baselineRef.current = plan;
  }, [plan]);

  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const previous = flipPositionsRef.current;
    flipPositionsRef.current = new Map();
    if (previous.size === 0 || !flipRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const cleanups: Array<() => void> = [];
    flipRef.current.querySelectorAll<HTMLElement>("[data-flip-key]").forEach((element) => {
      const key = element.dataset.flipKey;
      const before = key ? previous.get(key) : undefined;
      if (!before) return;
      const after = element.getBoundingClientRect();
      const delta = before.top - after.top;
      if (Math.abs(delta) < 1) return;
      element.style.transition = "none";
      element.style.transform = `translateY(${delta}px)`;
      const frame = requestAnimationFrame(() => {
        element.style.transition = "transform 180ms cubic-bezier(0.2, 0.7, 0.2, 1)";
        element.style.transform = "";
        const done = () => {
          element.style.transition = "";
          element.style.transform = "";
          element.removeEventListener("transitionend", done);
        };
        element.addEventListener("transitionend", done);
        window.setTimeout(done, 240);
      });
      cleanups.push(() => cancelAnimationFrame(frame));
    });
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [plan]);

  function onChange(next: PlanJson) {
    lastEmittedRef.current = next;
    onChangeProp(next);
  }

  function emit(next: PlanJson, feedback?: { flash?: string; announce?: string }) {
    onChange(next);
    if (feedback?.flash) {
      setFlashKey(feedback.flash);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setFlashKey(null);
        flashTimerRef.current = null;
      }, 220);
    }
    if (feedback?.announce) setAnnouncement(feedback.announce);
  }

  function captureFlip() {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = flipRef.current;
    if (!root) return;
    const positions = new Map<string, DOMRect>();
    root.querySelectorAll<HTMLElement>("[data-flip-key]").forEach((element) => {
      const key = element.dataset.flipKey;
      if (key) positions.set(key, element.getBoundingClientRect());
    });
    flipPositionsRef.current = positions;
  }

  const baseline = baselineRef.current;
  function baselineGroup(group: PlanGroup) {
    return baseline.groups.find((candidate) => candidate.id === group.id);
  }
  function baselineStep(step: PlanStep): PlanStep | undefined {
    for (const group of baseline.groups) {
      for (const candidate of group.steps) {
        if (!isBlockRef(candidate) && candidate.id === step.id) return candidate;
      }
    }
    for (const block of baseline.blocks ?? []) {
      for (const candidate of block.steps) {
        if (candidate.id === step.id) return candidate;
      }
    }
    for (const kind of ["setup", "teardown"] as const) {
      for (const candidate of baseline[kind] ?? []) {
        if (!isBlockRef(candidate) && candidate.id === step.id) return candidate;
      }
    }
    return undefined;
  }
  function planChanged(key: keyof PlanJson) {
    return !sameValue(plan[key], baseline[key]);
  }
  function groupChanged(group: PlanGroup, key: keyof PlanGroup) {
    const before = baselineGroup(group);
    return !before || !sameValue(group[key], before[key]);
  }
  function stepChanged(step: PlanStep, key: keyof PlanStep) {
    const before = baselineStep(step);
    return !before || !sameValue(step[key], before[key]);
  }

  function startDrag(event: React.DragEvent<HTMLButtonElement>, payload: PlanDragPayload) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(PLAN_DND_MIME, JSON.stringify(payload));
    event.dataTransfer.setData("text/plain", "");
    setOpenMenu(null);
    setDrag(payload);
    setDropTarget(null);
  }

  function endDrag() {
    setDrag(null);
    setDropTarget(null);
  }

  function applyGroupFinal(fromIndex: number, finalIndex: number) {
    const nextGroups = reorderToFinal(plan.groups, fromIndex, finalIndex);
    if (nextGroups === plan.groups) return;
    const moved = plan.groups[fromIndex];
    if (!moved) return;
    emit(
      { ...plan, groups: nextGroups },
      {
        flash: `group:${moved.id}`,
        announce: `Moved group ${moved.name} to position ${nextGroups.indexOf(moved) + 1} of ${nextGroups.length}.`,
      },
    );
  }

  function applyGroupBy(index: number, delta: number) {
    applyGroupFinal(index, index + delta);
  }

  function applyGroupDrop(fromIndex: number, targetIndex: number, position: "before" | "after") {
    const nextGroups = moveGroup(plan.groups, fromIndex, targetIndex, position);
    if (nextGroups === plan.groups) return;
    const moved = plan.groups[fromIndex];
    if (!moved) return;
    emit(
      { ...plan, groups: nextGroups },
      {
        flash: `group:${moved.id}`,
        announce: `Moved group ${moved.name} to position ${nextGroups.indexOf(moved) + 1} of ${nextGroups.length}.`,
      },
    );
  }

  function applyStepFinal(groupIndex: number, stepIndex: number, finalIndex: number) {
    const group = plan.groups[groupIndex];
    if (!group) return;
    const nextSteps = reorderToFinal(group.steps, stepIndex, finalIndex);
    if (nextSteps.every((step, index) => step === group.steps[index])) return;
    const moved = group.steps[stepIndex];
    if (!moved) return;
    captureFlip();
    emit(
      { ...plan, groups: plan.groups.map((candidate, index) => (index === groupIndex ? { ...candidate, steps: nextSteps } : candidate)) },
      {
        flash: stepKey(moved),
        announce: `Moved ${stepLabel(moved)} to position ${Math.min(finalIndex, nextSteps.length - 1) + 1} of ${nextSteps.length} in ${group.name}.`,
      },
    );
  }

  function applyStepBy(groupIndex: number, stepIndex: number, delta: number) {
    const group = plan.groups[groupIndex];
    if (!group) return;
    applyStepFinal(groupIndex, stepIndex, stepIndex + delta);
  }

  function applyStepToGroup(fromGroupIndex: number, fromIndex: number, toGroupIndex: number) {
    const result = moveGroupStep(plan.groups, fromGroupIndex, fromIndex, toGroupIndex, 0, "end");
    if (!result.ok) {
      setAnnouncement(result.reason);
      return;
    }
    if (!result.changed) return;
    const source = plan.groups[fromGroupIndex];
    const target = plan.groups[toGroupIndex];
    captureFlip();
    emit(
      { ...plan, groups: result.groups },
      {
        flash: stepKey(result.step),
        announce: `Moved ${stepLabel(result.step)} from ${source?.name ?? "group"} to ${target?.name ?? "group"}${result.rateAdded ? "; rate set to 1 for per-endpoint-rate" : ""}.`,
      },
    );
  }

  function applyStepDrop(
    source: Extract<PlanDragPayload, { kind: "step" }>,
    target: Extract<DropTarget, { kind: "step" }>,
  ) {
    if (source.scope !== target.scope) {
      setAnnouncement("Setup and teardown steps stay in their section.");
      return;
    }
    if (source.scope === "group" && target.scope === "group") {
      const targetGroup = plan.groups[target.groupIndex];
      if (!targetGroup) return;
      const result = moveGroupStep(
        plan.groups,
        source.groupIndex,
        source.index,
        target.groupIndex,
        target.index,
        target.position,
      );
      if (!result.ok) {
        setAnnouncement(result.reason);
        return;
      }
      if (!result.changed) {
        setAnnouncement(`${stepLabel(result.step)} is already there.`);
        return;
      }
      const sourceGroup = plan.groups[source.groupIndex];
      const sameGroup = source.groupIndex === target.groupIndex;
      const position = result.toIndex + 1;
      const total = result.groups[result.toGroupIndex].steps.length;
      captureFlip();
      emit(
        { ...plan, groups: result.groups },
        {
          flash: stepKey(result.step),
          announce: sameGroup
            ? `Moved ${stepLabel(result.step)} to position ${position} of ${total} in ${targetGroup.name}.`
            : `Moved ${stepLabel(result.step)} from ${sourceGroup?.name ?? "group"} to ${targetGroup.name}, position ${position} of ${total}${result.rateAdded ? ". Rate set to 1 for per-endpoint-rate." : "."}`,
        },
      );
      return;
    }
    if (source.scope === "lifecycle" && target.scope === "lifecycle") {
      if (source.lifecycle !== target.lifecycle) {
        setAnnouncement("Setup and teardown steps stay in their section.");
        return;
      }
      const steps = lifecycle(source.lifecycle);
      const moved = steps[source.index];
      if (!moved) return;
      if (source.index === target.index && target.position !== "end") {
        setAnnouncement(`${stepLabel(moved)} is already there.`);
        return;
      }
      const final =
        target.position === "end"
          ? Math.max(0, steps.length - 1)
          : dropFinalIndex(source.index, target.index, target.position);
      const nextSteps = reorderToFinal(steps, source.index, final);
      if (nextSteps.every((step, index) => step === steps[index])) {
        setAnnouncement(`${stepLabel(moved)} is already there.`);
        return;
      }
      captureFlip();
      emit(
        { ...plan, [source.lifecycle]: nextSteps } as PlanJson,
        {
          flash: stepKey(moved),
          announce: `Moved ${source.lifecycle} step ${stepLabel(moved)} to position ${Math.min(final, nextSteps.length - 1) + 1} of ${nextSteps.length}.`,
        },
      );
    }
  }

  function applyLifecycleFinal(kind: "setup" | "teardown", fromIndex: number, finalIndex: number) {
    const steps = lifecycle(kind);
    const nextSteps = reorderToFinal(steps, fromIndex, finalIndex);
    if (nextSteps.every((step, index) => step === steps[index])) return;
    const moved = steps[fromIndex];
    if (!moved) return;
    captureFlip();
    emit(
      { ...plan, [kind]: nextSteps } as PlanJson,
      {
        flash: stepKey(moved),
        announce: `Moved ${kind} step ${stepLabel(moved)} to position ${Math.min(finalIndex, nextSteps.length - 1) + 1} of ${nextSteps.length}.`,
      },
    );
  }

  function applyLifecycleBy(kind: "setup" | "teardown", index: number, delta: number) {
    applyLifecycleFinal(kind, index, index + delta);
  }

  function handleGroupDragOver(event: React.DragEvent<HTMLElement>, groupIndex: number) {
    if (!drag) return;
    if (drag.kind === "group") {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      setDropTarget({
        kind: "group",
        index: groupIndex,
        position: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
      });
      return;
    }
    if (drag.scope !== "group") return;
    const sourceStep = plan.groups[drag.groupIndex]?.steps[drag.index];
    if (!sourceStep) return;
    if (isBlockRef(sourceStep) && drag.groupIndex !== groupIndex) {
      event.dataTransfer.dropEffect = "none";
      if (dropTarget) setDropTarget(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const element = (event.target as Element).closest<HTMLElement>("[data-step-drop-index]");
    if (element && element.dataset.stepDropGroup === String(groupIndex)) {
      const index = Number(element.dataset.stepDropIndex);
      const rect = element.getBoundingClientRect();
      setDropTarget({
        kind: "step",
        scope: "group",
        groupIndex,
        index,
        position: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
      });
    } else {
      setDropTarget({
        kind: "step",
        scope: "group",
        groupIndex,
        index: plan.groups[groupIndex]?.steps.length ?? 0,
        position: "end",
      });
    }
  }

  function handleGroupDrop(event: React.DragEvent<HTMLElement>, groupIndex: number) {
    event.preventDefault();
    if (!drag) return;
    if (drag.kind === "group") {
      const rect = event.currentTarget.getBoundingClientRect();
      applyGroupDrop(drag.index, groupIndex, event.clientY < rect.top + rect.height / 2 ? "before" : "after");
    } else if (drag.scope === "group") {
      const element = (event.target as Element).closest<HTMLElement>("[data-step-drop-index]");
      if (element && element.dataset.stepDropGroup === String(groupIndex)) {
        const index = Number(element.dataset.stepDropIndex);
        const rect = element.getBoundingClientRect();
        applyStepDrop(drag, {
          kind: "step",
          scope: "group",
          groupIndex,
          index,
          position: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
        });
      } else {
        applyStepDrop(drag, {
          kind: "step",
          scope: "group",
          groupIndex,
          index: plan.groups[groupIndex]?.steps.length ?? 0,
          position: "end",
        });
      }
    }
    setDrag(null);
    setDropTarget(null);
  }

  function handleLifecycleDragOver(
    event: React.DragEvent<HTMLElement>,
    kind: "setup" | "teardown",
  ) {
    if (!drag || drag.kind !== "step" || drag.scope !== "lifecycle" || drag.lifecycle !== kind) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const element = (event.target as Element).closest<HTMLElement>("[data-step-drop-index]");
    if (element && element.dataset.stepDropLifecycle === kind) {
      const index = Number(element.dataset.stepDropIndex);
      const rect = element.getBoundingClientRect();
      setDropTarget({
        kind: "step",
        scope: "lifecycle",
        lifecycle: kind,
        index,
        position: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
      });
    } else {
      setDropTarget({
        kind: "step",
        scope: "lifecycle",
        lifecycle: kind,
        index: lifecycle(kind).length,
        position: "end",
      });
    }
  }

  function handleLifecycleDrop(event: React.DragEvent<HTMLElement>, kind: "setup" | "teardown") {
    event.preventDefault();
    if (!drag || drag.kind !== "step" || drag.scope !== "lifecycle" || drag.lifecycle !== kind) return;
    const element = (event.target as Element).closest<HTMLElement>("[data-step-drop-index]");
    if (element && element.dataset.stepDropLifecycle === kind) {
      const index = Number(element.dataset.stepDropIndex);
      const rect = element.getBoundingClientRect();
      applyStepDrop(drag, {
        kind: "step",
        scope: "lifecycle",
        lifecycle: kind,
        index,
        position: event.clientY < rect.top + rect.height / 2 ? "before" : "after",
      });
    } else {
      applyStepDrop(drag, {
        kind: "step",
        scope: "lifecycle",
        lifecycle: kind,
        index: lifecycle(kind).length,
        position: "end",
      });
    }
    setDrag(null);
    setDropTarget(null);
  }

  function clearDropIfLeft(event: React.DragEvent<HTMLElement>) {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setDropTarget(null);
  }

  function groupDropPosition(groupIndex: number): "before" | "after" | null {
    if (!dropTarget || dropTarget.kind !== "group" || dropTarget.index !== groupIndex) return null;
    return dropTarget.position;
  }

  function stepDropPosition(groupIndex: number, stepIndex: number): "before" | "after" | null {
    if (
      !dropTarget ||
      dropTarget.kind !== "step" ||
      dropTarget.scope !== "group" ||
      dropTarget.groupIndex !== groupIndex ||
      dropTarget.position === "end" ||
      dropTarget.index !== stepIndex
    ) {
      return null;
    }
    return dropTarget.position;
  }

  function groupEndDropActive(groupIndex: number) {
    return Boolean(
      dropTarget &&
        dropTarget.kind === "step" &&
        dropTarget.scope === "group" &&
        dropTarget.groupIndex === groupIndex &&
        dropTarget.position === "end",
    );
  }

  function lifecycleDropPosition(kind: "setup" | "teardown", stepIndex: number): "before" | "after" | null {
    if (
      !dropTarget ||
      dropTarget.kind !== "step" ||
      dropTarget.scope !== "lifecycle" ||
      dropTarget.lifecycle !== kind ||
      dropTarget.position === "end" ||
      dropTarget.index !== stepIndex
    ) {
      return null;
    }
    return dropTarget.position;
  }

  function lifecycleEndDropActive(kind: "setup" | "teardown") {
    return Boolean(
      dropTarget &&
        dropTarget.kind === "step" &&
        dropTarget.scope === "lifecycle" &&
        dropTarget.lifecycle === kind &&
        dropTarget.position === "end",
    );
  }

  function groupActions(groupIndex: number): ReorderMenuAction[] {
    return [
      { label: "Move group up", onSelect: () => applyGroupBy(groupIndex, -1), disabled: groupIndex === 0 },
      {
        label: "Move group down",
        onSelect: () => applyGroupBy(groupIndex, 1),
        disabled: groupIndex === plan.groups.length - 1,
      },
      { label: "Move to top", onSelect: () => applyGroupFinal(groupIndex, 0), disabled: groupIndex === 0 },
      {
        label: "Move to bottom",
        onSelect: () => applyGroupFinal(groupIndex, plan.groups.length - 1),
        disabled: groupIndex === plan.groups.length - 1,
      },
    ];
  }

  function stepActions(groupIndex: number, stepIndex: number, length: number): ReorderMenuAction[] {
    return [
      { label: "Move step up", onSelect: () => applyStepBy(groupIndex, stepIndex, -1), disabled: stepIndex === 0 },
      {
        label: "Move step down",
        onSelect: () => applyStepBy(groupIndex, stepIndex, 1),
        disabled: stepIndex === length - 1,
      },
      { label: "Move to start", onSelect: () => applyStepFinal(groupIndex, stepIndex, 0), disabled: stepIndex === 0 },
      {
        label: "Move to end",
        onSelect: () => applyStepFinal(groupIndex, stepIndex, length - 1),
        disabled: stepIndex === length - 1,
      },
    ];
  }

  function stepGroupActions(
    groupIndex: number,
    stepIndex: number,
    step: PlanStep | { block: string },
  ): ReorderMenuGroup[] {
    return [
      {
        heading: "Move to group",
        actions: plan.groups.map((group, targetIndex) => ({
          label: group.name || group.id,
          disabled: isBlockRef(step) || targetIndex === groupIndex,
          hint: isBlockRef(step)
            ? "Block references stay in their group"
            : targetIndex === groupIndex
              ? "Current group"
              : group.executor === "per-endpoint-rate" && step.rate === undefined
                ? "Sets rate to 1"
                : undefined,
          onSelect: () => applyStepToGroup(groupIndex, stepIndex, targetIndex),
        })),
      },
    ];
  }

  function lifecycleActions(
    kind: "setup" | "teardown",
    stepIndex: number,
    length: number,
  ): ReorderMenuAction[] {
    return [
      { label: "Move step up", onSelect: () => applyLifecycleBy(kind, stepIndex, -1), disabled: stepIndex === 0 },
      {
        label: "Move step down",
        onSelect: () => applyLifecycleBy(kind, stepIndex, 1),
        disabled: stepIndex === length - 1,
      },
      { label: "Move to start", onSelect: () => applyLifecycleFinal(kind, stepIndex, 0), disabled: stepIndex === 0 },
      {
        label: "Move to end",
        onSelect: () => applyLifecycleFinal(kind, stepIndex, length - 1),
        disabled: stepIndex === length - 1,
      },
    ];
  }

  function patchGroup(index: number, patch: Partial<PlanGroup>) {
    const next: PlanJson = { ...plan, groups: plan.groups.map((group, i) => (i === index ? { ...group, ...patch } : group)) };
    onChange(patch.dataset ? ensurePlanDataset(next, patch.dataset, dataSheets) : next);
  }

  function removeGroup(index: number) {
    onChange({ ...plan, groups: plan.groups.filter((_, i) => i !== index) });
  }

  function addGroup() {
    const ids = plan.groups.map((group) => group.id);
    const id = uniqueId(ids, "group");
    onChange({ ...plan, groups: [...plan.groups, defaultGroup("constant-vus", id)] });
  }

  function changeGroupStep(groupIndex: number, stepIndex: number, nextStep: PlanStep) {
    const group = plan.groups[groupIndex];
    const next: PlanJson = {
      ...plan,
      groups: plan.groups.map((candidate, i) =>
        i === groupIndex
          ? { ...group, steps: group.steps.map((step, j) => (j === stepIndex ? nextStep : step)) }
          : candidate,
      ),
    };
    onChange(nextStep.dataset ? ensurePlanDataset(next, nextStep.dataset, dataSheets) : next);
  }

  function removeGroupStep(groupIndex: number, stepIndex: number) {
    const group = plan.groups[groupIndex];
    patchGroup(groupIndex, { steps: group.steps.filter((_, i) => i !== stepIndex) });
  }

  function addGroupStep(groupIndex: number) {
    const group = plan.groups[groupIndex];
    const existing = plan.groups.flatMap((candidate) =>
      candidate.steps.filter((step): step is PlanStep => !isBlockRef(step)).map((step) => step.id),
    );
    const id = uniqueId(existing, "step");
    const step = defaultStep(id);
    patchGroup(groupIndex, {
      steps: [...group.steps, group.executor === "per-endpoint-rate" ? { ...step, rate: 1 } : step],
    });
  }

  function lifecycle(kind: "setup" | "teardown"): Array<PlanStep | { block: string }> {
    return plan[kind] ?? [];
  }

  function patchLifecycle(kind: "setup" | "teardown", steps: Array<PlanStep | { block: string }>) {
    let next: PlanJson = { ...plan, [kind]: steps };
    for (const step of steps) {
      if (!isBlockRef(step) && step.dataset) next = ensurePlanDataset(next, step.dataset, dataSheets);
    }
    onChange(next);
  }

  const distribution = plan.distribution ?? { mode: "single" as const };
  function patchDistribution(patch: Partial<PlanDistribution>) {
    onChange({ ...plan, distribution: { ...distribution, ...patch } });
  }

  function addLifecycleStep(kind: "setup" | "teardown") {
    const existing = [
      ...plan.groups.flatMap((group) =>
        group.steps.filter((step): step is PlanStep => !isBlockRef(step)).map((step) => step.id),
      ),
      ...(plan.blocks ?? []).flatMap((block) => block.steps.map((step) => step.id)),
      ...lifecycle("setup").flatMap((step) => (isBlockRef(step) ? [] : [step.id])),
      ...lifecycle("teardown").flatMap((step) => (isBlockRef(step) ? [] : [step.id])),
    ];
    const step = defaultStep(uniqueId(existing, kind));
    patchLifecycle(kind, [...lifecycle(kind), step]);
  }

  function changeExecutor(index: number, executor: string) {
    const group = plan.groups[index];
    const template = defaultGroup(executor as Executor, group.id);
    const steps =
      executor === "per-endpoint-rate"
        ? group.steps.map((step) =>
            isBlockRef(step) || step.rate !== undefined ? step : { ...step, rate: 1 },
          )
        : group.steps;
    const next: PlanGroup = {
      id: group.id,
      name: group.name,
      executor,
      steps,
      selection: group.selection ?? "sequential",
      ...(group.startTime ? { startTime: group.startTime } : {}),
      ...(group.gracefulStop ? { gracefulStop: group.gracefulStop } : {}),
      ...(group.tags ? { tags: group.tags } : {}),
      ...(group.thinkTime ? { thinkTime: group.thinkTime } : {}),
      ...(group.dataset ? { dataset: group.dataset } : {}),
      ...(group.feature ? { feature: group.feature } : {}),
      ...(group.matrix ? { matrix: true } : {}),
    };
    for (const field of EXECUTOR_FIELDS[executor] ?? []) {
      next[field] = (template as unknown as Record<string, unknown>)[field];
    }
    onChange({ ...plan, groups: plan.groups.map((candidate, i) => (i === index ? next : candidate)) });
  }

  function changeBlock(index: number, patch: Partial<StepBlock>) {
    const next: PlanJson = {
      ...plan,
      blocks: (plan.blocks ?? []).map((block, i) => (i === index ? { ...block, ...patch } : block)),
    };
    let ensured = next;
    for (const step of patch.steps ?? []) {
      if (step.dataset) ensured = ensurePlanDataset(ensured, step.dataset, dataSheets);
    }
    onChange(ensured);
  }

  function applyPreset(index: number, type: TestType) {
    const group = plan.groups[index];
    const next = applyTestType(group, type);
    onChange({
      ...plan,
      timeout: presetTimeout(plan.timeout, type),
      groups: plan.groups.map((candidate, i) => (i === index ? next : candidate)),
    });
  }

  return (
    <div ref={flipRef} className="visual-editor min-w-0">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>
      <section className="editor-section">
        <h3 className="editor-section-title">Plan basics</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <DirtyField dirty={planChanged("name")} label="Name" htmlFor="plan-name" required>
            <Input
              id="plan-name"
              value={plan.name}
              onChange={(event) => onChange({ ...plan, name: event.target.value })}
              placeholder="Checkout load test"
            />
          </DirtyField>
          <DirtyField
            dirty={planChanged("baseUrl")}
            label="Base URL"
            htmlFor="plan-base-url"
            hint="Overrides the environment base URL when set."
          >
            <Input
              id="plan-base-url"
              value={plan.baseUrl ?? ""}
              onChange={(event) => onChange({ ...plan, baseUrl: event.target.value || undefined })}
              placeholder="http://localhost:4100"
              className="mono"
            />
          </DirtyField>
          <DirtyField
            dirty={planChanged("authProfile")}
            label="Auth profile"
            htmlFor="plan-auth"
            hint="Name from the environment; per-step override available."
          >
            <Input
              id="plan-auth"
              value={plan.authProfile ?? ""}
              onChange={(event) => onChange({ ...plan, authProfile: event.target.value || undefined })}
              placeholder="Demo login"
            />
          </DirtyField>
          <DirtyField dirty={planChanged("timeout")} label="Timeout" htmlFor="plan-timeout">
            <Input id="plan-timeout" value={plan.timeout ?? ""} onChange={(event) => onChange({ ...plan, timeout: event.target.value })} placeholder="10m" className="mono" />
          </DirtyField>
          <DirtyField dirty={planChanged("requestTimeout")} label="Request timeout" htmlFor="plan-request-timeout">
            <Input id="plan-request-timeout" value={plan.requestTimeout ?? ""} onChange={(event) => onChange({ ...plan, requestTimeout: event.target.value })} placeholder="60s" className="mono" />
          </DirtyField>
          <DirtyField dirty={planChanged("warmup")} label="Warmup" htmlFor="plan-warmup" hint="Warmup requests are excluded from summaries.">
            <Input id="plan-warmup" value={plan.warmup ?? ""} onChange={(event) => onChange({ ...plan, warmup: event.target.value })} placeholder="0s" className="mono" />
          </DirtyField>
        </div>
        <DirtyField dirty={planChanged("description")} label="Description" htmlFor="plan-description">
          <Textarea
            id="plan-description"
            rows={2}
            value={plan.description ?? ""}
            onChange={(event) => onChange({ ...plan, description: event.target.value })}
            placeholder="What behaviour this plan exercises and what failure should look like."
          />
        </DirtyField>
        <DirtyField dirty={planChanged("variables")} label="Plan variables" hint="Exposed to every step as {{name}}.">
          <KeyValueEditor
            value={plan.variables ?? {}}
            onChange={(variables) => onChange({ ...plan, variables })}
            ariaLabel="Plan variables"
          />
        </DirtyField>
      </section>

      <section className="editor-section">
        <div className="editor-section-head">
          <h3 className="editor-section-title">Groups / scenarios</h3>
          <Button size="sm" variant="default" icon={<Icon name="plus" size={13} />} onClick={addGroup}>
            Add group
          </Button>
        </div>

        {plan.groups.length === 0 && <p className="muted">A plan needs at least one group. Add one to continue.</p>}

        <div className="group-editors">
          {plan.groups.map((group, groupIndex) => (
            <article
              className={classNames(
                "group-editor relative transition-[box-shadow,background-color,opacity] duration-200 motion-reduce:transition-none",
                drag?.kind === "group" && drag.index === groupIndex && "opacity-60",
                flashKey === `group:${group.id}` && "bg-sky-400/[0.04] shadow-[inset_2px_0_0_0_rgb(56_189_248)]",
              )}
              key={group.id}
              onDragOver={(event) => handleGroupDragOver(event, groupIndex)}
              onDragLeave={clearDropIfLeft}
              onDrop={(event) => handleGroupDrop(event, groupIndex)}
            >
              {groupDropPosition(groupIndex) && (
                <div
                  aria-hidden="true"
                  className={classNames(
                    "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]",
                    groupDropPosition(groupIndex) === "before" ? "top-0" : "bottom-0",
                  )}
                />
              )}
              <header className="group-editor-head flex-wrap">
                <ReorderHandle
                  label={`Reorder group ${group.name}`}
                  open={openMenu === `group:${groupIndex}`}
                  onOpenChange={(next) => setOpenMenu(next ? `group:${groupIndex}` : null)}
                  dragging={drag?.kind === "group" && drag.index === groupIndex}
                  onDragStart={(event) =>
                    startDrag(event, {
                      kind: "group",
                      index: groupIndex,
                      id: group.id,
                      label: `group ${group.name}`,
                    })
                  }
                  onDragEnd={endDrag}
                  onMoveUp={() => applyGroupBy(groupIndex, -1)}
                  onMoveDown={() => applyGroupBy(groupIndex, 1)}
                  canMoveUp={groupIndex > 0}
                  canMoveDown={groupIndex < plan.groups.length - 1}
                  actions={groupActions(groupIndex)}
                />
                <span className="group-index mono">{String(groupIndex + 1).padStart(2, "0")}</span>
                <div className="group-editor-title flex-wrap">
                  <Input
                    aria-label={`Group ${groupIndex + 1} name`}
                    value={group.name}
                    onChange={(event) => patchGroup(groupIndex, { name: event.target.value })}
                    className={classNames(
                      "group-name-input min-w-0 grow basis-full sm:basis-0",
                      dirtyControl(groupChanged(group, "name")),
                    )}
                  />
                  <Input
                    aria-label={`Group ${groupIndex + 1} id`}
                    value={group.id}
                    onChange={(event) => patchGroup(groupIndex, { id: event.target.value })}
                    className={classNames("mono group-id-input", dirtyControl(groupChanged(group, "id")))}
                  />
                </div>
                <span className="executor-tag mono">{group.executor}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove group ${group.name}`}
                  onClick={() => removeGroup(groupIndex)}
                >
                  <Icon name="trash" size={15} />
                </button>
              </header>

              <div className="grid grid-cols-1 gap-3 rounded-xl border border-white/15 bg-slate-900/50 p-3 sm:grid-cols-2 xl:grid-cols-3">
                <DirtyField dirty={groupChanged(group, "executor")} label="Executor" htmlFor={`executor-${groupIndex}`}>
                  <Select
                    id={`executor-${groupIndex}`}
                    value={group.executor}
                    onChange={(event) => changeExecutor(groupIndex, event.target.value)}
                  >
                    {EXECUTORS.map((executor) => (
                      <option key={executor.value} value={executor.value}>{executor.label}</option>
                    ))}
                  </Select>
                </DirtyField>
                <DirtyField
                  dirty={groupChanged(group, "feature")}
                  label="Feature"
                  htmlFor={`feature-${groupIndex}`}
                  hint="Endpoint group / product area."
                >
                  <Input
                    id={`feature-${groupIndex}`}
                    value={group.feature ?? ""}
                    onChange={(event) => patchGroup(groupIndex, { feature: event.target.value || undefined })}
                    placeholder="Checkout"
                  />
                </DirtyField>
                <DirtyField dirty={groupChanged(group, "selection")} label="Selection">
                  <Select
                    value={group.selection ?? "sequential"}
                    onChange={(event) =>
                      patchGroup(groupIndex, { selection: event.target.value as StepSelection })
                    }
                    aria-label={`Group ${group.name} step selection mode`}
                  >
                    {SELECTIONS.map((selection) => (
                      <option key={selection.value} value={selection.value} title={selection.hint}>
                        {selection.label}
                      </option>
                    ))}
                  </Select>
                </DirtyField>
                <DirtyField dirty={groupChanged(group, "thinkTime")} label="Think time">
                  <Input
                    value={group.thinkTime ?? ""}
                    onChange={(event) => patchGroup(groupIndex, { thinkTime: event.target.value || undefined })}
                    placeholder="0s"
                    className="mono"
                    aria-label={`Group ${group.name} think time`}
                  />
                </DirtyField>
                <DirtyField dirty={groupChanged(group, "dataset")} label="Dataset">
                  <Select
                    value={group.dataset ?? ""}
                    onChange={(event) => patchGroup(groupIndex, { dataset: event.target.value || undefined })}
                    aria-label={`Group ${group.name} dataset`}
                  >
                    <option value="">dataset (optional)</option>
                    {dataSheets.map((sheet) => (
                      <option key={sheet.id} value={sheet.name}>{sheet.name}</option>
                    ))}
                    {group.dataset && !dataSheets.some((sheet) => sheet.name === group.dataset) && (
                      <option value={group.dataset}>{group.dataset}</option>
                    )}
                  </Select>
                </DirtyField>
              </div>

              <div className="mt-3 rounded-xl border border-white/15 bg-slate-900/50 p-3">
                <ExecutorFields
                  group={group}
                  index={groupIndex}
                  dirty={(key) => groupChanged(group, key)}
                  patch={(patch) => patchGroup(groupIndex, patch)}
                />
              </div>

              <div className="group-options">
                <div
                  className={classNames(
                    "rounded-md transition-shadow duration-200 motion-reduce:transition-none",
                    groupChanged(group, "matrix") && "shadow-[0_0_0_1px_rgba(251,191,36,0.55)]",
                  )}
                >
                  <Checkbox
                    label="Matrix group"
                    hint="Participates in campaign VU/RPS overrides."
                    checked={Boolean(group.matrix)}
                    onChange={(matrix) => patchGroup(groupIndex, matrix ? { matrix: true } : { matrix: undefined })}
                  />
                </div>
              </div>

              <div className="test-type-row px-3">
                <span className="test-type-label">Load preset</span>
                {TEST_TYPES.map((type) => (
                  <button
                    key={type.value}
                    type="button"
                    className="badge badge-neutral test-type-chip"
                    title={type.hint}
                    onClick={() => applyPreset(groupIndex, type.value)}
                  >
                    {type.label}
                  </button>
                ))}
              </div>

              <div className="steps-editor mt-3 rounded-xl border border-white/15 bg-slate-900/40">
                <div className="steps-head">
                  <h4>Steps</h4>
                  <Button size="sm" variant="ghost" icon={<Icon name="plus" size={12} />} onClick={() => addGroupStep(groupIndex)}>
                    Add step
                  </Button>
                </div>
                {group.steps.length === 0 && <p className="muted">No steps. Add at least one.</p>}
                {group.steps.map((step, stepIndex) => {
                  const dragging =
                    drag?.kind === "step" &&
                    drag.scope === "group" &&
                    drag.groupIndex === groupIndex &&
                    drag.index === stepIndex;
                  const handle = (
                    <ReorderHandle
                      label={`Reorder ${isBlockRef(step) ? `block reference ${step.block}` : `step ${stepLabel(step)}`} in ${group.name}`}
                      open={openMenu === `group-step:${groupIndex}:${stepIndex}`}
                      onOpenChange={(next) => setOpenMenu(next ? `group-step:${groupIndex}:${stepIndex}` : null)}
                      dragging={dragging}
                      onDragStart={(event) =>
                        startDrag(event, {
                          kind: "step",
                          scope: "group",
                          groupIndex,
                          index: stepIndex,
                          blockRef: isBlockRef(step),
                          label: stepLabel(step),
                        })
                      }
                      onDragEnd={endDrag}
                      onMoveUp={() => applyStepBy(groupIndex, stepIndex, -1)}
                      onMoveDown={() => applyStepBy(groupIndex, stepIndex, 1)}
                      canMoveUp={stepIndex > 0}
                      canMoveDown={stepIndex < group.steps.length - 1}
                      actions={stepActions(groupIndex, stepIndex, group.steps.length)}
                      groups={stepGroupActions(groupIndex, stepIndex, step)}
                    />
                  );
                  const dropPosition = stepDropPosition(groupIndex, stepIndex);
                  if (isBlockRef(step)) {
                    return (
                      <div
                        className={classNames(
                          "block-ref-row relative transition-[box-shadow,background-color,opacity] duration-200 motion-reduce:transition-none",
                          dragging && "opacity-45",
                          flashKey === stepKey(step) && "bg-sky-400/[0.06] shadow-[inset_2px_0_0_0_rgb(56_189_248)]",
                        )}
                        key={`block:${step.block}:${stepIndex}`}
                        data-flip-key={stepKey(step)}
                        data-step-drop-index={stepIndex}
                        data-step-drop-group={groupIndex}
                      >
                        {dropPosition && (
                          <span
                            aria-hidden="true"
                            className={classNames(
                              "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]",
                              dropPosition === "before" ? "-top-px" : "-bottom-px",
                            )}
                          />
                        )}
                        {handle}
                        <span className="badge badge-info">block ref</span>
                        <span className="mono">{step.block}</span>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Remove block reference ${step.block}`}
                          onClick={() => removeGroupStep(groupIndex, stepIndex)}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    );
                  }
                  return (
                    <StepEditor
                      key={step.id}
                      step={step}
                      groupName={group.name}
                      dataSheets={dataSheets}
                      authProfiles={authProfiles}
                      authProfilesUnavailable={authProfilesUnavailable}
                      perEndpointRate={group.executor === "per-endpoint-rate"}
                      dirty={(key) => stepChanged(step, key)}
                      flash={flashKey === stepKey(step)}
                      dragging={dragging}
                      dragHandle={handle}
                      dropIndex={stepIndex}
                      dropGroupIndex={groupIndex}
                      dropPosition={dropPosition}
                      onChange={(next) => changeGroupStep(groupIndex, stepIndex, next)}
                      onRemove={() => removeGroupStep(groupIndex, stepIndex)}
                    />
                  );
                })}
                {drag?.kind === "step" && drag.scope === "group" && drag.groupIndex === groupIndex && (
                  <div
                    className={classNames(
                      "relative h-2 rounded transition-colors duration-150 motion-reduce:transition-none",
                      groupEndDropActive(groupIndex) && "bg-sky-400/15",
                    )}
                  >
                    {groupEndDropActive(groupIndex) && (
                      <span className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]" />
                    )}
                  </div>
                )}
              </div>
            </article>
          ))}
        </div>
      </section>

      <section className="editor-section">
        <h3 className="editor-section-title">Setup &amp; teardown</h3>
        <p className="section-hint">
          Run once per test, before and after every group. Setup extractions are passed to teardown.
        </p>
        {(["setup", "teardown"] as const).map((kind) => (
          <article
            className="group-editor relative"
            key={kind}
            onDragOver={(event) => handleLifecycleDragOver(event, kind)}
            onDragLeave={clearDropIfLeft}
            onDrop={(event) => handleLifecycleDrop(event, kind)}
          >
            <header className="group-editor-head flex-wrap">
              <span className="group-index mono">{kind === "setup" ? "S" : "T"}</span>
              <div className="group-editor-title">
                <h4>{kind === "setup" ? "Setup" : "Teardown"}</h4>
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="plus" size={12} />}
                onClick={() => addLifecycleStep(kind)}
              >
                Add step
              </Button>
            </header>
            {lifecycle(kind).length === 0 && <p className="muted">No {kind} steps.</p>}
            {lifecycle(kind).map((step, stepIndex) => {
              const dragging =
                drag?.kind === "step" &&
                drag.scope === "lifecycle" &&
                drag.lifecycle === kind &&
                drag.index === stepIndex;
              const handle = (
                <ReorderHandle
                  label={`Reorder ${kind} ${isBlockRef(step) ? `block reference ${step.block}` : `step ${stepLabel(step)}`}`}
                  open={openMenu === `${kind}:${stepIndex}`}
                  onOpenChange={(next) => setOpenMenu(next ? `${kind}:${stepIndex}` : null)}
                  dragging={dragging}
                  onDragStart={(event) =>
                    startDrag(event, {
                      kind: "step",
                      scope: "lifecycle",
                      lifecycle: kind,
                      index: stepIndex,
                      blockRef: isBlockRef(step),
                      label: stepLabel(step),
                    })
                  }
                  onDragEnd={endDrag}
                  onMoveUp={() => applyLifecycleBy(kind, stepIndex, -1)}
                  onMoveDown={() => applyLifecycleBy(kind, stepIndex, 1)}
                  canMoveUp={stepIndex > 0}
                  canMoveDown={stepIndex < lifecycle(kind).length - 1}
                  actions={lifecycleActions(kind, stepIndex, lifecycle(kind).length)}
                />
              );
              const dropPosition = lifecycleDropPosition(kind, stepIndex);
              if (isBlockRef(step)) {
                return (
                  <div
                    className={classNames(
                      "block-ref-row relative transition-[box-shadow,background-color,opacity] duration-200 motion-reduce:transition-none",
                      dragging && "opacity-45",
                      flashKey === stepKey(step) && "bg-sky-400/[0.06] shadow-[inset_2px_0_0_0_rgb(56_189_248)]",
                    )}
                    key={`${kind}:block:${step.block}:${stepIndex}`}
                    data-flip-key={stepKey(step)}
                    data-step-drop-index={stepIndex}
                    data-step-drop-lifecycle={kind}
                  >
                    {dropPosition && (
                      <span
                        aria-hidden="true"
                        className={classNames(
                          "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]",
                          dropPosition === "before" ? "-top-px" : "-bottom-px",
                        )}
                      />
                    )}
                    {handle}
                    <span className="badge badge-info">block ref</span>
                    <span className="mono">{step.block}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${kind} block reference ${step.block}`}
                      onClick={() =>
                        patchLifecycle(kind, lifecycle(kind).filter((_, index) => index !== stepIndex))
                      }
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                );
              }
              return (
                <StepEditor
                  key={`${kind}:${step.id}`}
                  step={step}
                  groupName={kind}
                  dataSheets={dataSheets}
                  authProfiles={authProfiles}
                  authProfilesUnavailable={authProfilesUnavailable}
                  dirty={(key) => stepChanged(step, key)}
                  flash={flashKey === stepKey(step)}
                  dragging={dragging}
                  dragHandle={handle}
                  dropIndex={stepIndex}
                  dropLifecycle={kind}
                  dropPosition={dropPosition}
                  onChange={(next) =>
                    patchLifecycle(
                      kind,
                      lifecycle(kind).map((candidate, index) => (index === stepIndex ? next : candidate)),
                    )
                  }
                  onRemove={() =>
                    patchLifecycle(kind, lifecycle(kind).filter((_, index) => index !== stepIndex))
                  }
                />
              );
            })}
            {drag?.kind === "step" && drag.scope === "lifecycle" && drag.lifecycle === kind && (
              <div
                className={classNames(
                  "relative mx-2 h-2 rounded transition-colors duration-150 motion-reduce:transition-none",
                  lifecycleEndDropActive(kind) && "bg-sky-400/15",
                )}
              >
                {lifecycleEndDropActive(kind) && (
                  <span className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]" />
                )}
              </div>
            )}
          </article>
        ))}
      </section>

      <section className="editor-section">
        <h3 className="editor-section-title">Agent distribution</h3>
        <p className="section-hint">
          Single runs use one agent. All/selected modes split one run into k6 execution segments
          across agents; metrics merge into one summary.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Mode" htmlFor="plan-distribution">
            <Select
              id="plan-distribution"
              value={distribution.mode}
              onChange={(event) =>
                patchDistribution({
                  mode: event.target.value as PlanDistribution["mode"],
                  ...(event.target.value === "single" ? { agentIds: undefined, shards: undefined } : {}),
                })
              }
            >
              <option value="single">Single agent</option>
              <option value="all">All matching agents</option>
              <option value="agents">Selected agents</option>
            </Select>
          </Field>
          {distribution.mode !== "single" && (
            <Field label="Shards" htmlFor="plan-shards" hint="Optional. Defaults to the number of matching online agents.">
              <Input
                id="plan-shards"
                type="number"
                min={1}
                max={16}
                value={distribution.shards ?? ""}
                placeholder="auto"
                className="mono"
                onChange={(event) =>
                  patchDistribution({
                    shards: event.target.value ? Math.max(1, Math.min(16, Number(event.target.value))) : undefined,
                  })
                }
              />
            </Field>
          )}
        </div>
        {distribution.mode === "agents" && (
          <div className="distribution-agents">
            {agents.length === 0 && <p className="muted">No agents registered.</p>}
            {agents.map((agent) => {
              const selected = (distribution.agentIds ?? []).includes(agent.id);
              return (
                <Checkbox
                  key={agent.id}
                  label={`${agent.name} · ${agent.status}`}
                  hint={Object.keys(agent.labels).length > 0 ? JSON.stringify(agent.labels) : undefined}
                  checked={selected}
                  onChange={(checked) => {
                    const ids = new Set(distribution.agentIds ?? []);
                    if (checked) ids.add(agent.id);
                    else ids.delete(agent.id);
                    patchDistribution({ agentIds: [...ids] });
                  }}
                />
              );
            })}
          </div>
        )}
      </section>

      {(plan.blocks?.length ?? 0) > 0 && (
        <section className="editor-section">
          <h3 className="editor-section-title">Shared blocks</h3>
          <p className="section-hint">Blocks are reusable step sequences referenced from groups.</p>
          {plan.blocks?.map((block, blockIndex) => (
            <article className="group-editor block-editor" key={block.id}>
              <header className="group-editor-head flex-wrap">
                <span className="group-index mono">B{blockIndex + 1}</span>
                <div className="group-editor-title">
                  <Input
                    aria-label={`Block ${blockIndex + 1} name`}
                    value={block.name ?? ""}
                    onChange={(event) => changeBlock(blockIndex, { name: event.target.value })}
                    placeholder={block.id}
                    className="group-name-input min-w-0 flex-1"
                  />
                  <Input
                    aria-label={`Block ${blockIndex + 1} id`}
                    value={block.id}
                    onChange={(event) => changeBlock(blockIndex, { id: event.target.value })}
                    className="mono group-id-input"
                  />
                </div>
              </header>
              {block.steps.map((step, stepIndex) => (
                <StepEditor
                  key={`${step.id}-${stepIndex}`}
                  step={step}
                  groupName={block.name ?? block.id}
                  dataSheets={dataSheets}
                  authProfiles={authProfiles}
                  authProfilesUnavailable={authProfilesUnavailable}
                  onChange={(next) =>
                    changeBlock(blockIndex, {
                      steps: block.steps.map((candidate, i) => (i === stepIndex ? next : candidate)),
                    })
                  }
                  onRemove={() =>
                    changeBlock(blockIndex, { steps: block.steps.filter((_, i) => i !== stepIndex) })
                  }
                />
              ))}
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="plus" size={12} />}
                onClick={() => {
                  const existing = (plan.blocks ?? []).flatMap((candidate) => candidate.steps.map((step) => step.id));
                  changeBlock(blockIndex, { steps: [...block.steps, defaultStep(uniqueId(existing, "step"))] });
                }}
              >
                Add block step
              </Button>
            </article>
          ))}
        </section>
      )}

      <div className="editor-note">
        <Icon name="code" size={14} />
        Datasets, SLOs and abort thresholds are edited in the JSON tab. They stay in sync with this visual editor.
      </div>
    </div>
  );
}

function ExecutorFields({
  group,
  index,
  patch,
  dirty,
}: {
  group: PlanGroup;
  index: number;
  patch: (patch: Partial<PlanGroup>) => void;
  dirty?: (key: keyof PlanGroup) => boolean;
}) {
  const id = (name: string) => `group-${index}-${name}`;
  const number = (name: string, label: string, min = 0) => (
    <DirtyField dirty={dirty?.(name as keyof PlanGroup)} label={label} htmlFor={id(name)}>
      <Input
        id={id(name)}
        type="number"
        min={min}
        value={Number(group[name] ?? 0)}
        onChange={(event) => patch({ [name]: Number(event.target.value) })}
        className="mono"
      />
    </DirtyField>
  );
  const duration = (name: string, label: string) => (
    <DirtyField
      dirty={dirty?.(name as keyof PlanGroup)}
      label={label}
      htmlFor={id(name)}
      hint={name === "timeUnit" ? "Rate is per this unit. Defaults to 1s." : "e.g. 30s, 5m, 500ms"}
    >
      <Input
        id={id(name)}
        value={String(group[name] ?? (name === "timeUnit" ? "1s" : ""))}
        onChange={(event) => patch({ [name]: event.target.value })}
        className="mono"
        placeholder={name === "timeUnit" ? "1s" : "30s"}
      />
    </DirtyField>
  );

  const stages = (label: string, startLabel: string, startField: "startVUs" | "startRate") => (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {number(startField, startLabel)}
        {number("preAllocatedVUs", "Pre-allocated VUs", 1)}
        {number("maxVUs", "Max VUs", 1)}
      </div>
      <StageEditor
        stages={group.stages ?? []}
        onChange={(next) => patch({ stages: next })}
        label={label}
        dirty={dirty?.("stages")}
      />
    </>
  );

  switch (group.executor) {
    case "constant-vus":
      return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">{number("vus", "VUs", 1)}{duration("duration", "Duration")}</div>;
    case "ramping-vus":
      return (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {number("startVUs", "Start VUs")}
            {duration("gracefulRampDown", "Graceful ramp-down")}
          </div>
          <StageEditor stages={group.stages ?? []} onChange={(next) => patch({ stages: next })} label="Ramp stages" />
        </>
      );
    case "constant-arrival-rate":
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {number("rate", "Rate", 1)}
          {duration("timeUnit", "Per time unit")}
          {duration("duration", "Duration")}
          {number("preAllocatedVUs", "Pre-allocated VUs", 1)}
          {number("maxVUs", "Max VUs", 1)}
        </div>
      );
    case "ramping-arrival-rate":
      return stages("Rate stages", "Start rate", "startRate");
    case "per-vu-iterations":
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {number("vus", "VUs", 1)}
          {number("iterations", "Iterations", 1)}
          {duration("maxDuration", "Max duration")}
        </div>
      );
    case "shared-iterations":
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {number("vus", "VUs", 1)}
          {number("iterations", "Iterations", 1)}
          {duration("maxDuration", "Max duration")}
        </div>
      );
    default:
      return null;
  }
}

function StageEditor({
  stages,
  onChange,
  label,
  dirty = false,
}: {
  stages: PlanStage[];
  onChange: (stages: PlanStage[]) => void;
  label: string;
  dirty?: boolean;
}) {
  return (
    <div
      className={classNames(
        "stage-editor mt-3 px-0! rounded-md transition-shadow duration-200 motion-reduce:transition-none",
        dirty && "shadow-[0_0_0_1px_rgba(251,191,36,0.55)]",
      )}
    >
      <div className="stage-head">
        <span className="field-label">{label}</span>
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon name="plus" size={12} />}
          onClick={() => onChange([...stages, { target: 10, duration: "30s" }])}
        >
          Add stage
        </Button>
      </div>
      {stages.length === 0 && <p className="muted">No stages.</p>}
      {stages.map((stage, index) => (
        <div className="stage-row" key={index}>
          <span className="stage-index mono">{index + 1}</span>
          <label className="inline-label">
            <span>target</span>
            <Input
              type="number"
              min={0}
              value={stage.target}
              onChange={(event) =>
                onChange(stages.map((candidate, i) => (i === index ? { ...candidate, target: Number(event.target.value) } : candidate)))
              }
              className="mono"
              aria-label={`Stage ${index + 1} target`}
            />
          </label>
          <label className="inline-label">
            <span>duration</span>
            <Input
              value={stage.duration}
              onChange={(event) =>
                onChange(stages.map((candidate, i) => (i === index ? { ...candidate, duration: event.target.value } : candidate)))
              }
              className="mono"
              aria-label={`Stage ${index + 1} duration`}
            />
          </label>
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove stage ${index + 1}`}
            onClick={() => onChange(stages.filter((_, i) => i !== index))}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

function bodyToText(body: unknown, bodyType: string | undefined): string {
  if (body === undefined || body === null) return "";
  if (bodyType === "json" || typeof body === "object") {
    try {
      return JSON.stringify(body, null, 2);
    } catch {
      return String(body);
    }
  }
  return String(body);
}

function BodyEditor({
  step,
  dataSheets,
  dirty = false,
  onChange,
}: {
  step: PlanStep;
  dataSheets: DataSheetSummary[];
  dirty?: boolean;
  onChange: (patch: Partial<PlanStep>) => void;
}) {
  const [draft, setDraft] = useState(() => bodyToText(step.body, step.bodyType));
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft(bodyToText(step.body, step.bodyType));
    setError(null);
  }, [step.body, step.bodyType]);

  if (!step.bodyType || step.bodyType === "none") return null;

  const selectedSheet = step.dataset ? dataSheets.find((sheet) => sheet.name === step.dataset) : undefined;
  const columns = selectedSheet
    ? selectedSheet.columns
    : Array.from(new Set(dataSheets.flatMap((sheet) => sheet.columns)));

  function commit() {
    if (!draft.trim()) {
      onChange({ body: undefined });
      setError(null);
      return;
    }
    if (step.bodyType === "json") {
      try {
        onChange({ body: JSON.parse(draft) });
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Invalid JSON");
      }
      return;
    }
    onChange({ body: draft });
    setError(null);
  }

  function insertAtCursor(text: string, at?: number) {
    const node = textareaRef.current;
    const start = at ?? node?.selectionStart ?? draft.length;
    const end = at ?? node?.selectionEnd ?? start;
    setDraft(draft.slice(0, start) + text + draft.slice(end));
    setError(null);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      const cursor = start + text.length;
      target.focus();
      target.setSelectionRange(cursor, cursor);
    });
  }

  function dropOffset(event: React.DragEvent<HTMLTextAreaElement>): number | undefined {
    const node = event.currentTarget;
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
    if (range && node.contains(range.startContainer)) {
      const prefix = document.createRange();
      prefix.selectNodeContents(node);
      prefix.setEnd(range.startContainer, range.startOffset);
      return prefix.toString().length;
    }
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (position && node.contains(position.offsetNode)) {
      const prefix = document.createRange();
      prefix.selectNodeContents(node);
      prefix.setEnd(position.offsetNode, position.offset);
      return prefix.toString().length;
    }
    return undefined;
  }

  return (
    <div className="body-editor">
      {columns.length > 0 && (
        <div className="body-columns">
          <div className="body-columns-head">
            <span className="field-label">{step.dataset ? `${step.dataset} columns` : "Data sheet columns"}</span>
            <span className="muted">drag or click to insert at the cursor</span>
          </div>
          <div className="column-chips">
            {columns.map((column) => {
              const token = `{{${column}}}`;
              return (
                <button
                  key={column}
                  type="button"
                  className="column-chip mono"
                  draggable
                  title={`Insert ${token}`}
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/plain", token);
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() => insertAtCursor(token)}
                >
                  {token}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <Textarea
        ref={textareaRef}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onDrop={(event) => {
          if (event.dataTransfer.types.includes(PLAN_DND_MIME)) return;
          event.preventDefault();
          const text = event.dataTransfer.getData("text/plain");
          if (text) insertAtCursor(text, dropOffset(event));
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(PLAN_DND_MIME)) event.preventDefault();
        }}
        rows={step.bodyType === "json" ? 4 : 3}
        className={classNames("mono", dirtyControl(dirty), error && "input-invalid")}
        aria-label={`Request body for step ${step.id}`}
        aria-invalid={Boolean(error)}
        placeholder={step.bodyType === "json" ? '{ "productId": 1 }' : "request body"}
        spellCheck={false}
      />
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}

function StepEditor({
  step,
  groupName,
  dataSheets,
  authProfiles,
  authProfilesUnavailable = false,
  perEndpointRate = false,
  dirty,
  flash = false,
  dragging = false,
  dragHandle,
  dropIndex,
  dropGroupIndex,
  dropLifecycle,
  dropPosition,
  onChange,
  onRemove,
}: {
  step: PlanStep;
  groupName: string;
  dataSheets: DataSheetSummary[];
  authProfiles: AuthProfileDto[];
  authProfilesUnavailable?: boolean;
  perEndpointRate?: boolean;
  dirty?: (key: keyof PlanStep) => boolean;
  flash?: boolean;
  dragging?: boolean;
  dragHandle?: React.ReactNode;
  dropIndex?: number;
  dropGroupIndex?: number;
  dropLifecycle?: "setup" | "teardown";
  dropPosition?: "before" | "after" | null;
  onChange: (next: PlanStep) => void;
  onRemove: () => void;
}) {
  const weight = step.weight ?? 1;
  function patch(patchValue: Partial<PlanStep>) {
    onChange({ ...step, ...patchValue });
  }

  return (
    <div
      className={classNames(
        "step-editor relative rounded-md transition-[box-shadow,background-color,opacity] duration-200 motion-reduce:transition-none",
        dragging && "opacity-45",
        flash && "bg-sky-400/[0.06] shadow-[inset_2px_0_0_0_rgb(56_189_248)]",
      )}
      data-flip-key={`step:${step.id}`}
      data-step-drop-index={dropIndex}
      data-step-drop-group={dropGroupIndex}
      data-step-drop-lifecycle={dropLifecycle}
    >
      {dropPosition && (
        <span
          aria-hidden="true"
          className={classNames(
            "pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]",
            dropPosition === "before" ? "-top-px" : "-bottom-px",
          )}
        />
      )}
      <div className="step-row max-[900px]:grid-cols-2!">
        <Input
          aria-label={`Step id in ${groupName}`}
          value={step.id}
          onChange={(event) => patch({ id: event.target.value })}
          className={classNames("mono step-id-input", dirtyControl(dirty?.("id")))}
          placeholder="step-id"
        />
        <Select
          aria-label={`Method for ${step.id}`}
          value={step.method}
          onChange={(event) => patch({ method: event.target.value })}
          className={dirtyControl(dirty?.("method"))}
        >
          {METHODS.map((method) => <option key={method} value={method}>{method}</option>)}
        </Select>
        <Input
          aria-label={`Path for ${step.id}`}
          value={step.path}
          onChange={(event) => patch({ path: event.target.value })}
          className={classNames("mono step-path-input", dirtyControl(dirty?.("path")))}
          placeholder="/path"
        />
        <label className="inline-label weight-label">
          <span>weight</span>
          <Input
            type="number"
            min={0.01}
            step={0.1}
            value={weight}
            onChange={(event) => patch({ weight: Number(event.target.value) })}
            className={classNames("mono", dirtyControl(dirty?.("weight")))}
            aria-label={`Weight for ${step.id}`}
          />
        </label>
        <Select
          aria-label={`Body type for ${step.id}`}
          value={step.bodyType ?? "none"}
          onChange={(event) => {
            const bodyType = event.target.value as PlanStep["bodyType"];
            patch(bodyType === "none" ? { bodyType, body: undefined } : { bodyType });
          }}
          className={dirtyControl(dirty?.("bodyType"))}
        >
          <option value="none">no body</option>
          <option value="json">json</option>
          <option value="text">text</option>
          <option value="form">form</option>
        </Select>
        <button type="button" className="icon-btn" aria-label={`Remove step ${step.id}`} onClick={onRemove}>
          <Icon name="trash" size={14} />
        </button>
      </div>
      <div className="step-row step-row-secondary max-[900px]:grid-cols-2!">
        {dragHandle && <div className="flex items-center">{dragHandle}</div>}
        {perEndpointRate && (
          <label className="inline-label weight-label">
            <span>rate</span>
            <Input
              type="number"
              min={1}
              step={1}
              value={step.rate ?? 1}
              onChange={(event) => patch({ rate: Math.max(1, Number(event.target.value) || 1) })}
              className={classNames("mono", dirtyControl(dirty?.("rate")))}
              aria-label={`Requests per time unit for ${step.id}`}
            />
          </label>
        )}
        <Input
          aria-label={`Think time for ${step.id}`}
          value={step.thinkTime ?? ""}
          onChange={(event) => patch({ thinkTime: event.target.value || undefined })}
          placeholder="think time (optional)"
          className={classNames("mono step-small-input", dirtyControl(dirty?.("thinkTime")))}
        />
        <AuthProfilePicker
          ariaLabel={`Auth profile for ${step.id}`}
          value={step.authProfile}
          profiles={authProfiles}
          unavailable={authProfilesUnavailable}
          onChange={(authProfile) => patch({ authProfile })}
          placeholder="auth profile (plan default)"
          className={classNames("step-small-input", dirtyControl(dirty?.("authProfile")))}
        />
        <Select
          aria-label={`Dataset for ${step.id}`}
          value={step.dataset ?? ""}
          onChange={(event) => patch({ dataset: event.target.value || undefined })}
          className={classNames("step-small-input", dirtyControl(dirty?.("dataset")))}
        >
          <option value="">dataset (optional)</option>
          {dataSheets.map((sheet) => (
            <option key={sheet.id} value={sheet.name}>{sheet.name}</option>
          ))}
          {step.dataset && !dataSheets.some((sheet) => sheet.name === step.dataset) && (
            <option value={step.dataset}>{step.dataset}</option>
          )}
        </Select>
        <Input
          aria-label={`Name override for ${step.id}`}
          value={step.name ?? ""}
          onChange={(event) => patch({ name: event.target.value || undefined })}
          placeholder="display name (optional)"
          className={classNames("step-small-input", dirtyControl(dirty?.("name")))}
        />
      </div>
      <BodyEditor step={step} dataSheets={dataSheets} dirty={Boolean(dirty?.("body"))} onChange={patch} />
    </div>
  );
}
