import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { EnvironmentDto, PlanSummary, SuiteItem } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Button, Checkbox, EmptyState, Field, FormError, Input, LoadingBlock, Panel, Select } from "../../../shared/components/ui";
import { AuthProfilePicker } from "../../environments/components/AuthProfilePicker";
import { Icon } from "../../../shared/components/Icon";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

interface ItemDraft {
  key: number;
  planId: string;
  environmentId: string;
  label: string;
  authProfile: string;
}

export function SuiteCreatePage() {
  const navigate = useNavigate();
  const plans = useResource((signal) => api.listPlans(signal), []);
  const environments = useResource((signal) => api.listEnvironments(signal), []);
  const authProfiles = useResource((signal) => api.listAuthProfiles(signal), []);

  const [name, setName] = useState("");
  const [mode, setMode] = useState<"sequential" | "parallel">("sequential");
  const [continueOnFailure, setContinueOnFailure] = useState(true);
  const [authProfile, setAuthProfile] = useState("");
  const [items, setItems] = useState<ItemDraft[]>([{ key: 1, planId: "", environmentId: "", label: "", authProfile: "" }]);
  const [nextKey, setNextKey] = useState(2);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<unknown>(null);

  const planItems = plans.data?.items ?? [];

  function updateItem(key: number, patch: Partial<ItemDraft>) {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  function addItem() {
    setItems((current) => [...current, { key: nextKey, planId: planItems[0]?.id ?? "", environmentId: "", label: "", authProfile: "" }]);
    setNextKey((value) => value + 1);
  }

  async function submit() {
    if (submittingRef.current) return;
    const resolved: SuiteItem[] = [];
    for (const item of items) {
      const plan = planItems.find((candidate) => candidate.id === item.planId);
      if (!plan?.currentVersionId) {
        setError(new Error("Every suite item needs a plan with a saved version"));
        return;
      }
      resolved.push({
        planVersionId: plan.currentVersionId,
        environmentId: item.environmentId || null,
        ...(item.label.trim() ? { label: item.label.trim() } : {}),
        ...(item.authProfile.trim() ? { authProfile: item.authProfile.trim() } : {}),
      });
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const suite = await api.createSuite({
        name: name.trim(),
        mode,
        items: resolved,
        continueOnFailure,
        ...(authProfile.trim() ? { authProfile: authProfile.trim() } : {}),
      });
      navigate(`/suites/${suite.id}`);
    } catch (cause) {
      setError(cause);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (plans.loading && !plans.data) {
    return <div className="page"><PageHeader eyebrow="Suite" title="New suite" /><LoadingBlock rows={8} /></div>;
  }
  if (plans.error !== null) {
    return <div className="page"><PageHeader eyebrow="Suite" title="New suite" /><ErrorState error={plans.error} onRetry={plans.reload} /></div>;
  }

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/suites">Suites</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page">New suite</span>
      </nav>
      <PageHeader
        eyebrow="Ordered test sequence"
        title="New suite"
        description="Each item references an immutable plan version and an optional environment. Sequential suites advance only after the previous run ends."
        actions={
          <Link to="/suites" className="btn btn-ghost btn-md">
            <Icon name="arrowLeft" size={14} />
            <span>Suites</span>
          </Link>
        }
      />

      {error !== null && <FormError><strong>Suite was not created</strong><p>{errorMessage(error)}</p></FormError>}

      {planItems.length === 0 ? (
        <Panel>
          <EmptyState
            title="No plans available"
            description="Create and save a plan before composing a suite."
            action={<Link to="/plans/new" className="btn btn-primary btn-md">Create a plan</Link>}
          />
        </Panel>
      ) : (
        <div className="suite-create-layout">
          <div className="suite-create-main">
            <Panel title="Suite definition">
              <div className="form-grid form-grid-3">
                <Field label="Name" htmlFor="suite-name" required>
                  <Input id="suite-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Release gate" />
                </Field>
                <Field label="Mode" htmlFor="suite-mode" hint="Sequential runs one at a time; parallel queues all items immediately.">
                  <Select id="suite-mode" value={mode} onChange={(event) => setMode(event.target.value as "sequential" | "parallel")}>
                    <option value="sequential">sequential</option>
                    <option value="parallel">parallel</option>
                  </Select>
                </Field>
                <Field label="Auth profile" htmlFor="suite-auth" hint="Applied to every item; an item override still wins. Blank keeps the environment default.">
                  <AuthProfilePicker
                    id="suite-auth"
                    ariaLabel="Suite auth profile"
                    value={authProfile || undefined}
                    profiles={authProfiles.data?.items ?? []}
                    unavailable={authProfiles.error !== null}
                    onChange={(value) => setAuthProfile(value ?? "")}
                    placeholder="environment default"
                  />
                </Field>
              </div>
              <div className="campaign-options">
                <Checkbox
                  label="Continue on failure"
                  hint="When off, a failed sequential item cancels the remaining queued items."
                  checked={continueOnFailure}
                  onChange={setContinueOnFailure}
                />
              </div>
            </Panel>

            <Panel
              title="Items"
              actions={<Button size="sm" variant="default" onClick={addItem} icon={<Icon name="plus" size={13} />}>Add item</Button>}
            >
              <div className="suite-items">
                {items.map((item, index) => (
                  <div className="suite-item" key={item.key}>
                    <span className="group-index mono">{String(index + 1).padStart(2, "0")}</span>
                    <div className="form-grid form-grid-4">
                      <Field label="Plan">
                        <Select
                          value={item.planId}
                          onChange={(event) => updateItem(item.key, { planId: event.target.value })}
                          aria-label={`Suite item ${index + 1} plan`}
                        >
                          <option value="">Choose plan…</option>
                          {planItems.map((plan: PlanSummary) => (
                            <option key={plan.id} value={plan.id} disabled={!plan.currentVersionId}>
                              {plan.name} · v{plan.version ?? "?"}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="Environment">
                        <Select
                          value={item.environmentId}
                          onChange={(event) => updateItem(item.key, { environmentId: event.target.value })}
                          aria-label={`Suite item ${index + 1} environment`}
                        >
                          <option value="">No environment</option>
                          {(environments.data?.items ?? []).map((environment: EnvironmentDto) => (
                            <option key={environment.id} value={environment.id}>{environment.name}</option>
                          ))}
                        </Select>
                      </Field>
                      <Field label="Auth profile">
                        <AuthProfilePicker
                          ariaLabel={`Suite item ${index + 1} auth profile`}
                          value={item.authProfile || undefined}
                          profiles={authProfiles.data?.items ?? []}
                          unavailable={authProfiles.error !== null}
                          onChange={(value) => updateItem(item.key, { authProfile: value ?? "" })}
                          placeholder="inherit suite"
                        />
                      </Field>
                      <Field label="Label">
                        <Input
                          value={item.label}
                          onChange={(event) => updateItem(item.key, { label: event.target.value })}
                          placeholder="smoke"
                          aria-label={`Suite item ${index + 1} label`}
                        />
                      </Field>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove suite item ${index + 1}`}
                      disabled={items.length === 1}
                      onClick={() => setItems((current) => current.filter((candidate) => candidate.key !== item.key))}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                ))}
              </div>
            </Panel>

            <div className="form-actions form-actions-sticky">
              <Button
                variant="primary"
                onClick={submit}
                loading={submitting}
                disabled={!name.trim() || items.length === 0 || items.some((item) => !item.planId)}
                icon={<Icon name="check" size={14} />}
              >
                Create suite
              </Button>
              <Link to="/suites" className="btn btn-ghost btn-md">Cancel</Link>
            </div>
          </div>

          <aside className="suite-create-side">
            <Panel title="Execution semantics">
              <ul className="semantics-list">
                <li><strong>sequential</strong> queues all items but releases one at a time as the previous finishes.</li>
                <li><strong>parallel</strong> queues everything immediately, bounded by the agent fleet.</li>
                <li>Each item is a normal run: verdicts, summaries, baselines, approvals and exports all apply.</li>
                <li>Continue on failure defaults on; turn it off for strict release gates.</li>
              </ul>
            </Panel>
          </aside>
        </div>
      )}
    </div>
  );
}
