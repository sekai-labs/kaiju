import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { CampaignInput, EnvironmentDto, PlanSummary } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Button, Checkbox, Field, FormError, InlineNotice, Input, LoadingBlock, Panel, Select } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

function parseLevels(value: string): number[] {
  return Array.from(
    new Set(
      value
        .split(/[\s,]+/)
        .map((part) => Number(part.trim()))
        .filter((number) => Number.isInteger(number) && number >= 1),
    ),
  ).sort((a, b) => a - b);
}

export function CampaignCreatePage() {
  const navigate = useNavigate();
  const plans = useResource((signal) => api.listPlans(signal), []);
  const environments = useResource((signal) => api.listEnvironments(signal), []);

  const [name, setName] = useState("");
  const [planId, setPlanId] = useState("");
  const [environmentId, setEnvironmentId] = useState("");
  const [vuText, setVuText] = useState("5, 10");
  const [rpsText, setRpsText] = useState("10, 25");
  const [repeats, setRepeats] = useState(3);
  const [randomize, setRandomize] = useState(false);
  const [probeEnabled, setProbeEnabled] = useState(false);
  const [probeRps, setProbeRps] = useState(1);
  const [probeDuration, setProbeDuration] = useState("30s");
  const [breakpointEnabled, setBreakpointEnabled] = useState(false);
  const [startRps, setStartRps] = useState(10);
  const [stepRps, setStepRps] = useState(10);
  const [maxRps, setMaxRps] = useState(100);
  const [stepDuration, setStepDuration] = useState("1m");
  const [maxVus, setMaxVus] = useState(200);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<unknown>(null);

  const vuLevels = useMemo(() => parseLevels(vuText), [vuText]);
  const rpsLevels = useMemo(() => parseLevels(rpsText), [rpsText]);
  const selectedPlan = plans.data?.items.find((plan: PlanSummary) => plan.id === planId) ?? null;
  const planSupportsRate = Boolean(
    selectedPlan?.plan?.groups?.some(
      (group) =>
        group.executor === "constant-arrival-rate" ||
        group.executor === "ramping-arrival-rate" ||
        group.executor === "per-endpoint-rate",
    ),
  );
  const rateMismatch = Boolean(selectedPlan) && !planSupportsRate && (rpsLevels.length > 0 || breakpointEnabled);

  const runEstimate = breakpointEnabled
    ? Math.max(0, Math.floor((maxRps - startRps) / Math.max(1, stepRps)) + 1)
    : (vuLevels.length || 1) * (rpsLevels.length || 1) * Math.max(1, repeats) +
      (probeEnabled ? (vuLevels.length || 1) * (rpsLevels.length || 1) * 2 : 0);

  async function submit() {
    if (submittingRef.current || !selectedPlan?.currentVersionId) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const input: CampaignInput = {
      name: name.trim(),
      planVersionId: selectedPlan.currentVersionId,
      environmentId: environmentId || null,
      vuLevels,
      rpsLevels,
      repeats: Math.max(1, repeats),
      randomize,
      ...(probeEnabled ? { baselineProbe: { rps: Math.max(1, probeRps), duration: probeDuration.trim() || "30s" } } : {}),
      ...(breakpointEnabled
        ? {
            breakpoint: {
              startRps: Math.max(1, startRps),
              stepRps: Math.max(1, stepRps),
              maxRps: Math.max(1, maxRps),
              stepDuration: stepDuration.trim() || "1m",
              maxVus: Math.max(1, maxVus),
            },
          }
        : {}),
    };
    try {
      const campaign = await api.createCampaign(input);
      navigate(`/campaigns/${campaign.id}`);
    } catch (cause) {
      setError(cause);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (plans.loading && !plans.data) {
    return <div className="page"><PageHeader eyebrow="Campaign" title="New campaign" /><LoadingBlock rows={9} /></div>;
  }

  if (plans.error !== null) {
    return (
      <div className="page">
        <PageHeader eyebrow="Campaign" title="New campaign" />
        <ErrorState error={plans.error} onRetry={plans.reload} />
      </div>
    );
  }

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/campaigns">Campaigns</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page">New campaign</span>
      </nav>
      <PageHeader
        eyebrow="Capacity matrix"
        title="New campaign"
        description="Every VU/RPS cell becomes a real run. Repeats expose variance; probes detect drift; breakpoint mode ramps until SLO breach."
        actions={
          <Link to="/campaigns" className="btn btn-ghost btn-md">
            <Icon name="arrowLeft" size={14} />
            <span>Campaigns</span>
          </Link>
        }
      />

      {error !== null && (
        <FormError>
          <strong>Campaign was not created</strong>
          <p>{errorMessage(error)}</p>
        </FormError>
      )}

      <div className="campaign-create-layout">
        <div className="campaign-create-main">
          <Panel title="Campaign definition">
            <div className="form-grid form-grid-2">
              <Field label="Name" htmlFor="campaign-name" required>
                <Input id="campaign-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Checkout capacity sweep" />
              </Field>
              <Field label="Plan" htmlFor="campaign-plan" required hint="Runs execute the selected plan's current version.">
                <Select id="campaign-plan" value={planId} onChange={(event) => setPlanId(event.target.value)}>
                  <option value="">Choose plan…</option>
                  {(plans.data?.items ?? []).map((plan: PlanSummary) => (
                    <option key={plan.id} value={plan.id} disabled={!plan.currentVersionId}>
                      {plan.name} · v{plan.version ?? "?"}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Environment" htmlFor="campaign-env">
                <Select id="campaign-env" value={environmentId} onChange={(event) => setEnvironmentId(event.target.value)}>
                  <option value="">No environment</option>
                  {(environments.data?.items ?? []).map((environment: EnvironmentDto) => (
                    <option key={environment.id} value={environment.id}>{environment.name}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Repeats per cell" htmlFor="campaign-repeats" hint="1–100. Variance needs at least 3.">
                <Input
                  id="campaign-repeats"
                  type="number"
                  min={1}
                  max={100}
                  value={repeats}
                  onChange={(event) => setRepeats(Number(event.target.value))}
                  className="mono"
                />
              </Field>
            </div>

            <div className="form-grid form-grid-2">
              <Field label="VU levels" htmlFor="campaign-vus" hint="Comma or space separated integers ≥ 1. Empty means only RPS levels.">
                <Input id="campaign-vus" value={vuText} onChange={(event) => setVuText(event.target.value)} className="mono" placeholder="5, 10, 20" />
              </Field>
              <Field
                label="RPS levels"
                htmlFor="campaign-rps"
                hint="Requests per second (not per minute). Only constant/ramping arrival-rate groups honour this."
              >
                <Input id="campaign-rps" value={rpsText} onChange={(event) => setRpsText(event.target.value)} className="mono" placeholder="10, 25, 50" />
              </Field>
            </div>

            {rateMismatch && (
              <InlineNotice tone="warn">
                This plan uses VU/iteration executors, so RPS levels and breakpoint mode would be ignored.
                Apply a rate-based load preset in the plan editor, or use VU levels only.
              </InlineNotice>
            )}

            <div className="campaign-options">
              <Checkbox
                label="Randomize cell order"
                hint="Shuffles cells before queuing to reduce ordering bias."
                checked={randomize}
                onChange={setRandomize}
              />
            </div>
            <div className="level-preview">
              <span className="label">Expansion</span>
              <span className="mono">{vuLevels.length || "—"} VU × {rpsLevels.length || "—"} RPS × {Math.max(1, repeats)} repeats</span>
              <span className="badge badge-neutral mono">{runEstimate} runs</span>
            </div>
          </Panel>

          <Panel title="Baseline probes" subtitle="Queue a low-rate probe before and after each cell to detect environment drift.">
            <Checkbox
              label="Enable baseline probes"
              hint="Probe runs use 1 VU and the chosen RPS/duration."
              checked={probeEnabled}
              onChange={setProbeEnabled}
            />
            {probeEnabled && (
              <div className="form-grid form-grid-2 campaign-subform">
                <Field label="Probe RPS" htmlFor="probe-rps">
                  <Input id="probe-rps" type="number" min={1} value={probeRps} onChange={(event) => setProbeRps(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Probe duration" htmlFor="probe-duration" hint="e.g. 30s or 1m.">
                  <Input id="probe-duration" value={probeDuration} onChange={(event) => setProbeDuration(event.target.value)} className="mono" />
                </Field>
              </div>
            )}
          </Panel>

          <Panel title="Breakpoint mode" subtitle="Ramp arrival rate from startRps to maxRps until an SLO breaks; VU/RPS levels are ignored.">
            <Checkbox
              label="Enable breakpoint ramp"
              hint="Creates one run per RPS step and advances only while SLOs pass."
              checked={breakpointEnabled}
              onChange={setBreakpointEnabled}
            />
            {breakpointEnabled && (
              <div className="form-grid form-grid-3 campaign-subform">
                <Field label="Start RPS" htmlFor="bp-start">
                  <Input id="bp-start" type="number" min={1} value={startRps} onChange={(event) => setStartRps(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Step RPS" htmlFor="bp-step">
                  <Input id="bp-step" type="number" min={1} value={stepRps} onChange={(event) => setStepRps(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Max RPS" htmlFor="bp-max">
                  <Input id="bp-max" type="number" min={1} value={maxRps} onChange={(event) => setMaxRps(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Step duration" htmlFor="bp-duration">
                  <Input id="bp-duration" value={stepDuration} onChange={(event) => setStepDuration(event.target.value)} className="mono" />
                </Field>
                <Field label="Max VUs" htmlFor="bp-vus">
                  <Input id="bp-vus" type="number" min={1} value={maxVus} onChange={(event) => setMaxVus(Number(event.target.value))} className="mono" />
                </Field>
              </div>
            )}
          </Panel>

          <div className="form-actions form-actions-sticky">
            <Button
              variant="primary"
              onClick={submit}
              loading={submitting}
              disabled={!name.trim() || !selectedPlan?.currentVersionId || (!breakpointEnabled && vuLevels.length === 0 && rpsLevels.length === 0) || (breakpointEnabled && maxRps < startRps)}
              icon={<Icon name="play" size={14} />}
            >
              Create campaign ({runEstimate} runs)
            </Button>
            <Link to="/campaigns" className="btn btn-ghost btn-md">Cancel</Link>
          </div>
        </div>

        <aside className="campaign-create-side">
          <Panel title="Target plan">
            {selectedPlan ? (
              <dl className="fact-list">
                <div className="fact"><dt>Plan</dt><dd>{selectedPlan.name}</dd></div>
                <div className="fact"><dt>Version</dt><dd className="mono">v{selectedPlan.version ?? "?"}</dd></div>
                <div className="fact"><dt>Groups</dt><dd className="mono">{selectedPlan.plan?.groups.length ?? "—"}</dd></div>
                <div className="fact"><dt>Hash</dt><dd className="mono">{selectedPlan.hash?.slice(0, 10) ?? "—"}</dd></div>
              </dl>
            ) : (
              <p className="muted">Choose a plan to see its current version.</p>
            )}
          </Panel>
          <Panel title="Scheduling">
            <p className="field-hint">
              All cells are queued on creation. Approval thresholds, kill switch, allowlist and project ceilings apply to
              every generated run.
            </p>
            {runEstimate > 25 && (
              <div className="notice notice-warn">
                <Icon name="alert" size={16} />
                <div className="notice-body"><p>This campaign queues {runEstimate} runs. Confirm that the agent fleet can absorb it.</p></div>
              </div>
            )}
          </Panel>
        </aside>
      </div>
    </div>
  );
}
