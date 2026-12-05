import { useEffect, useRef, useState } from "react";
import type { AuthProfileDto, DataSheetSummary, Executor, PlanDistribution, PlanGroup, PlanJson, PlanStage, PlanStep, StepBlock, StepSelection } from "../api/types";
import { Button, Checkbox, Field, Input, Select, Textarea } from "./ui";
import { AuthProfilePicker } from "./AuthProfilePicker";
import { Icon } from "./Icon";
import { KeyValueEditor } from "./KeyValueEditor";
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
} from "../lib/plan";
import { classNames } from "../lib/format";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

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
  onChange,
}: {
  plan: PlanJson;
  agents?: Array<{ id: string; name: string; status: string; labels: Record<string, unknown> }>;
  dataSheets?: DataSheetSummary[];
  authProfiles?: AuthProfileDto[];
  authProfilesUnavailable?: boolean;
  onChange: (next: PlanJson) => void;
}) {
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

  function moveGroup(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= plan.groups.length) return;
    const groups = [...plan.groups];
    [groups[index], groups[target]] = [groups[target], groups[index]];
    onChange({ ...plan, groups });
  }

  function moveGroupStep(groupIndex: number, stepIndex: number, delta: -1 | 1) {
    const group = plan.groups[groupIndex];
    const target = stepIndex + delta;
    if (target < 0 || target >= group.steps.length) return;
    const steps = [...group.steps];
    [steps[stepIndex], steps[target]] = [steps[target], steps[stepIndex]];
    patchGroup(groupIndex, { steps });
  }

  return (
    <div className="visual-editor min-w-0">
      <section className="editor-section">
        <h3 className="editor-section-title">Plan basics</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <Field label="Name" htmlFor="plan-name" required>
            <Input
              id="plan-name"
              value={plan.name}
              onChange={(event) => onChange({ ...plan, name: event.target.value })}
              placeholder="Checkout load test"
            />
          </Field>
          <Field label="Base URL" htmlFor="plan-base-url" hint="Overrides the environment base URL when set.">
            <Input
              id="plan-base-url"
              value={plan.baseUrl ?? ""}
              onChange={(event) => onChange({ ...plan, baseUrl: event.target.value || undefined })}
              placeholder="http://localhost:4100"
              className="mono"
            />
          </Field>
          <Field label="Auth profile" htmlFor="plan-auth" hint="Name from the environment; per-step override available.">
            <Input
              id="plan-auth"
              value={plan.authProfile ?? ""}
              onChange={(event) => onChange({ ...plan, authProfile: event.target.value || undefined })}
              placeholder="Demo login"
            />
          </Field>
          <Field label="Timeout" htmlFor="plan-timeout">
            <Input id="plan-timeout" value={plan.timeout ?? ""} onChange={(event) => onChange({ ...plan, timeout: event.target.value })} placeholder="10m" className="mono" />
          </Field>
          <Field label="Request timeout" htmlFor="plan-request-timeout">
            <Input id="plan-request-timeout" value={plan.requestTimeout ?? ""} onChange={(event) => onChange({ ...plan, requestTimeout: event.target.value })} placeholder="60s" className="mono" />
          </Field>
          <Field label="Warmup" htmlFor="plan-warmup" hint="Warmup requests are excluded from summaries.">
            <Input id="plan-warmup" value={plan.warmup ?? ""} onChange={(event) => onChange({ ...plan, warmup: event.target.value })} placeholder="0s" className="mono" />
          </Field>
        </div>
        <Field label="Description" htmlFor="plan-description">
          <Textarea
            id="plan-description"
            rows={2}
            value={plan.description ?? ""}
            onChange={(event) => onChange({ ...plan, description: event.target.value })}
            placeholder="What behaviour this plan exercises and what failure should look like."
          />
        </Field>
        <Field label="Plan variables" hint="Exposed to every step as {{name}}.">
          <KeyValueEditor
            value={plan.variables ?? {}}
            onChange={(variables) => onChange({ ...plan, variables })}
            ariaLabel="Plan variables"
          />
        </Field>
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
            <article className="group-editor" key={`${group.id}-${groupIndex}`}>
              <header className="group-editor-head flex-wrap">
                <span className="group-index mono">{String(groupIndex + 1).padStart(2, "0")}</span>
                <div className="group-editor-title flex-wrap">
                  <Input
                    aria-label={`Group ${groupIndex + 1} name`}
                    value={group.name}
                    onChange={(event) => patchGroup(groupIndex, { name: event.target.value })}
                    className="group-name-input min-w-0 grow basis-full sm:basis-0"
                  />
                  <Input
                    aria-label={`Group ${groupIndex + 1} id`}
                    value={group.id}
                    onChange={(event) => patchGroup(groupIndex, { id: event.target.value })}
                    className="mono group-id-input"
                  />
                </div>
                <span className="executor-tag mono">{group.executor}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/10 text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-30"
                    aria-label={`Move group ${group.name} up`}
                    disabled={groupIndex === 0}
                    onClick={() => moveGroup(groupIndex, -1)}
                  >
                    <Icon name="arrowUp" size={13} />
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/10 text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-30"
                    aria-label={`Move group ${group.name} down`}
                    disabled={groupIndex === plan.groups.length - 1}
                    onClick={() => moveGroup(groupIndex, 1)}
                  >
                    <Icon name="arrowDown" size={13} />
                  </button>
                </div>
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
                <Field label="Executor" htmlFor={`executor-${groupIndex}`}>
                  <Select
                    id={`executor-${groupIndex}`}
                    value={group.executor}
                    onChange={(event) => changeExecutor(groupIndex, event.target.value)}
                  >
                    {EXECUTORS.map((executor) => (
                      <option key={executor.value} value={executor.value}>{executor.label}</option>
                    ))}
                  </Select>
                </Field>
                <Field label="Feature" htmlFor={`feature-${groupIndex}`} hint="Endpoint group / product area.">
                  <Input
                    id={`feature-${groupIndex}`}
                    value={group.feature ?? ""}
                    onChange={(event) => patchGroup(groupIndex, { feature: event.target.value || undefined })}
                    placeholder="Checkout"
                  />
                </Field>
                <Field label="Selection">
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
                </Field>
                <Field label="Think time">
                  <Input
                    value={group.thinkTime ?? ""}
                    onChange={(event) => patchGroup(groupIndex, { thinkTime: event.target.value || undefined })}
                    placeholder="0s"
                    className="mono"
                    aria-label={`Group ${group.name} think time`}
                  />
                </Field>
                <Field label="Dataset">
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
                </Field>
              </div>

              <div className="mt-3 rounded-xl border border-white/15 bg-slate-900/50 p-3">
                <ExecutorFields group={group} index={groupIndex} patch={(patch) => patchGroup(groupIndex, patch)} />
              </div>

              <div className="group-options">
                <Checkbox
                  label="Matrix group"
                  hint="Participates in campaign VU/RPS overrides."
                  checked={Boolean(group.matrix)}
                  onChange={(matrix) => patchGroup(groupIndex, matrix ? { matrix: true } : { matrix: undefined })}
                />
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
                {group.steps.map((step, stepIndex) =>
                  isBlockRef(step) ? (
                    <div className="block-ref-row" key={`block-${step.block}-${stepIndex}`}>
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
                  ) : (
                    <StepEditor
                      key={`${step.id}-${stepIndex}`}
                      step={step}
                      groupName={group.name}
                      dataSheets={dataSheets}
                      authProfiles={authProfiles}
                      authProfilesUnavailable={authProfilesUnavailable}
                      perEndpointRate={group.executor === "per-endpoint-rate"}
                      onChange={(next) => changeGroupStep(groupIndex, stepIndex, next)}
                      onRemove={() => removeGroupStep(groupIndex, stepIndex)}
                      onMoveUp={() => moveGroupStep(groupIndex, stepIndex, -1)}
                      onMoveDown={() => moveGroupStep(groupIndex, stepIndex, 1)}
                      canMoveUp={stepIndex > 0}
                      canMoveDown={stepIndex < group.steps.length - 1}
                    />
                  ),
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
          <article className="group-editor" key={kind}>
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
            {lifecycle(kind).map((step, stepIndex) =>
              isBlockRef(step) ? (
                <div className="block-ref-row" key={`${kind}-block-${step.block}-${stepIndex}`}>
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
              ) : (
                <StepEditor
                  key={`${kind}-${step.id}-${stepIndex}`}
                  step={step}
                  groupName={kind}
                  dataSheets={dataSheets}
                  authProfiles={authProfiles}
                  authProfilesUnavailable={authProfilesUnavailable}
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
              ),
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
}: {
  group: PlanGroup;
  index: number;
  patch: (patch: Partial<PlanGroup>) => void;
}) {
  const id = (name: string) => `group-${index}-${name}`;
  const number = (name: string, label: string, min = 0) => (
    <Field label={label} htmlFor={id(name)}>
      <Input
        id={id(name)}
        type="number"
        min={min}
        value={Number(group[name] ?? 0)}
        onChange={(event) => patch({ [name]: Number(event.target.value) })}
        className="mono"
      />
    </Field>
  );
  const duration = (name: string, label: string) => (
    <Field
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
    </Field>
  );

  const stages = (label: string, startLabel: string, startField: "startVUs" | "startRate") => (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {number(startField, startLabel)}
        {number("preAllocatedVUs", "Pre-allocated VUs", 1)}
        {number("maxVUs", "Max VUs", 1)}
      </div>
      <StageEditor stages={group.stages ?? []} onChange={(next) => patch({ stages: next })} label={label} />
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
}: {
  stages: PlanStage[];
  onChange: (stages: PlanStage[]) => void;
  label: string;
}) {
  return (
    <div className="stage-editor mt-3 px-0!">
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
  onChange,
}: {
  step: PlanStep;
  dataSheets: DataSheetSummary[];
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
          event.preventDefault();
          const text = event.dataTransfer.getData("text/plain");
          if (text) insertAtCursor(text, dropOffset(event));
        }}
        onDragOver={(event) => event.preventDefault()}
        rows={step.bodyType === "json" ? 4 : 3}
        className={classNames("mono", error && "input-invalid")}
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
  onChange,
  onRemove,
  onMoveUp,
  onMoveDown,
  canMoveUp = false,
  canMoveDown = false,
}: {
  step: PlanStep;
  groupName: string;
  dataSheets: DataSheetSummary[];
  authProfiles: AuthProfileDto[];
  authProfilesUnavailable?: boolean;
  perEndpointRate?: boolean;
  onChange: (next: PlanStep) => void;
  onRemove: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}) {
  const weight = step.weight ?? 1;
  function patch(patchValue: Partial<PlanStep>) {
    onChange({ ...step, ...patchValue });
  }

  return (
    <div className="step-editor">
      <div className="step-row max-[900px]:grid-cols-2!">
        <Input
          aria-label={`Step id in ${groupName}`}
          value={step.id}
          onChange={(event) => patch({ id: event.target.value })}
          className="mono step-id-input"
          placeholder="step-id"
        />
        <Select
          aria-label={`Method for ${step.id}`}
          value={step.method}
          onChange={(event) => patch({ method: event.target.value })}
        >
          {METHODS.map((method) => <option key={method} value={method}>{method}</option>)}
        </Select>
        <Input
          aria-label={`Path for ${step.id}`}
          value={step.path}
          onChange={(event) => patch({ path: event.target.value })}
          className="mono step-path-input"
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
            className="mono"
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
        {(onMoveUp || onMoveDown) && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/10 text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-30"
              aria-label={`Move ${step.id} up`}
              disabled={!canMoveUp}
              onClick={onMoveUp}
            >
              <Icon name="arrowUp" size={12} />
            </button>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-white/10 text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-30"
              aria-label={`Move ${step.id} down`}
              disabled={!canMoveDown}
              onClick={onMoveDown}
            >
              <Icon name="arrowDown" size={12} />
            </button>
          </div>
        )}
        {perEndpointRate && (
          <label className="inline-label weight-label">
            <span>rate</span>
            <Input
              type="number"
              min={1}
              step={1}
              value={step.rate ?? 1}
              onChange={(event) => patch({ rate: Math.max(1, Number(event.target.value) || 1) })}
              className="mono"
              aria-label={`Requests per time unit for ${step.id}`}
            />
          </label>
        )}
        <Input
          aria-label={`Think time for ${step.id}`}
          value={step.thinkTime ?? ""}
          onChange={(event) => patch({ thinkTime: event.target.value || undefined })}
          placeholder="think time (optional)"
          className="mono step-small-input"
        />
        <AuthProfilePicker
          ariaLabel={`Auth profile for ${step.id}`}
          value={step.authProfile}
          profiles={authProfiles}
          unavailable={authProfilesUnavailable}
          onChange={(authProfile) => patch({ authProfile })}
          placeholder="auth profile (plan default)"
          className="step-small-input"
        />
        <Select
          aria-label={`Dataset for ${step.id}`}
          value={step.dataset ?? ""}
          onChange={(event) => patch({ dataset: event.target.value || undefined })}
          className="step-small-input"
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
          className="step-small-input"
        />
      </div>
      <BodyEditor step={step} dataSheets={dataSheets} onChange={patch} />
    </div>
  );
}
