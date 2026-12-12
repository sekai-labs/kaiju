import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { AgentDto } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  FormError,
  Input,
  LoadingBlock,
  Modal,
  Panel,
  type BadgeTone,
} from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { CopyButton } from "../../../shared/components/CopyButton";
import { DeleteModal } from "../../../shared/components/DeleteModal";
import { useAuth } from "../../../shared/auth/AuthContext";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { formatBytes, formatDateTime, formatDecimal, formatInt, formatRelative } from "../../../shared/lib/format";
import { buildAgentScripts, resolveHostUrl } from "../services/setup";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

function agentTone(status: string): BadgeTone {
  if (status === "online") return "good";
  if (status === "busy") return "info";
  if (status === "offline") return "neutral";
  return "neutral";
}

function runTone(status: string): BadgeTone {
  if (status === "running") return "info";
  if (status === "queued" || status === "pending") return "warn";
  if (status === "completed") return "good";
  if (status === "failed") return "bad";
  return "neutral";
}

export function AgentsPage() {
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const [deleting, setDeleting] = useState<AgentDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const agents = useResource(
    (signal) =>
      api.listAgentsPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const [live, setLive] = useState<AgentDto[] | null>(null);
  const [streamError, setStreamError] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [region, setRegion] = useState("local");
  const [maxVus, setMaxVus] = useState("");
  const [labelsText, setLabelsText] = useState("runtime=docker");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [created, setCreated] = useState<{ agent: AgentDto; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const project = useResource((signal) => api.getProject(signal), []);
  const hostUrl = resolveHostUrl(project.data?.publicUrl, window.location.origin);
  const scripts = useMemo(
    () =>
      created
        ? buildAgentScripts({
            hostUrl,
            token: created.token,
            agent: created.agent,
            image: project.data?.agentImage,
          })
        : null,
    [created, hostUrl, project.data?.agentImage],
  );

  function openAdd(): void {
    setCreated(null);
    setFormError(null);
    setName("");
    setRegion("local");
    setMaxVus("");
    setLabelsText("runtime=docker");
    setCopied(false);
    setAddOpen(true);
  }

  function closeAdd(): void {
    setAddOpen(false);
    setCreated(null);
    setFormError(null);
  }

  async function createAgent(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError(new Error("Agent name is required."));
      return;
    }
    const trimmedMaxVus = maxVus.trim();
    let parsedMaxVus: number | undefined;
    if (trimmedMaxVus.length > 0) {
      parsedMaxVus = Number(trimmedMaxVus);
      if (!Number.isInteger(parsedMaxVus) || parsedMaxVus < 1) {
        setFormError(new Error("Max VUs must be a positive integer (or leave blank for Auto)."));
        return;
      }
    }
    const labels: Record<string, string> = {};
    for (const pair of labelsText.split(",")) {
      const part = pair.trim();
      if (!part) continue;
      const separator = part.indexOf("=");
      if (separator === -1) {
        setFormError(new Error(`Invalid label "${part}"; use key=value.`));
        return;
      }
      labels[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const result = await api.registerAgent({
        name: trimmed,
        region: region.trim() || undefined,
        ...(parsedMaxVus !== undefined
          ? { maxVus: parsedMaxVus, capacityMode: "manual" as const }
          : { capacityMode: "auto" as const }),
        labels,
      });
      setCreated({ agent: result.agent, token: result.token });
      agents.reload();
    } catch (cause) {
      setFormError(cause);
    } finally {
      setSubmitting(false);
    }
  }

  async function copyToken(): Promise<void> {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function removeAgent() {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteAgent(deleting.id);
      setDeleting(null);
      agents.reload();
    } catch (cause) {
      setDeleteError(cause);
    } finally {
      setDeleteBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    api
      .streamAgents((items) => {
        setLive(items);
        setStreamError(false);
      }, controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) setStreamError(true);
      });
    return () => controller.abort();
  }, []);

  const liveIds = useMemo(() => (live ? live.map((agent) => agent.id).sort().join("|") : null), [live]);
  useEffect(() => {
    if (liveIds !== null) agents.reload();
    // Refresh the current page when agents join or leave the fleet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveIds]);

  const pageItems = agents.data?.items ?? [];
  const total = agents.data?.total ?? 0;
  const liveById = useMemo(() => new Map((live ?? []).map((agent) => [agent.id, agent])), [live]);
  const items = useMemo(
    () => pageItems.map((agent) => liveById.get(agent.id) ?? agent),
    [pageItems, liveById],
  );
  const fleet = live ?? pageItems;
  const registered = live ? live.length : total;
  const busy = fleet.filter((agent) => agent.status === "busy").length;
  const onlineAgents = fleet.filter((agent) => agent.status !== "offline" && agent.status !== "disabled");
  const online = onlineAgents.length;
  const fleetMaxVus = onlineAgents.reduce((sum, agent) => sum + agent.maxVus, 0);
  const fleetCpuCores = onlineAgents.reduce((sum, agent) => sum + (agent.cpuCores ?? 0), 0);
  const fleetMemBytes = onlineAgents.reduce((sum, agent) => sum + (agent.memoryTotalBytes ?? 0), 0);
  const searching = q.length > 0;

  return (
    <div className="page">
      <PageHeader
        title="Agents"
        eyebrow="Execution fleet"
        description="Agents claim queued runs, stream metric windows and report generator health. This view updates live as work is claimed and finished."
        actions={
          <>
            {user?.role === "admin" && (
              <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={openAdd}>
                Add agent
              </Button>
            )}
            <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={agents.reload} loading={agents.loading}>
              Refresh
            </Button>
          </>
        }
      />

      <div className="filter-bar" role="search" aria-label="Agent filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search agents</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search agents…"
            aria-label="Search agents"
          />
        </label>
        <div className="filter-spacer" />
        {agents.data && (
          <span className="result-count">
            {total} agent{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {agents.error !== null && <ErrorState error={agents.error} onRetry={agents.reload} />}
      {streamError && (
        <p className="page-footnote">
          <Icon name="alert" size={13} /> Live stream unavailable; use Refresh. The fleet keeps working.
        </p>
      )}

      <div className="agent-stats">
        <div className="agent-stat">
          <span className="label">Registered</span>
          <strong>{formatInt(registered)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Reporting</span>
          <strong>{formatInt(online)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Working now</span>
          <strong>{formatInt(busy)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Fleet VU capacity</span>
          <strong>{formatInt(fleetMaxVus)}</strong>
        </div>
        <div className="agent-stat">
          <span className="label">Online CPU / RAM</span>
          <strong>
            {fleetCpuCores > 0 ? `${formatDecimal(fleetCpuCores, 1)}c` : "—"}
            {fleetMemBytes > 0 ? ` · ${formatBytes(fleetMemBytes)}` : ""}
          </strong>
        </div>
      </div>

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {agents.loading && !agents.data ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="agents" size={26} />}
            title={searching ? "No agents match this search" : "No agents registered"}
            description={
              searching
                ? "Try a different agent name, region or label, or clear the search to see the full fleet."
                : "Start an agent with its token. It registers, then polls the orchestration API for queued runs and streams status as work completes."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table agents-table">
              <caption className="sr-only">Registered agents</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col">CPU</th>
                  <th scope="col">RAM</th>
                  <th scope="col">Current work</th>
                  <th scope="col">Last finished</th>
                  <th scope="col" className="num">Completed</th>
                  <th scope="col" className="num">Failed</th>
                  <th scope="col" className="num">Max VUs</th>
                  <th scope="col">Heartbeat</th>
                  <th scope="col">Labels</th>
                  <th scope="col" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((agent: AgentDto) => (
                  <tr key={agent.id}>
                    <td>
                      <Link className="run-link cell-strong" to={`/agents/${agent.id}`}>
                        {agent.name}
                      </Link>
                      <span className="cell-sub mono">
                        {agent.id.slice(0, 8)} · {agent.region ?? "no region"}
                        {agent.version ? ` · ${agent.version}` : ""}
                      </span>
                    </td>
                    <td>
                      <div className="badge-row">
                        <Badge tone={agentTone(agent.status)}>{agent.status}</Badge>
                        {agent.updateAvailable && (
                          <Badge tone="warn">
                            Update {agent.latestVersion ? `v${agent.latestVersion}` : "available"}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td>
                      {agent.cpuCores != null || agent.cpuPercent != null ? (
                        <div className="agent-run-cell">
                          <span className="mono">
                            {agent.cpuPercent != null ? `${formatDecimal(agent.cpuPercent, 1)}%` : "—"}
                          </span>
                          <span className="cell-sub mono">
                            {agent.cpuCores != null ? `${formatDecimal(agent.cpuCores, 1)} cores` : ""}
                          </span>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {agent.memoryTotalBytes != null ? (
                        <div className="agent-run-cell">
                          <span className="mono">
                            {agent.memoryUsedBytes != null ? formatBytes(agent.memoryUsedBytes) : "—"}
                          </span>
                          <span className="cell-sub mono">of {formatBytes(agent.memoryTotalBytes)}</span>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {agent.currentRun ? (
                        <div className="agent-run-cell">
                          <Link className="run-link" to={`/runs/${agent.currentRun.id}`}>
                            {agent.currentRun.planName ?? agent.currentRun.id.slice(0, 8)}
                          </Link>
                          <Badge tone={runTone(agent.currentRun.status)}>{agent.currentRun.status}</Badge>
                          <span className="cell-sub mono">
                            {agent.currentRun.startedAt ? `started ${formatRelative(agent.currentRun.startedAt)}` : "claimed"}
                          </span>
                        </div>
                      ) : (
                        <span className="muted">Idle</span>
                      )}
                    </td>
                    <td>
                      {agent.lastRun ? (
                        <div className="agent-run-cell">
                          <Link className="run-link" to={`/runs/${agent.lastRun.id}`}>
                            {agent.lastRun.planName ?? agent.lastRun.id.slice(0, 8)}
                          </Link>
                          <Badge tone={runTone(agent.lastRun.status)}>{agent.lastRun.status}</Badge>
                          <span className="cell-sub mono">
                            {agent.lastRun.endedAt ? formatRelative(agent.lastRun.endedAt) : "—"}
                          </span>
                        </div>
                      ) : (
                        <span className="muted">No finished runs</span>
                      )}
                    </td>
                    <td className="num mono">{formatInt(agent.completedCount)}</td>
                    <td className="num mono">{formatInt(agent.failedCount)}</td>
                    <td className="num mono">
                      <span>{formatInt(agent.maxVus)}</span>
                      <span className="cell-sub mono">{agent.capacityMode ?? "auto"}</span>
                    </td>
                    <td>
                      <span>{agent.lastHeartbeatAt ? formatRelative(agent.lastHeartbeatAt) : "never"}</span>
                      <span className="cell-sub mono">{agent.lastHeartbeatAt ? formatDateTime(agent.lastHeartbeatAt) : "—"}</span>
                    </td>
                    <td>
                      {Object.keys(agent.labels ?? {}).length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <div className="badge-row">
                          {Object.entries(agent.labels).map(([key, value]) => (
                            <span key={key} className="badge badge-neutral mono" title={JSON.stringify(value)}>
                              {key}={typeof value === "string" ? value : JSON.stringify(value)}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="cell-action">
                      {user?.role === "admin" && (
                        <div className="row-actions">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              void api
                                .updateAgent(agent.id, {
                                  status: agent.status === "disabled" ? "offline" : "disabled",
                                })
                                .then(() => agents.reload())
                                .catch((err) => {
                                  setFormError(err);
                                });
                            }}
                          >
                            {agent.status === "disabled" ? "Enable" : "Disable"}
                          </Button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Delete agent ${agent.name}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(agent);
                            }}
                          >
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && (
          <Pagination
            total={total}
            limit={pagination.limit}
            offset={pagination.offset}
            onOffsetChange={pagination.setOffset}
            onLimitChange={pagination.setLimit}
            loading={agents.loading}
            itemLabel="agents"
          />
        )}
      </Panel>
      <p className="page-footnote">
        <Icon name="shield" size={13} /> Agent tokens are scoped to agent routes and run ingest; they never hold database credentials.
      </p>

      <Modal
        open={addOpen}
        onClose={closeAdd}
        title={created ? "Agent created" : "Add agent"}
        width={560}
        footer={
          created ? (
            <Button variant="primary" onClick={closeAdd}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={closeAdd}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void createAgent()}
                loading={submitting}
                icon={<Icon name="plus" size={14} />}
              >
                Create agent
              </Button>
            </>
          )
        }
      >
        {created ? (
          <div className="agent-created">
            <p>
              Agent <strong>{created.agent.name}</strong> was registered. Copy its token now — it is shown once and
              cannot be retrieved again.
            </p>
            <pre className="token-box">{created.token}</pre>
            <div className="form-actions">
              <Button variant="default" onClick={() => void copyToken()} icon={<Icon name="check" size={14} />}>
                {copied ? "Copied" : "Copy token"}
              </Button>
              <CopyButton value={hostUrl} label="Copy host URL" />
            </div>
            {scripts && (
              <>
                <div>
                  <p className="field-label">Run from a checkout</p>
                  <pre className="agent-script">{scripts.cli}</pre>
                  <div className="form-actions">
                    <CopyButton value={scripts.cli} label="Copy script" />
                  </div>
                  <p className="field-hint">
                    Requires Bun and k6 on <span className="mono">PATH</span>. The agent polls{" "}
                    <span className="mono">{hostUrl}</span>
                    {project.data?.publicUrl ? " (project Host URL)" : " (this browser's origin)"} and claims queued
                    runs.
                  </p>
                </div>
                {scripts.docker && (
                  <div>
                    <p className="field-label">Run with Docker</p>
                    <pre className="agent-script">{scripts.docker}</pre>
                    <div className="form-actions">
                      <CopyButton value={scripts.docker} label="Copy command" />
                    </div>
                    <p className="field-hint">The published image bundles k6; no local toolchain is required.</p>
                  </div>
                )}
              </>
            )}
            <p className="field-hint">Rotate the token by registering the same name again.</p>
          </div>
        ) : (
          <div className="agent-form">
            {formError !== null && (
              <FormError>
                <strong>Agent was not created</strong>
                <p>{errorMessage(formError)}</p>
              </FormError>
            )}
            <Field label="Name" htmlFor="agent-name" hint="Unique per project; used to identify the worker." required>
              <Input
                id="agent-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="agent-2"
                autoFocus
              />
            </Field>
            <div className="agent-form-row">
              <Field label="Region" htmlFor="agent-region" hint="Free-form, e.g. local or ap-southeast-1.">
                <Input
                  id="agent-region"
                  value={region}
                  onChange={(event) => setRegion(event.target.value)}
                  placeholder="local"
                  className="mono"
                />
              </Field>
              <Field
                label="Max VUs (optional)"
                htmlFor="agent-max-vus"
                hint="Leave blank to auto-diagnose from CPU & RAM in real time."
              >
                <Input
                  id="agent-max-vus"
                  type="number"
                  min={1}
                  step={1}
                  value={maxVus}
                  onChange={(event) => setMaxVus(event.target.value)}
                  placeholder="Auto (CPU & RAM)"
                />
              </Field>
            </div>
            <Field
              label="Labels"
              htmlFor="agent-labels"
              hint="Optional comma-separated key=value pairs."
            >
              <Input
                id="agent-labels"
                value={labelsText}
                onChange={(event) => setLabelsText(event.target.value)}
                placeholder="runtime=docker,network=private"
                className="mono"
              />
            </Field>
            <p className="field-hint">
              The agent will poll the orchestration API, claim queued runs up to its VU cap, and stream status,
              metrics and logs until completion.
            </p>
          </div>
        )}
      </Modal>

      <DeleteModal
        open={deleting !== null}
        title={`Delete ${deleting?.name ?? "agent"}?`}
        description="This revokes the agent token immediately. Runs the agent already claimed are left to time out; their results are kept."
        confirmLabel="Delete agent"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void removeAgent()}
      />
    </div>
  );
}
