import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, errorMessage, isApiError } from "../../../shared/api/client";
import type {
  EnvironmentDto,
  OpenApiEndpoint,
  OpenApiResyncResult,
  OpenApiSource,
  PlanJson,
  PlanSummary,
  PlanStep,
} from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  FormError,
  InlineNotice,
  Input,
  LoadingBlock,
  Modal,
  Panel,
  Select,
} from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { classNames, formatDateTime, formatRelative, shortHash } from "../../../shared/lib/format";
import { buildSteps } from "../services/openapi";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

export function ImportPage() {
  const { sourceId } = useParams();
  const navigate = useNavigate();
  const [sourceSearchInput, setSourceSearchInput] = useState("");
  const sourceQuery = useDebouncedValue(sourceSearchInput.trim());
  const sourcePagination = usePagination([sourceQuery]);
  const sources = useResource(
    (signal) =>
      api.listOpenApiSourcesPage(
        {
          q: sourceQuery || undefined,
          limit: sourcePagination.limit,
          offset: sourcePagination.offset,
        },
        signal,
      ),
    [sourceQuery, sourcePagination.limit, sourcePagination.offset],
  );
  const sourceDetail = useResource<OpenApiSource | null>(
    (signal) => (sourceId ? api.getOpenApiSource(sourceId, signal) : Promise.resolve(null)),
    [sourceId],
  );
  const environments = useResource((signal) => api.listEnvironments(signal), []);
  const plans = useResource((signal) => api.listPlans(signal), []);

  const [url, setUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<unknown>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [tag, setTag] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [method, setMethod] = useState("");
  const [planId, setPlanId] = useState("");
  const [groupId, setGroupId] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);
  const [addInfo, setAddInfo] = useState<string | null>(null);
  const [resync, setResync] = useState<OpenApiResyncResult | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const [resyncError, setResyncError] = useState<unknown>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [authName, setAuthName] = useState("");
  const [authEnvironment, setAuthEnvironment] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<unknown>(null);
  const [authInfo, setAuthInfo] = useState<string | null>(null);

  const source = sourceDetail.data;
  const allEndpoints = source?.catalog?.endpoints ?? [];
  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const endpoint of allEndpoints) {
      for (const endpointTag of endpoint.tags.length ? endpoint.tags : ["untagged"]) {
        counts.set(endpointTag, (counts.get(endpointTag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [allEndpoints]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return allEndpoints.filter((endpoint) => {
      if (tag && !endpoint.tags.includes(tag)) return false;
      if (method && endpoint.method.toUpperCase() !== method) return false;
      if (!needle) return true;
      return [endpoint.id, endpoint.method, endpoint.path, endpoint.summary ?? "", ...endpoint.tags]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [allEndpoints, tag, method, search]);

  const grouped = useMemo(() => {
    const groups = new Map<string, OpenApiEndpoint[]>();
    for (const endpoint of filtered) {
      const label = tag ?? endpoint.tags[0] ?? "untagged";
      const list = groups.get(label) ?? [];
      list.push(endpoint);
      groups.set(label, list);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filtered, tag]);

  const selectedEndpoints = useMemo(
    () => allEndpoints.filter((endpoint) => selected.has(endpoint.id)),
    [allEndpoints, selected],
  );

  const selectedPlan = useMemo(
    () => plans.data?.items.find((plan) => plan.id === planId) ?? null,
    [plans.data, planId],
  );

  useEffect(() => {
    setSelected(new Set());
    setTag(null);
    setSearch("");
    setMethod("");
    setResync(null);
    setAddInfo(null);
    setAuthInfo(null);
    setAuthError(null);
  }, [sourceId]);

  useEffect(() => {
    if (!selectedPlan) {
      setGroupId("");
      return;
    }
    setGroupId((current) =>
      current && selectedPlan.plan?.groups.some((group) => group.id === current)
        ? current
        : selectedPlan.plan?.groups[0]?.id ?? "",
    );
  }, [selectedPlan]);

  useEffect(() => {
    if (source?.suggestedAuth) {
      setAuthName((current) => current || `${source.title ?? "Imported API"} auth`);
    }
  }, [source?.id, source?.suggestedAuth, source?.title]);

  async function importUrl(event: FormEvent) {
    event.preventDefault();
    if (!url.trim()) return;
    setImporting(true);
    setImportError(null);
    try {
      const result = await api.importOpenApi(url.trim());
      sources.reload();
      navigate(`/import/${result.id}`);
    } catch (cause) {
      setImportError(cause);
    } finally {
      setImporting(false);
    }
  }

  async function doResync() {
    if (!source) return;
    setResyncing(true);
    setResyncError(null);
    try {
      const result = await api.resyncOpenApi(source.id);
      setResync(result);
      sourceDetail.setData(result);
      sources.reload();
    } catch (cause) {
      setResyncError(cause);
    } finally {
      setResyncing(false);
    }
  }

  async function removeSource() {
    if (!source) return;
    setDeleting(true);
    setResyncError(null);
    try {
      await api.deleteOpenApiSource(source.id);
      setDeleteOpen(false);
      sources.reload();
      navigate("/import");
    } catch (cause) {
      setResyncError(cause);
    } finally {
      setDeleting(false);
    }
  }

  async function addToPlan() {
    if (!selectedPlan?.plan || !groupId || selectedEndpoints.length === 0) return;
    setAdding(true);
    setAddError(null);
    setAddInfo(null);
    try {
      const plan = JSON.parse(JSON.stringify(selectedPlan.plan)) as PlanJson;
      const group = plan.groups.find((candidate) => candidate.id === groupId);
      if (!group) throw new Error("Selected group no longer exists in this plan");
      const existing = new Set(
        plan.groups.flatMap((candidate) =>
          candidate.steps.filter((step): step is PlanStep => !("block" in step)).map((step) => step.id),
        ),
      );
      for (const block of plan.blocks ?? []) for (const step of block.steps) existing.add(step.id);
      const steps = buildSteps(selectedEndpoints, existing);
      group.steps = [...group.steps, ...steps];
      const updated = await api.updatePlan(selectedPlan.id, { plan });
      setAddInfo(`Added ${steps.length} step${steps.length === 1 ? "" : "s"} to ${selectedPlan.name} as version ${updated.version ?? "?"}.`);
      setSelected(new Set());
      plans.reload();
    } catch (cause) {
      setAddError(cause);
    } finally {
      setAdding(false);
    }
  }

  async function createAuthProfile() {
    if (!source?.suggestedAuth) return;
    setAuthBusy(true);
    setAuthError(null);
    setAuthInfo(null);
    try {
      const profile = await api.createAuthProfile({ name: authName.trim(), config: source.suggestedAuth });
      if (authEnvironment) {
        await api.updateEnvironment(authEnvironment, { authProfileId: profile.id });
        const envName = environments.data?.items.find((env: EnvironmentDto) => env.id === authEnvironment)?.name ?? "environment";
        setAuthInfo(`Created auth profile “${profile.name}” and attached it to ${envName}.`);
      } else {
        setAuthInfo(`Created auth profile “${profile.name}”. Attach it to an environment when ready.`);
      }
      environments.reload();
    } catch (cause) {
      setAuthError(cause);
    } finally {
      setAuthBusy(false);
    }
  }

  function toggleEndpoint(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleGroup(endpoints: OpenApiEndpoint[], checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const endpoint of endpoints) {
        if (checked) next.add(endpoint.id);
        else next.delete(endpoint.id);
      }
      return next;
    });
  }

  const sourceItems = sources.data?.items ?? [];
  const sourceTotal = sources.data?.total ?? 0;
  const searchingSources = sourceQuery.length > 0;

  return (
    <div className="page">
      <PageHeader
        title="OpenAPI import"
        eyebrow="Spec ingestion"
        description="Paste a spec URL, select endpoints by tag, turn them into plan steps, and derive an auth profile from the security scheme."
        actions={
          <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={() => { sources.reload(); sourceDetail.reload(); }}>
            Refresh
          </Button>
        }
      />

      <Panel title="Import a spec" subtitle="Only http(s) URLs resolving to allowlisted hosts are fetched by the API.">
        <form className="import-form" onSubmit={importUrl}>
          <Field label="Spec URL" htmlFor="openapi-url" required>
            <Input
              id="openapi-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="http://localhost:4100/openapi.json"
              className="mono"
              type="url"
            />
          </Field>
          <Button type="submit" variant="primary" loading={importing} icon={<Icon name="upload" size={14} />}>
            Fetch & parse
          </Button>
        </form>
        {importError !== null && (
          <FormError>
            <strong>Import failed</strong>
            <p>{errorMessage(importError)}</p>
            {isApiError(importError) && importError.status === 404 && (
              <p className="field-hint">The API stores failed sources so you can inspect and retry them below.</p>
            )}
          </FormError>
        )}
      </Panel>

      <div className="import-layout">
        <Panel title="Sources" bodyClassName="list-panel-body">
          <div className="filter-bar" role="search" aria-label="Source filters">
            <label className="search-field">
              <Icon name="search" size={14} />
              <span className="sr-only">Search sources</span>
              <Input
                type="search"
                value={sourceSearchInput}
                onChange={(event) => setSourceSearchInput(event.target.value)}
                placeholder="Search sources…"
                aria-label="Search sources"
              />
            </label>
            <div className="filter-spacer" />
            {sources.data && (
              <span className="result-count">
                {sourceTotal} source{sourceTotal === 1 ? "" : "s"}
                {searchingSources ? " matching" : ""}
              </span>
            )}
          </div>
          {sources.error !== null && <ErrorState error={sources.error} onRetry={sources.reload} />}
          {sources.loading && !sources.data ? (
            <LoadingBlock rows={5} compact />
          ) : sourceItems.length === 0 ? (
            <div className="source-empty">
              <p className="muted">{searchingSources ? "No sources match this search." : "No specs imported yet."}</p>
              {searchingSources && (
                <button type="button" className="btn btn-default btn-sm" onClick={() => setSourceSearchInput("")}>
                  Clear search
                </button>
              )}
            </div>
          ) : (
            <ul className="entity-list">
              {sourceItems.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={classNames("entity-item", sourceId === item.id && "entity-item-active")}
                    onClick={() => navigate(`/import/${item.id}`)}
                    aria-current={sourceId === item.id ? "true" : undefined}
                  >
                    <span className="entity-name">{item.title ?? "Untitled spec"}</span>
                    <span className="entity-url mono">{item.url}</span>
                    <span className="entity-meta">
                      <Badge tone={item.status === "ok" ? "good" : "bad"}>{item.status}</Badge>
                      <span>{item.endpointCount ?? 0} endpoints</span>
                      <span>{item.fetchedAt ? formatRelative(item.fetchedAt) : "never"}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sourceTotal > 0 && (
            <Pagination
              total={sourceTotal}
              limit={sourcePagination.limit}
              offset={sourcePagination.offset}
              onOffsetChange={sourcePagination.setOffset}
              onLimitChange={sourcePagination.setLimit}
              loading={sources.loading}
              itemLabel="sources"
            />
          )}
        </Panel>

        <div className="import-detail">
          {!sourceId ? (
            <Panel>
              <EmptyState
                icon={<Icon name="upload" size={26} />}
                title="Select a source"
                description="Choose an imported spec from the list, or fetch a new one above. Endpoints can be selected by tag and appended to any plan."
              />
            </Panel>
          ) : sourceDetail.loading && !source ? (
            <Panel><LoadingBlock rows={10} /></Panel>
          ) : sourceDetail.error !== null && !source ? (
            <Panel><ErrorState error={sourceDetail.error} onRetry={sourceDetail.reload} /></Panel>
          ) : source ? (
            <>
              <Panel
                title={source.title ?? "Spec source"}
                subtitle={
                  <>
                    <span className="mono">{source.url}</span> · spec {source.specVersion ?? "?"} · fetched {formatDateTime(source.fetchedAt)}
                  </>
                }
                actions={
                  <>
                    <Badge tone={source.status === "ok" ? "good" : "bad"}>{source.status}</Badge>
                    <Button size="sm" variant="default" onClick={doResync} loading={resyncing} icon={<Icon name="refresh" size={13} />}>
                      Re-sync
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => setDeleteOpen(true)} icon={<Icon name="trash" size={13} />}>
                      Delete
                    </Button>
                  </>
                }
              >
                {source.error && <div className="notice notice-bad"><div className="notice-body"><p className="mono">{source.error}</p></div></div>}
                <div className="import-stats">
                  <div><span className="label">Endpoints</span><strong className="mono">{allEndpoints.length}</strong></div>
                  <div><span className="label">Tags</span><strong className="mono">{tags.length}</strong></div>
                  <div><span className="label">Hash</span><strong className="mono">{shortHash(source.specHash)}</strong></div>
                  <div><span className="label">Selected</span><strong className="mono">{selected.size}</strong></div>
                </div>
                {resyncError !== null && <FormError>{errorMessage(resyncError)}</FormError>}
                {resync && (
                  <div className="resync-panel">
                    <h4>Re-sync diff</h4>
                    <div className="resync-diff">
                      <span className="text-good">added {resync.diff.added.length}</span>
                      <span className="text-warn">changed {resync.diff.changed.length}</span>
                      <span className="text-bad">removed {resync.diff.removed.length}</span>
                    </div>
                    {resync.diff.added.length > 0 && <DiffList label="Added" items={resync.diff.added} tone="good" />}
                    {resync.diff.changed.length > 0 && <DiffList label="Changed" items={resync.diff.changed} tone="warn" />}
                    {resync.diff.removed.length > 0 && <DiffList label="Removed" items={resync.diff.removed} tone="bad" />}
                    {resync.removedInUse.length > 0 && (
                      <div className="notice notice-warn">
                        <Icon name="alert" size={16} />
                        <div className="notice-body">
                          <strong>Removed endpoints are referenced by plans</strong>
                          <ul className="tight-list">
                            {resync.removedInUse.map((usage) => (
                              <li key={`${usage.planId}-${usage.stepId}`}>
                                <Link to={`/plans/${usage.planId}`}>{usage.planName}</Link> v{usage.version} ·{" "}
                                <span className="mono">{usage.stepId} ({usage.method} {usage.path})</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </Panel>

              {source.suggestedAuth && (
                <Panel title="Suggested auth profile" subtitle="Derived from the spec security schemes and login operation.">
                  <div className="auth-suggest">
                    <div className="auth-suggest-detail">
                      <span className="mono">{source.suggestedAuth.login.method} {source.suggestedAuth.login.path}</span>
                      <span className="cell-sub">
                        extract {source.suggestedAuth.extract.map((rule) => rule.var).join(", ") || "—"} · apply{" "}
                        {source.suggestedAuth.apply.type} {source.suggestedAuth.apply.header}
                      </span>
                    </div>
                    <div className="form-grid form-grid-2">
                      <Field label="Profile name" htmlFor="suggested-auth-name">
                        <Input id="suggested-auth-name" value={authName} onChange={(event) => setAuthName(event.target.value)} />
                      </Field>
                      <Field label="Attach to environment" htmlFor="suggested-auth-env">
                        <Select id="suggested-auth-env" value={authEnvironment} onChange={(event) => setAuthEnvironment(event.target.value)}>
                          <option value="">Do not attach</option>
                          {(environments.data?.items ?? []).map((environment) => (
                            <option key={environment.id} value={environment.id}>{environment.name}</option>
                          ))}
                        </Select>
                      </Field>
                    </div>
                    <Button
                      variant="default"
                      onClick={createAuthProfile}
                      loading={authBusy}
                      disabled={!authName.trim()}
                      icon={<Icon name="shield" size={14} />}
                    >
                      Create auth profile
                    </Button>
                    {authError !== null && <FormError>{errorMessage(authError)}</FormError>}
                    {authInfo && <InlineNotice tone="good">{authInfo}</InlineNotice>}
                  </div>
                </Panel>
              )}

              <Panel
                title="Endpoints"
                subtitle="Select endpoints, then append them as steps to a plan group. Success statuses become expect.status."
                bodyClassName="import-endpoint-panel"
              >
                <div className="import-endpoint-layout">
                  <nav className="tag-tree" aria-label="Endpoint tags">
                    <button
                      type="button"
                      className={classNames("tag-item", tag === null && "tag-item-active")}
                      onClick={() => setTag(null)}
                    >
                      <span>All endpoints</span>
                      <span className="mono">{allEndpoints.length}</span>
                    </button>
                    {tags.map(([name, count]) => (
                      <button
                        key={name}
                        type="button"
                        className={classNames("tag-item", tag === name && "tag-item-active")}
                        onClick={() => setTag(name)}
                      >
                        <span className="mono">{name}</span>
                        <span className="mono">{count}</span>
                      </button>
                    ))}
                  </nav>

                  <div className="endpoint-browser">
                    <div className="endpoint-browser-toolbar">
                      <label className="search-field">
                        <Icon name="search" size={14} />
                        <span className="sr-only">Filter endpoints</span>
                        <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter endpoints…" type="search" />
                      </label>
                      <Select value={method} onChange={(event) => setMethod(event.target.value)} aria-label="Filter by method">
                        <option value="">All methods</option>
                        {["GET", "POST", "PUT", "PATCH", "DELETE"].map((value) => (
                          <option key={value} value={value}>{value}</option>
                        ))}
                      </Select>
                      <span className="result-count">{filtered.length} shown</span>
                    </div>

                    {grouped.length === 0 ? (
                      <EmptyState title="No endpoints match" description="Adjust the tag, method or search filter." />
                    ) : (
                      <div className="endpoint-tree">
                        {grouped.map(([groupName, endpoints]) => {
                          const allChecked = endpoints.every((endpoint) => selected.has(endpoint.id));
                          return (
                            <section className="endpoint-group" key={groupName}>
                              <header className="endpoint-group-head">
                                <label className="group-check">
                                  <input
                                    type="checkbox"
                                    className="checkbox"
                                    checked={allChecked}
                                    onChange={(event) => toggleGroup(endpoints, event.target.checked)}
                                    aria-label={`Select all endpoints in ${groupName}`}
                                  />
                                  <span className="mono">{groupName}</span>
                                  <span className="muted">{endpoints.length}</span>
                                </label>
                              </header>
                              {endpoints.map((endpoint) => (
                                <label className="endpoint-option" key={endpoint.id}>
                                  <input
                                    type="checkbox"
                                    className="checkbox"
                                    checked={selected.has(endpoint.id)}
                                    onChange={() => toggleEndpoint(endpoint.id)}
                                  />
                                  <span className={classNames("method-tag", `method-${endpoint.method.toLowerCase()}`)}>
                                    {endpoint.method.toUpperCase()}
                                  </span>
                                  <span className="endpoint-path mono">{endpoint.path}</span>
                                  <span className="endpoint-summary">{endpoint.summary ?? endpoint.operationId ?? endpoint.id}</span>
                                  {endpoint.requestBody && <span className="badge badge-neutral mono">body</span>}
                                  <span className="endpoint-param-count mono">{endpoint.parameters.length} params</span>
                                </label>
                              ))}
                            </section>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="add-steps-bar">
                  <span className="result-count">{selected.size} selected</span>
                  <label className="inline-select">
                    <span>Plan</span>
                    <Select
                      value={planId}
                      onChange={(event) => setPlanId(event.target.value)}
                      aria-label="Target plan"
                    >
                      <option value="">Choose plan…</option>
                      {(plans.data?.items ?? []).map((plan: PlanSummary) => (
                        <option key={plan.id} value={plan.id}>{plan.name} · v{plan.version ?? "?"}</option>
                      ))}
                    </Select>
                  </label>
                  <label className="inline-select">
                    <span>Group</span>
                    <Select
                      value={groupId}
                      onChange={(event) => setGroupId(event.target.value)}
                      aria-label="Target group"
                      disabled={!selectedPlan?.plan}
                    >
                      {(selectedPlan?.plan?.groups ?? []).map((group) => (
                        <option key={group.id} value={group.id}>{group.name || group.id}</option>
                      ))}
                    </Select>
                  </label>
                  <Button
                    variant="primary"
                    onClick={addToPlan}
                    loading={adding}
                    disabled={selected.size === 0 || !planId || !groupId}
                    icon={<Icon name="plus" size={14} />}
                  >
                    Add {selected.size || ""} step{selected.size === 1 ? "" : "s"}
                  </Button>
                </div>
                {addError !== null && <FormError>{errorMessage(addError)}</FormError>}
                {addInfo && <InlineNotice tone="good">{addInfo}</InlineNotice>}
              </Panel>
            </>
          ) : null}
        </div>
      </div>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="Delete this spec source?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={deleting} onClick={removeSource} icon={<Icon name="trash" size={14} />}>
              Delete source
            </Button>
          </>
        }
      >
        <p>Deleting removes the cached catalog and import history. Generated plan steps are not affected.</p>
        {resyncError !== null && <FormError>{errorMessage(resyncError)}</FormError>}
      </Modal>
    </div>
  );
}

function DiffList({ label, items, tone }: { label: string; items: string[]; tone: "good" | "warn" | "bad" }) {
  return (
    <div className={`diff-list diff-${tone}`}>
      <span className="label">{label}</span>
      <div className="badge-row">
        {items.slice(0, 12).map((item) => <span key={item} className="badge badge-neutral mono">{item}</span>)}
        {items.length > 12 && <span className="muted">+{items.length - 12} more</span>}
      </div>
    </div>
  );
}
