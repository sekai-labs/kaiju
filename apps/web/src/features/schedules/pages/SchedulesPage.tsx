import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type { EnvironmentDto, PlanSummary, ScheduleDto, ScheduleWebhook, SuiteDto } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import {
  Button,
  Checkbox,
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
import { formatDateTime, shortId } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

const CRON_PRESETS = [
  { label: "Every 5 min", value: "*/5 * * * *" },
  { label: "Hourly", value: "0 * * * *" },
  { label: "Daily 02:00", value: "0 2 * * *" },
  { label: "Weekdays 09:00", value: "0 9 * * 1-5" },
  { label: "Weekly Mon 09:00", value: "0 9 * * 1" },
];

export function SchedulesPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const schedules = useResource(
    (signal) =>
      api.listSchedulesPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const plans = useResource((signal) => api.listPlans(signal), []);
  const suites = useResource((signal) => api.listSuites(signal), []);
  const environments = useResource((signal) => api.listEnvironments(signal), []);

  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ScheduleDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [webhookSchedule, setWebhookSchedule] = useState<ScheduleDto | null>(null);
  const [webhook, setWebhook] = useState<ScheduleWebhook | null>(null);
  const [webhookLoading, setWebhookLoading] = useState(false);
  const [webhookError, setWebhookError] = useState<unknown>(null);
  const [copied, setCopied] = useState(false);

  const items = schedules.data?.items ?? [];
  const total = schedules.data?.total ?? 0;
  const searching = q.length > 0;

  function target(schedule: ScheduleDto): { label: string; to: string } {
    if (schedule.targetType === "plan") {
      const plan = plans.data?.items.find((candidate: PlanSummary) => candidate.id === schedule.targetId);
      return { label: plan?.name ?? shortId(schedule.targetId), to: `/plans/${schedule.targetId}` };
    }
    const suite = suites.data?.items.find((candidate: SuiteDto) => candidate.id === schedule.targetId);
    return { label: suite?.name ?? shortId(schedule.targetId), to: `/suites/${schedule.targetId}` };
  }

  async function toggleEnabled(schedule: ScheduleDto, enabled: boolean) {
    setBusyId(schedule.id);
    setError(null);
    try {
      await api.updateSchedule(schedule.id, { enabled });
      schedules.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(schedule: ScheduleDto) {
    setBusyId(schedule.id);
    setError(null);
    setInfo(null);
    try {
      const result = await api.triggerSchedule(schedule.id);
      schedules.reload();
      if (result.suiteRunId) navigate(`/suite-runs/${result.suiteRunId}`);
      else if (result.runId) navigate(`/runs/${result.runId}`);
      else setInfo("Schedule triggered, but the API returned no run id.");
    } catch (cause) {
      setError(cause);
    } finally {
      setBusyId(null);
    }
  }

  async function removeSchedule() {
    if (!deleting) return;
    setDeleteBusy(true);
    setError(null);
    try {
      await api.deleteSchedule(deleting.id);
      setDeleting(null);
      schedules.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setDeleteBusy(false);
    }
  }

  async function openWebhook(schedule: ScheduleDto) {
    setWebhookSchedule(schedule);
    setWebhook(null);
    setWebhookError(null);
    setCopied(false);
    setWebhookLoading(true);
    try {
      setWebhook(await api.getScheduleWebhook(schedule.id));
    } catch (cause) {
      setWebhookError(cause);
    } finally {
      setWebhookLoading(false);
    }
  }

  async function copyWebhook() {
    if (!webhook) return;
    try {
      await navigator.clipboard.writeText(webhook.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setWebhookError(new Error("Clipboard access was denied. Select the URL and copy it manually."));
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Schedules"
        eyebrow="Cron & webhooks"
        description="Trigger plans or suites on a cron, run them now, and expose a secret-protected CI webhook per schedule."
        actions={
          <>
            <Button
              variant="ghost"
              icon={<Icon name="refresh" size={14} />}
              onClick={() => { schedules.reload(); plans.reload(); suites.reload(); }}
            >
              Refresh
            </Button>
            <Button variant="primary" icon={<Icon name="plus" size={14} />} onClick={() => setCreateOpen(true)}>
              New schedule
            </Button>
          </>
        }
      />

      <div className="filter-bar" role="search" aria-label="Schedule filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search schedules</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search schedules…"
            aria-label="Search schedules"
          />
        </label>
        <div className="filter-spacer" />
        {schedules.data && (
          <span className="result-count">
            {total} schedule{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {error !== null && <FormError><strong>Schedule action failed</strong><p>{errorMessage(error)}</p></FormError>}
      {info && <InlineNotice tone="info">{info}</InlineNotice>}
      {schedules.error !== null && <ErrorState error={schedules.error} onRetry={schedules.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {schedules.loading && items.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="clock" size={26} />}
            title={searching ? "No schedules match this search" : "No schedules yet"}
            description={
              searching
                ? "Try a different schedule name or cron expression, or clear the search to see the full list."
                : "Create a cron schedule for a plan or suite. Enable it to compute the next run, or trigger it manually at any time."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : (
                <Button variant="primary" onClick={() => setCreateOpen(true)} icon={<Icon name="plus" size={14} />}>New schedule</Button>
              )
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table schedules-table">
              <caption className="sr-only">Schedules</caption>
              <thead>
                <tr>
                  <th scope="col">Schedule</th>
                  <th scope="col">Target</th>
                  <th scope="col">Cron</th>
                  <th scope="col">Enabled</th>
                  <th scope="col">Next run</th>
                  <th scope="col">Last run</th>
                  <th scope="col">Webhook</th>
                  <th scope="col" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((schedule) => {
                  const targetInfo = target(schedule);
                  const environment = environments.data?.items.find((candidate: EnvironmentDto) => candidate.id === schedule.environmentId);
                  return (
                    <tr key={schedule.id}>
                      <td>
                        <span className="cell-strong">{schedule.name}</span>
                        <span className="cell-sub">
                          {schedule.targetType} · {environment?.name ?? "no environment"} · created {formatDateTime(schedule.createdAt)}
                        </span>
                      </td>
                      <td>
                        <Link to={targetInfo.to} className="link">{targetInfo.label}</Link>
                        <span className="cell-sub mono">{shortId(schedule.targetId)}</span>
                      </td>
                      <td><code className="snippet mono">{schedule.cron}</code></td>
                      <td>
                        <label className="toggle-row">
                          <input
                            type="checkbox"
                            className="checkbox"
                            checked={schedule.enabled}
                            disabled={busyId === schedule.id}
                            onChange={(event) => toggleEnabled(schedule, event.target.checked)}
                            aria-label={`${schedule.enabled ? "Disable" : "Enable"} schedule ${schedule.name}`}
                          />
                          <span>{schedule.enabled ? "enabled" : "paused"}</span>
                        </label>
                      </td>
                      <td className="mono">{schedule.enabled ? formatDateTime(schedule.nextRunAt) : "—"}</td>
                      <td>
                        <span className="mono">{formatDateTime(schedule.lastRunAt)}</span>
                        {schedule.lastRunId && (
                          <span className="cell-sub">
                            <Link to={`/runs/${schedule.lastRunId}`} className="mono link">{shortId(schedule.lastRunId)}</Link>
                          </span>
                        )}
                      </td>
                      <td>
                        {schedule.hasWebhookSecret ? (
                          <Button size="sm" variant="ghost" onClick={() => openWebhook(schedule)} icon={<Icon name="code" size={12} />}>
                            Webhook
                          </Button>
                        ) : (
                          <span className="muted">none</span>
                        )}
                      </td>
                      <td className="cell-action">
                        <div className="row-actions">
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={busyId === schedule.id}
                            onClick={() => runNow(schedule)}
                            icon={<Icon name="play" size={12} />}
                          >
                            Run now
                          </Button>
                          {user?.role === "admin" && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Delete schedule ${schedule.name}`}
                              onClick={() => setDeleting(schedule)}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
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
            loading={schedules.loading}
            itemLabel="schedules"
          />
        )}
      </Panel>

      <ScheduleCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        plans={plans.data?.items ?? []}
        suites={suites.data?.items ?? []}
        environments={environments.data?.items ?? []}
        onCreated={() => { schedules.reload(); setCreateOpen(false); }}
      />

      <Modal
        open={webhookSchedule !== null}
        onClose={() => setWebhookSchedule(null)}
        title={`Webhook · ${webhookSchedule?.name ?? ""}`}
        footer={<Button variant="ghost" onClick={() => setWebhookSchedule(null)}>Close</Button>}
      >
        {webhookLoading && <LoadingBlock rows={3} compact />}
        {webhookError !== null && <FormError>{errorMessage(webhookError)}</FormError>}
        {webhook && (
          <div className="webhook-block">
            <p>
              POST this URL with header <code className="mono">x-kaiju-secret</code> set to the schedule's webhook secret.
              An optional <code className="mono">{`{ "buildSha": "..." }`}</code> body labels the triggered run.
            </p>
            <div className="webhook-url">
              <code className="mono">{webhook.url}</code>
              <Button size="sm" variant="default" onClick={copyWebhook} icon={<Icon name="code" size={13} />}>
                {copied ? "Copied" : "Copy URL"}
              </Button>
            </div>
            {!webhook.hasSecret && <p className="field-hint">This schedule has no webhook secret, so the webhook is disabled.</p>}
          </div>
        )}
      </Modal>

      <Modal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "schedule"}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" loading={deleteBusy} onClick={removeSchedule} icon={<Icon name="trash" size={14} />}>
              Delete schedule
            </Button>
          </>
        }
      >
        <p>Deleting removes the cron entry and disables its CI webhook. Runs already triggered are not affected.</p>
        {error !== null && <FormError>{errorMessage(error)}</FormError>}
      </Modal>
    </div>
  );
}

function ScheduleCreateModal({
  open,
  onClose,
  plans,
  suites,
  environments,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  plans: PlanSummary[];
  suites: SuiteDto[];
  environments: EnvironmentDto[];
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [targetType, setTargetType] = useState<"plan" | "suite">("plan");
  const [targetId, setTargetId] = useState("");
  const [cron, setCron] = useState("0 2 * * *");
  const [enabled, setEnabled] = useState(true);
  const [environmentId, setEnvironmentId] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setTargetType("plan");
    setTargetId(plans[0]?.id ?? "");
    setCron("0 2 * * *");
    setEnabled(true);
    setEnvironmentId("");
    setWebhookSecret("");
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    setTargetId((current) => {
      const options = targetType === "plan" ? plans : suites;
      return options.some((option) => option.id === current) ? current : options[0]?.id ?? "";
    });
  }, [targetType, plans, suites]);

  const options = targetType === "plan" ? plans : suites;

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      await api.createSchedule({
        name: name.trim(),
        targetType,
        targetId,
        cron: cron.trim(),
        enabled,
        environmentId: environmentId || null,
        ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
      });
      onCreated();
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
      title="New schedule"
      width={600}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            onClick={submit}
            loading={submitting}
            disabled={!name.trim() || !targetId || !cron.trim()}
            icon={<Icon name="check" size={14} />}
          >
            Create schedule
          </Button>
        </>
      }
    >
      {error !== null && <FormError><strong>Schedule was not created</strong><p>{errorMessage(error)}</p></FormError>}
      <div className="form-grid form-grid-2">
        <Field label="Name" htmlFor="schedule-name" required>
          <Input id="schedule-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Nightly release gate" />
        </Field>
        <Field label="Target type" htmlFor="schedule-target-type">
          <Select
            id="schedule-target-type"
            value={targetType}
            onChange={(event) => setTargetType(event.target.value as "plan" | "suite")}
          >
            <option value="plan">Plan</option>
            <option value="suite">Suite</option>
          </Select>
        </Field>
        <Field label={targetType === "plan" ? "Plan" : "Suite"} htmlFor="schedule-target" required>
          <Select id="schedule-target" value={targetId} onChange={(event) => setTargetId(event.target.value)}>
            {options.length === 0 && <option value="">No {targetType}s available</option>}
            {targetType === "plan"
              ? plans.map((plan) => <option key={plan.id} value={plan.id}>{plan.name} · v{plan.version ?? "?"}</option>)
              : suites.map((suite) => <option key={suite.id} value={suite.id}>{suite.name} · {suite.config.items.length} items</option>)}
          </Select>
        </Field>
        <Field label="Environment" htmlFor="schedule-environment" hint="Applied to plan runs; suites keep their item environments.">
          <Select id="schedule-environment" value={environmentId} onChange={(event) => setEnvironmentId(event.target.value)}>
            <option value="">No environment</option>
            {environments.map((environment) => (
              <option key={environment.id} value={environment.id}>{environment.name}</option>
            ))}
          </Select>
        </Field>
      </div>

      <Field label="Cron expression" htmlFor="schedule-cron" required hint="Five-field cron, evaluated in server time. Server rejects invalid expressions.">
        <Input
          id="schedule-cron"
          value={cron}
          onChange={(event) => setCron(event.target.value)}
          className="mono"
          placeholder="0 2 * * *"
          spellCheck={false}
        />
      </Field>
      <div className="cron-presets" aria-label="Cron presets">
        {CRON_PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className={`cron-preset${cron === preset.value ? " cron-preset-active" : ""}`}
            onClick={() => setCron(preset.value)}
            title={preset.value}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <Field label="Webhook secret" htmlFor="schedule-secret" hint="Optional, min 8 chars. Enables POST /api/webhooks/:id with x-kaiju-secret.">
        <Input
          id="schedule-secret"
          type="password"
          value={webhookSecret}
          onChange={(event) => setWebhookSecret(event.target.value)}
          placeholder="at least 8 characters"
          autoComplete="new-password"
          className="mono"
        />
      </Field>

      <Checkbox
        label="Enabled"
        hint="Disabled schedules keep their cron but compute no next run."
        checked={enabled}
        onChange={setEnabled}
      />
    </Modal>
  );
}
