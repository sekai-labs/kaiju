import { useEffect, useState } from "react";
import { api, errorMessage } from "../api/client";
import { useResource } from "../hooks/useResource";
import { Button, Checkbox, Field, FormError, InlineNotice, Input, LoadingBlock, Panel, Textarea } from "../components/ui";
import { Icon } from "../components/Icon";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";
import { classNames, formatDateTime, shortId } from "../lib/format";

export function SettingsPage() {
  const settings = useResource((signal) => api.getSettings(signal), []);
  const audit = useResource((signal) => api.getAudit(100, signal), []);

  const [killSwitch, setKillSwitch] = useState(false);
  const [approvalThreshold, setApprovalThreshold] = useState(100);
  const [allowlistEnforced, setAllowlistEnforced] = useState(true);
  const [maxVus, setMaxVus] = useState(500);
  const [maxDuration, setMaxDuration] = useState(1800);
  const [maxRate, setMaxRate] = useState(5000);
  const [allowlist, setAllowlist] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [projectError, setProjectError] = useState<unknown>(null);
  const [settingsInfo, setSettingsInfo] = useState<string | null>(null);
  const [projectInfo, setProjectInfo] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);

  useEffect(() => {
    if (!settings.data) return;
    setKillSwitch(settings.data.killSwitch);
    setApprovalThreshold(settings.data.approvalVuThreshold);
    setAllowlistEnforced(settings.data.allowlistEnforced);
    setMaxVus(settings.data.project.maxVus);
    setMaxDuration(settings.data.project.maxDurationSeconds);
    setMaxRate(settings.data.project.maxRatePerSecond);
    setAllowlist(settings.data.project.targetAllowlist.join("\n"));
  }, [settings.data]);

  async function saveSettings() {
    if (killSwitch && !settings.data?.killSwitch) {
      setConfirmKill(true);
      return;
    }
    await applySettings();
  }

  async function applySettings() {
    setSavingSettings(true);
    setSettingsError(null);
    setSettingsInfo(null);
    try {
      const result = await api.updateSettings({
        killSwitch,
        approvalVuThreshold: approvalThreshold,
        allowlistEnforced,
      });
      settings.setData(result);
      setSettingsInfo("Run guardrails saved.");
      setConfirmKill(false);
      audit.reload();
    } catch (cause) {
      setSettingsError(cause);
    } finally {
      setSavingSettings(false);
    }
  }

  async function saveProject() {
    setSavingProject(true);
    setProjectError(null);
    setProjectInfo(null);
    try {
      await api.updateProject({
        maxVus,
        maxDurationSeconds: maxDuration,
        maxRatePerSecond: maxRate,
        targetAllowlist: allowlist.split(/[\s,\n]+/).map((host) => host.trim()).filter(Boolean),
      });
      setProjectInfo("Project limits and allowlist saved.");
      settings.reload();
      audit.reload();
    } catch (cause) {
      setProjectError(cause);
    } finally {
      setSavingProject(false);
    }
  }

  const auditItems = audit.data?.items ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Settings"
        eyebrow="Guardrails & audit"
        description="Global kill switch, target allowlist, project ceilings, and the immutable audit trail for this project."
        actions={
          <Button
            variant="ghost"
            icon={<Icon name="refresh" size={14} />}
            onClick={() => { settings.reload(); audit.reload(); }}
          >
            Refresh
          </Button>
        }
      />

      {settings.error !== null && <ErrorState error={settings.error} onRetry={settings.reload} />}

      <div className="settings-grid">
        <Panel
          title="Run guardrails"
          subtitle="Applied by the API before any run is queued."
          actions={
            <span className={classNames("kill-indicator", killSwitch ? "kill-armed" : "kill-safe")}>
              <span className="kill-dot" aria-hidden="true" />
              {killSwitch ? "KILL SWITCH ARMED" : "runs permitted"}
            </span>
          }
        >
          {settings.loading && !settings.data ? (
            <LoadingBlock rows={4} compact />
          ) : (
            <div className="settings-form">
              {settingsError !== null && <FormError>{errorMessage(settingsError)}</FormError>}
              {settingsInfo && <InlineNotice tone="good">{settingsInfo}</InlineNotice>}
              <div className={classNames("kill-row", killSwitch && "kill-row-armed")}>
                <Checkbox
                  label="Global kill switch"
                  hint="Blocks all run creation with 403 until disabled. Existing runs continue."
                  checked={killSwitch}
                  onChange={setKillSwitch}
                />
                <Icon name="shield" size={22} />
              </div>
              <div className="form-grid form-grid-2">
                <Field label="Approval VU threshold" htmlFor="approval-threshold" hint="Runs above this demand require approval in the API workflow.">
                  <Input
                    id="approval-threshold"
                    type="number"
                    min={1}
                    value={approvalThreshold}
                    onChange={(event) => setApprovalThreshold(Number(event.target.value))}
                    className="mono"
                  />
                </Field>
                <div className="field checkbox-field">
                  <span className="field-label">Host allowlist</span>
                  <Checkbox
                    label="Enforce allowlist"
                    hint="Reject target hosts outside the project allowlist when non-empty."
                    checked={allowlistEnforced}
                    onChange={setAllowlistEnforced}
                  />
                </div>
              </div>
              <div className="form-actions">
                <Button variant="primary" onClick={saveSettings} loading={savingSettings} icon={<Icon name="check" size={14} />}>
                  Save guardrails
                </Button>
              </div>
              {confirmKill && (
                <div className="notice notice-warn" role="alert">
                  <Icon name="alert" size={16} />
                  <div className="notice-body">
                    <strong>Arm the global kill switch?</strong>
                    <p>Every new run in this project will be rejected until the switch is turned off.</p>
                    <div className="form-actions">
                      <Button variant="danger" size="sm" loading={savingSettings} onClick={applySettings}>
                        Arm kill switch
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setConfirmKill(false)}>Cancel</Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </Panel>

        <Panel title="Project limits" subtitle="Hard ceilings enforced at run creation.">
          {settings.loading && !settings.data ? (
            <LoadingBlock rows={4} compact />
          ) : (
            <div className="settings-form">
              {projectError !== null && <FormError>{errorMessage(projectError)}</FormError>}
              {projectInfo && <InlineNotice tone="good">{projectInfo}</InlineNotice>}
              <div className="form-grid form-grid-3">
                <Field label="Max VUs" htmlFor="max-vus">
                  <Input id="max-vus" type="number" min={1} value={maxVus} onChange={(event) => setMaxVus(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Max duration (s)" htmlFor="max-duration">
                  <Input id="max-duration" type="number" min={10} value={maxDuration} onChange={(event) => setMaxDuration(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Max rate (req/s)" htmlFor="max-rate">
                  <Input id="max-rate" type="number" min={1} value={maxRate} onChange={(event) => setMaxRate(Number(event.target.value))} className="mono" />
                </Field>
              </div>
              <Field
                label="Project target allowlist"
                htmlFor="project-allowlist"
                hint="One host or *.suffix per line. Empty disables host filtering for run creation."
              >
                <Textarea
                  id="project-allowlist"
                  rows={5}
                  value={allowlist}
                  onChange={(event) => setAllowlist(event.target.value)}
                  placeholder={"localhost\n*.staging.example.com"}
                  className="mono"
                />
              </Field>
              <div className="form-actions">
                <Button variant="primary" onClick={saveProject} loading={savingProject} icon={<Icon name="check" size={14} />}>
                  Save project limits
                </Button>
              </div>
            </div>
          )}
        </Panel>
      </div>

      <Panel
        title="Audit log"
        subtitle="Newest first. Up to 100 most recent actions."
        actions={
          <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={13} />} onClick={audit.reload}>
            Refresh
          </Button>
        }
        bodyClassName="table-panel-body"
      >
        {audit.error !== null && <ErrorState error={audit.error} onRetry={audit.reload} />}
        {audit.loading && auditItems.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : auditItems.length === 0 ? (
          <p className="muted">No audit entries recorded.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table audit-table">
              <caption className="sr-only">Audit log</caption>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Action</th>
                  <th scope="col">Target</th>
                  <th scope="col">Detail</th>
                  <th scope="col">IP</th>
                </tr>
              </thead>
              <tbody>
                {auditItems.map((entry) => (
                  <tr key={entry.id}>
                    <td className="mono">{formatDateTime(entry.createdAt)}</td>
                    <td>{entry.email ?? (entry.agentId ? `agent ${shortId(entry.agentId)}` : entry.userId ? shortId(entry.userId) : "system")}</td>
                    <td><span className="badge badge-neutral mono">{entry.action}</span></td>
                    <td>
                      {entry.targetType ? (
                        <span className="mono">{entry.targetType} · {shortId(entry.targetId)}</span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td><code className="snippet" title={JSON.stringify(entry.detail)}>{JSON.stringify(entry.detail)}</code></td>
                    <td className="mono">{entry.ip ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
