import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, errorMessage, isApiError } from "../api/client";
import type { AuthProfileDto, Issue, PlanJson, PlanSummary, PlanVersion, ValidationResult } from "../api/types";
import { useResource } from "../hooks/useResource";
import { JsonEditor } from "../components/JsonEditor";
import { VisualPlanEditor } from "../components/VisualPlanEditor";
import { AuthProfileEditor } from "../components/AuthProfileEditor";
import { Button, EmptyState, Field, FormError, InlineNotice, Input, LoadingBlock, Modal, Panel, Select, Tabs } from "../components/ui";
import { Icon } from "../components/Icon";
import { formatDateTime, formatRelative, shortHash, shortId } from "../lib/format";
import { newPlanJson } from "../lib/plan";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";

interface PlanBundle {
  summary: PlanSummary;
  versions: PlanVersion[];
}

type EditorTab = "visual" | "json";

function issuePath(issue: Issue): string {
  if (Array.isArray(issue.path)) return issue.path.length ? issue.path.join(".") : "plan";
  return issue.path || "plan";
}

function parseIssues(error: unknown): Issue[] {
  if (isApiError(error)) return error.issues;
  return [];
}

export function PlanEditorPage() {
  const { planId } = useParams();
  const navigate = useNavigate();
  const isNew = !planId;

  const bundle = useResource<PlanBundle | null>(async (signal) => {
    if (!planId) return null;
    const [summary, versions] = await Promise.all([api.getPlan(planId, signal), api.listPlanVersions(planId, signal)]);
    return { summary, versions: versions.items };
  }, [planId]);

  const environments = useResource((signal) => api.listEnvironments(signal), []);
  const agents = useResource((signal) => api.listAgents(signal), []);
  const dataSheets = useResource((signal) => api.listDataSheets(signal), []);
  const authProfiles = useResource((signal) => api.listAuthProfiles(signal), []);
  const planAuthProfiles = useResource(
    (signal) => (planId ? api.listPlanAuthProfiles(planId, signal) : Promise.resolve({ items: [] })),
    [planId],
  );

  const initial = useMemo(() => newPlanJson(), []);
  const initialText = useMemo(() => JSON.stringify(initial, null, 2), [initial]);
  const [text, setText] = useState(initialText);
  const [parsed, setParsed] = useState<PlanJson>(initial);
  const [parseError, setParseError] = useState<string | null>(null);
  const [savedText, setSavedText] = useState<string>("");
  const [tab, setTab] = useState<EditorTab>("visual");
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saveInfo, setSaveInfo] = useState<string | null>(null);
  const [loadedVersion, setLoadedVersion] = useState<number | null>(null);
  const [schemaOpen, setSchemaOpen] = useState(false);
  const [schema, setSchema] = useState<Record<string, unknown> | null>(null);
  const [schemaError, setSchemaError] = useState<unknown>(null);
  const schemaRequest = useRef<Promise<Record<string, unknown>> | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [profileEditor, setProfileEditor] = useState<{ profile: AuthProfileDto | null } | null>(null);

  function loadSchema(): Promise<Record<string, unknown>> {
    schemaRequest.current ??= api.getPlanSchema();
    return schemaRequest.current;
  }

  useEffect(() => {
    let cancelled = false;
    loadSchema()
      .then((value) => {
        if (!cancelled) setSchema(value);
      })
      .catch(() => {
        // Completion metadata is optional; the editor still lints and edits.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const summary = bundle.data?.summary ?? null;
  const versions = bundle.data?.versions ?? [];
  const visibleAuthProfiles = useMemo(() => {
    const merged = new Map<string, AuthProfileDto>();
    for (const profile of authProfiles.data?.items ?? []) merged.set(profile.name, profile);
    for (const profile of planAuthProfiles.data?.items ?? []) merged.set(profile.name, profile);
    return Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [authProfiles.data, planAuthProfiles.data]);
  const currentVersionId = summary?.currentVersionId ?? null;
  const dirty = text !== savedText;

  useEffect(() => {
    if (!summary?.plan) return;
    const nextText = JSON.stringify(summary.plan, null, 2);
    setText(nextText);
    setParsed(summary.plan);
    setSavedText(nextText);
    setParseError(null);
    setValidation(null);
    setLoadedVersion(null);
  }, [summary?.currentVersionId]); // eslint-disable-line react-hooks/exhaustive-deps

  function applyPlan(next: PlanJson) {
    setParsed(next);
    const nextText = JSON.stringify(next, null, 2);
    setText(nextText);
    setParseError(null);
    setValidation(null);
    setSaveInfo(null);
  }

  function changeText(next: string) {
    setText(next);
    setSaveInfo(null);
    try {
      const value = JSON.parse(next) as PlanJson;
      if (!value || typeof value !== "object" || !Array.isArray(value.groups)) {
        throw new Error("Plan must be an object with a groups array");
      }
      setParsed(value);
      setParseError(null);
    } catch (cause) {
      setParseError(cause instanceof Error ? cause.message : "Invalid JSON");
    }
  }

  function formatJson() {
    if (!parsed) return;
    applyPlan(parsed);
  }

  async function validate(): Promise<ValidationResult | null> {
    if (!parsed) return null;
    setValidating(true);
    setSaveError(null);
    try {
      const result = await api.validatePlan(parsed);
      setValidation(result);
      return result;
    } catch (cause) {
      setSaveError(cause);
      return null;
    } finally {
      setValidating(false);
    }
  }

  async function save() {
    if (!parsed) return;
    setSaving(true);
    setSaveError(null);
    setSaveInfo(null);
    try {
      const result = await api.validatePlan(parsed);
      setValidation(result);
      if (!result.valid) {
        setTab("json");
        return;
      }
      if (isNew) {
        const created = await api.createPlan({
          name: parsed.name,
          ...(parsed.description?.trim() ? { description: parsed.description } : {}),
          plan: parsed,
        });
        navigate(`/plans/${created.id}`);
        return;
      }
      const updated = await api.updatePlan(planId!, {
        name: parsed.name,
        description: parsed.description?.trim() ? parsed.description : null,
        plan: parsed,
      });
      setSavedText(JSON.stringify(parsed, null, 2));
      setSaveInfo(`Saved as version ${updated.version ?? "?"}. Previous versions remain immutable.`);
      bundle.reload();
    } catch (cause) {
      setSaveError(cause);
    } finally {
      setSaving(false);
    }
  }

  async function openSchema() {
    setSchemaOpen(true);
    if (schema) return;
    try {
      setSchema(await loadSchema());
    } catch (cause) {
      setSchemaError(cause);
    }
  }

  function loadVersion(version: PlanVersion) {
    applyPlan(version.plan);
    setLoadedVersion(version.version);
    setSaveInfo(`Loaded v${version.version} into the editor. Saving appends a new version.`);
  }

  const visible = useMemo(
    () => validation?.issues ?? parseIssues(saveError),
    [validation, saveError],
  );

  if (!isNew && bundle.error !== null && !summary) {
    return (
      <div className="page">
        <PageHeader eyebrow="Plan" title={`Plan ${shortId(planId)}`} />
        <ErrorState error={bundle.error} onRetry={bundle.reload} />
      </div>
    );
  }

  if (!isNew && bundle.loading && !summary) {
    return (
      <div className="page">
        <PageHeader eyebrow="Plan" title="Loading plan…" />
        <LoadingBlock rows={9} />
      </div>
    );
  }

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/plans">Plans</Link>
        <Icon name="chevronRight" size={12} />
        <span aria-current="page">{isNew ? "New plan" : summary?.name ?? shortId(planId)}</span>
      </nav>

      <PageHeader
        eyebrow={isNew ? "New plan" : `Plan · v${summary?.version ?? "?"}`}
        title={
          <span className="plan-title">
            {parsed.name || "Untitled plan"}
            {dirty && <span className="dirty-badge">unsaved changes</span>}
          </span>
        }
        meta={
          !isNew && summary ? (
            <>
              <span className="mono">{shortHash(summary.hash)}</span>
              <span className="muted">updated {formatRelative(summary.updatedAt)}</span>
              {summary.pinnedBaselineRunId && (
                <Link to={`/runs/${summary.pinnedBaselineRunId}`} className="meta-link">
                  baseline {shortId(summary.pinnedBaselineRunId)}
                </Link>
              )}
            </>
          ) : (
            <span className="muted">Not saved yet</span>
          )
        }
        actions={
          <>
            <Link to="/plans" className="btn btn-ghost btn-md">
              <Icon name="arrowLeft" size={14} />
              <span>Plans</span>
            </Link>
            <Button variant="ghost" onClick={openSchema} icon={<Icon name="code" size={14} />}>
              Schema
            </Button>
            <Button variant="default" onClick={() => { setTab("json"); void validate(); }} loading={validating} icon={<Icon name="check" size={14} />}>
              Validate
            </Button>
            <Button
              variant="default"
              onClick={() => setRunOpen(true)}
              disabled={isNew || !currentVersionId}
              icon={<Icon name="play" size={14} />}
            >
              Run
            </Button>
            <Button variant="primary" onClick={save} loading={saving} disabled={parseError !== null} icon={<Icon name="check" size={14} />}>
              {isNew ? "Create plan" : "Save version"}
            </Button>
          </>
        }
      />

      {saveError !== null && visible.length === 0 && (
        <FormError>
          <strong>Could not save the plan</strong>
          <p>{errorMessage(saveError)}</p>
        </FormError>
      )}
      {visible.length > 0 && (
        <div className="notice notice-bad" role="alert">
          <Icon name="alert" size={16} />
          <div className="notice-body">
            <strong>Plan validation failed</strong>
            <ul className="issue-list">
              {visible.map((issue, index) => (
                <li key={`${issuePath(issue)}-${index}`}>
                  <span className="mono issue-path">{issuePath(issue)}</span>
                  <span>{issue.message}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {validation?.valid && saveError === null && (
        <div className="notice notice-good" role="status">
          <Icon name="check" size={16} />
          <div className="notice-body">
            <strong>Schema validation passed.</strong>
            {validation.summary && (
              <p>
                {validation.summary.name}: {validation.summary.groups} group{validation.summary.groups === 1 ? "" : "s"},{" "}
                {validation.summary.steps} step{validation.summary.steps === 1 ? "" : "s"},{" "}
                {validation.summary.slos} SLO{validation.summary.slos === 1 ? "" : "s"}.
              </p>
            )}
          </div>
        </div>
      )}
      {saveInfo && <InlineNotice tone="info">{saveInfo}</InlineNotice>}

      <div className="plan-layout">
        <div className="plan-main">
          <Panel bodyClassName="editor-panel-body">
            <Tabs
              tabs={[
                { value: "visual", label: "Visual editor" },
                { value: "json", label: "JSON" },
              ]}
              value={tab}
              onChange={setTab}
              label="Plan editor mode"
            />

            {tab === "json" ? (
              <div className="json-tab">
                <div className="editor-toolbar">
                  <span className={parseError ? "text-bad" : "text-good"}>
                    {parseError ? "JSON parse error" : "Valid JSON"}
                  </span>
                  <div className="editor-toolbar-spacer" />
                  <Button size="sm" variant="ghost" onClick={formatJson} disabled={Boolean(parseError)}>
                    Format
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => { setTab("json"); void validate(); }} loading={validating}>
                    Validate against schema
                  </Button>
                </div>
                {parseError && <div className="notice notice-bad"><div className="notice-body"><p className="mono">{parseError}</p></div></div>}
                <JsonEditor value={text} onChange={changeText} error={parseError} height={640} schema={schema} />
                <p className="editor-footnote">
                  Validation uses <code>POST /api/plans/validate</code>. Saving a changed plan appends an immutable version.
                </p>
              </div>
            ) : parseError ? (
              <EmptyState
                title="JSON must parse before visual editing"
                description={parseError}
                action={<Button onClick={() => setTab("json")}>Fix in JSON editor</Button>}
              />
            ) : (
              <VisualPlanEditor
                plan={parsed}
                agents={agents.data?.items ?? []}
                dataSheets={dataSheets.data?.items ?? []}
                authProfiles={visibleAuthProfiles}
                authProfilesUnavailable={authProfiles.error !== null || planAuthProfiles.error !== null}
                onChange={applyPlan}
              />
            )}
          </Panel>
        </div>

        <aside className="plan-side">
          <Panel
            title="Version history"
            subtitle={isNew ? "Versions appear after the first save." : "Newest first. Loading a version is non-destructive."}
            actions={
              !isNew ? (
                <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={13} />} onClick={bundle.reload}>
                  Refresh
                </Button>
              ) : undefined
            }
          >
            {isNew ? (
              <p className="muted">Create the plan to record version 1.</p>
            ) : versions.length === 0 ? (
              <p className="muted">No versions returned.</p>
            ) : (
              <ol className="version-list">
                {versions.map((version) => {
                  const current = version.id === currentVersionId;
                  return (
                    <li key={version.id} className={current ? "version-current" : undefined}>
                      <div className="version-head">
                        <span className="version-number mono">v{version.version}</span>
                        {current && <span className="badge badge-info">current</span>}
                        {loadedVersion === version.version && <span className="badge badge-warn">in editor</span>}
                      </div>
                      <span className="cell-sub mono">{shortHash(version.hash)}</span>
                      <span className="cell-sub">{formatDateTime(version.createdAt)}</span>
                      <Button size="sm" variant="ghost" onClick={() => loadVersion(version)}>
                        Load
                      </Button>
                    </li>
                  );
                })}
              </ol>
            )}
          </Panel>

          <Panel
            title="Plan auth profiles"
            subtitle="Profiles stored encrypted on this plan. They are selectable only here, never from other plans."
            actions={
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon name="plus" size={13} />}
                disabled={isNew}
                onClick={() => setProfileEditor({ profile: null })}
              >
                New
              </Button>
            }
          >
            {isNew ? (
              <p className="text-xs text-slate-400">Create the plan before adding plan-local profiles.</p>
            ) : planAuthProfiles.loading && !planAuthProfiles.data ? (
              <LoadingBlock rows={2} compact />
            ) : (planAuthProfiles.data?.items.length ?? 0) === 0 ? (
              <p className="text-xs text-slate-400">No plan-local profiles yet. Shared and environment profiles remain available in the step picker.</p>
            ) : (
              <ul className="space-y-2">
                {planAuthProfiles.data?.items.map((profile) => (
                  <li key={profile.id} className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-slate-950/40 px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-slate-100">{profile.name}</p>
                      <p className="text-[10px] text-slate-500">plan-local · {profile.config.login.method} {profile.config.login.path}</p>
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => setProfileEditor({ profile })}>
                      Edit
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {planAuthProfiles.error !== null && (
              <p className="mt-2 text-xs text-red-300">{errorMessage(planAuthProfiles.error)}</p>
            )}
          </Panel>

          <Panel title="Run this plan" subtitle="Executes the saved current version. Unsaved edits are not included.">
            <Button
              variant="primary"
              onClick={() => setRunOpen(true)}
              disabled={isNew || !currentVersionId}
              icon={<Icon name="play" size={14} />}
              className="full-width"
            >
              Launch run
            </Button>
            {dirty && !isNew && (
              <p className="field-hint">The editor has unsaved changes. Save a new version before launching if they should execute.</p>
            )}
          </Panel>
        </aside>
      </div>

      <Modal
        open={profileEditor !== null}
        onClose={() => setProfileEditor(null)}
        title={profileEditor?.profile ? "Edit plan auth profile" : "New plan auth profile"}
        width={860}
      >
        {profileEditor && planId ? (
          <AuthProfileEditor
            profile={profileEditor.profile}
            owner={{ type: "plan", id: planId }}
            onSaved={() => {
              setProfileEditor(null);
              setSaveInfo("Plan-local auth profile saved. It is available in this plan’s step pickers.");
              planAuthProfiles.reload();
            }}
            onDeleted={() => {
              setProfileEditor(null);
              setSaveInfo("Plan-local auth profile deleted.");
              planAuthProfiles.reload();
            }}
          />
        ) : (
          <p className="text-sm text-slate-400">Save the plan before creating plan-local auth profiles.</p>
        )}
      </Modal>

      <Modal open={schemaOpen} onClose={() => setSchemaOpen(false)} title="Plan JSON Schema" width={780}>
        {schemaError !== null && <FormError>{errorMessage(schemaError)}</FormError>}
        {!schema && !schemaError && <LoadingBlock rows={6} />}
        {schema && <JsonEditor value={JSON.stringify(schema, null, 2)} readOnly height={480} label="Plan JSON schema" />}
      </Modal>

      <RunPlanModal
        open={runOpen}
        onClose={() => setRunOpen(false)}
        planId={planId ?? null}
        currentVersionId={currentVersionId}
        environments={environments.data?.items ?? []}
        dirty={dirty}
      />
    </div>
  );
}

function RunPlanModal({
  open,
  onClose,
  planId,
  currentVersionId,
  environments,
  dirty,
}: {
  open: boolean;
  onClose: () => void;
  planId: string | null;
  currentVersionId: string | null;
  environments: Array<{ id: string; name: string; baseUrl: string }>;
  dirty: boolean;
}) {
  const navigate = useNavigate();
  const [environmentId, setEnvironmentId] = useState("");
  const [buildSha, setBuildSha] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (open) {
      setEnvironmentId(environments[0]?.id ?? "");
      setError(null);
    }
  }, [open, environments]);

  async function launch() {
    if (!currentVersionId) return;
    setSubmitting(true);
    setError(null);
    try {
      const run = await api.createRun({
        planVersionId: currentVersionId,
        environmentId: environmentId || null,
        ...(buildSha.trim() ? { buildSha: buildSha.trim() } : {}),
      });
      onClose();
      navigate(`/runs/${run.id}`);
    } catch (cause) {
      setError(cause);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Launch run"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={launch} loading={submitting} disabled={!currentVersionId} icon={<Icon name="play" size={14} />}>
            Queue run
          </Button>
        </>
      }
    >
      <div className="run-modal-fields">
        <Field label="Plan">
          <Input value={planId ? `version ${currentVersionId ? shortId(currentVersionId) : "?"}` : "unsaved plan"} readOnly className="mono" />
        </Field>
        <Field label="Environment" htmlFor="run-environment" hint="Supplies base URL, variables, secrets, auth profile and datasets.">
          <Select id="run-environment" value={environmentId} onChange={(event) => setEnvironmentId(event.target.value)}>
            <option value="">No environment (use plan base URL)</option>
            {environments.map((environment) => (
              <option key={environment.id} value={environment.id}>
                {environment.name} — {environment.baseUrl}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Build SHA" htmlFor="run-build" hint="Optional label for correlating results with a build.">
          <Input id="run-build" value={buildSha} onChange={(event) => setBuildSha(event.target.value)} placeholder="git sha or build id" className="mono" />
        </Field>
      </div>
      {dirty && <InlineNotice tone="warn">The editor has unsaved changes. This run uses the saved version above.</InlineNotice>}
      {error !== null && (
        <FormError>
          <strong>Run was not queued</strong>
          <p>{errorMessage(error)}</p>
        </FormError>
      )}
      <p className="field-hint">
        Guardrails (kill switch, allowlist, VU and rate limits) are enforced by the API at run creation.
      </p>
    </Modal>
  );
}
