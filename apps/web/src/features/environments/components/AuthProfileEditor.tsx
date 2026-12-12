import { useState } from "react";
import { api, errorMessage } from "../../../shared/api/client";
import type { AuthProfileConfig, AuthProfileDto, ExtractRule } from "../../../shared/api/types";
import { Button, Checkbox, Field, FormError, Input, InlineNotice, Modal, Select, Textarea } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { KeyValueEditor } from "../../../shared/components/KeyValueEditor";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const FROM_OPTIONS: Array<ExtractRule["from"]> = ["body", "header", "status", "text"];

function defaultRule(): ExtractRule {
  return { var: "token", from: "body", jsonPath: "$.token" };
}

export function AuthProfileEditor({
  profile,
  owner,
  defaultShareGlobally = false,
  onSaved,
  onDeleted,
}: {
  profile: AuthProfileDto | null;
  /** New profiles are created inside this environment/plan. */
  owner?: { type: "environment" | "plan"; id: string };
  defaultShareGlobally?: boolean;
  onSaved: (profile: AuthProfileDto) => void;
  onDeleted: () => void;
}) {
  const config = profile?.config ?? null;
  const isPlanLocal = owner?.type === "plan" || profile?.ownerType === "plan";
  const isEnvironmentOwned = owner?.type === "environment" || profile?.ownerType === "environment";
  const ownerId = owner?.id ?? profile?.ownerId ?? null;
  const [name, setName] = useState(profile?.name ?? "");
  const [shareGlobally, setShareGlobally] = useState(profile?.shareGlobally ?? defaultShareGlobally);
  const [method, setMethod] = useState(config?.login?.method ?? "POST");
  const [path, setPath] = useState(config?.login?.path ?? "/login");
  const [bodyType, setBodyType] = useState<NonNullable<AuthProfileConfig["login"]["bodyType"]>>(
    config?.login?.bodyType ?? "json",
  );
  const [headers, setHeaders] = useState<Record<string, string>>(config?.login?.headers ?? { "Content-Type": "application/json" });
  const [bodyText, setBodyText] = useState(
    profile?.bodyRedacted || config?.login?.body === undefined
      ? ""
      : typeof config.login.body === "string"
        ? config.login.body
        : JSON.stringify(config.login.body, null, 2),
  );
  const [rules, setRules] = useState<ExtractRule[]>(config?.extract?.length ? config.extract : [defaultRule()]);
  const [applyType, setApplyType] = useState<AuthProfileConfig["apply"]["type"]>(config?.apply?.type ?? "bearer");
  const [applyHeader, setApplyHeader] = useState(config?.apply?.header ?? "Authorization");
  const [applyPrefix, setApplyPrefix] = useState(config?.apply?.prefix ?? "Bearer ");
  const [applyQuery, setApplyQuery] = useState(config?.apply?.queryParam ?? "access_token");
  const [refreshEvery, setRefreshEvery] = useState(config?.refreshEveryIterations ?? 0);
  const [refreshSkew, setRefreshSkew] = useState(config?.refreshSkewSeconds ?? 30);
  const [variables, setVariables] = useState<Record<string, string>>(config?.variables ?? {});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const isNew = !profile;
  const redacted = Boolean(profile?.bodyRedacted);
  const bodyProvided = bodyText.trim().length > 0;
  const nameOnlyMode = redacted && !bodyProvided;

  function buildConfig(): AuthProfileConfig {
    let body: unknown;
    if (bodyProvided) {
      if (bodyType === "json") body = JSON.parse(bodyText);
      else body = bodyText;
    }
    return {
      login: {
        method,
        path: path.trim(),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        bodyType,
        ...(bodyProvided ? { body } : {}),
      },
      extract: rules
        .filter((rule) => rule.var.trim())
        .map((rule) => ({
          ...rule,
          var: rule.var.trim(),
          ...(rule.jsonPath?.trim() ? { jsonPath: rule.jsonPath.trim() } : {}),
          ...(rule.header?.trim() ? { header: rule.header.trim() } : {}),
          ...(rule.regex?.trim() ? { regex: rule.regex.trim() } : {}),
          ...(rule.default?.trim() ? { default: rule.default.trim() } : {}),
        })),
      apply: {
        type: applyType,
        header: applyHeader,
        prefix: applyPrefix,
        queryParam: applyQuery,
      },
      refreshEveryIterations: refreshEvery,
      refreshSkewSeconds: refreshSkew,
      ...(Object.keys(variables).length > 0 ? { variables } : {}),
    };
  }

  async function save() {
    setSaving(true);
    setError(null);
    setInfo(null);
    try {
      if (profile && nameOnlyMode) {
        const updated = isPlanLocal && ownerId
          ? await api.updatePlanAuthProfile(ownerId, profile.id, { name: name.trim() })
          : isEnvironmentOwned
            ? await api.updateAuthProfile(
                profile.id,
                { name: name.trim(), shareGlobally },
                ownerId ? { environmentId: ownerId } : undefined,
              )
            : await api.updateAuthProfile(profile.id, { name: name.trim() });
        onSaved(updated);
        setInfo("Name updated. The redacted login body and configuration were preserved unchanged.");
        return;
      }
      const configValue = buildConfig();
      let result: AuthProfileDto;
      if (isPlanLocal) {
        if (!ownerId) throw new Error("A plan is required to save a plan-local auth profile");
        result = profile
          ? await api.updatePlanAuthProfile(ownerId, profile.id, { name: name.trim(), config: configValue })
          : await api.createPlanAuthProfile(ownerId, { name: name.trim(), config: configValue });
      } else if (isEnvironmentOwned && ownerId) {
        result = profile
          ? await api.updateAuthProfile(
              profile.id,
              { name: name.trim(), config: configValue, shareGlobally },
              { environmentId: ownerId },
            )
          : await api.createAuthProfile({
              name: name.trim(),
              config: configValue,
              ownerType: "environment",
              ownerId,
              shareGlobally,
            });
      } else {
        result = profile
          ? await api.updateAuthProfile(profile.id, { name: name.trim(), config: configValue })
          : await api.createAuthProfile({ name: name.trim(), config: configValue });
      }
      onSaved(result);
      setInfo(profile ? "Auth profile updated." : "Auth profile created.");
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!profile) return;
    setDeleting(true);
    setError(null);
    try {
      if (isPlanLocal && ownerId) {
        await api.deletePlanAuthProfile(ownerId, profile.id);
      } else if (isEnvironmentOwned && ownerId) {
        await api.deleteAuthProfile(profile.id, { environmentId: ownerId });
      } else {
        await api.deleteAuthProfile(profile.id);
      }
      setDeleteOpen(false);
      onDeleted();
    } catch (cause) {
      setError(cause);
    } finally {
      setDeleting(false);
    }
  }

  function updateRule(index: number, patch: Partial<ExtractRule>) {
    setRules((current) => current.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
  }

  return (
    <div className="auth-editor">
      {error !== null && (
        <FormError>
          <strong>{isNew ? "Could not create auth profile" : "Could not save auth profile"}</strong>
          <p>{errorMessage(error)}</p>
        </FormError>
      )}
      {info && <InlineNotice tone="good">{info}</InlineNotice>}
      {redacted && (
        <InlineNotice tone="warn">
          The login request body is redacted on read. Re-enter it to edit any config field; saving with an empty body updates only the name and preserves the stored configuration.
        </InlineNotice>
      )}
      {isPlanLocal && (
        <InlineNotice tone="info">
          This profile is stored encrypted for this plan only. It is not selectable from other plans and never appears in plan JSON, summaries or exports.
        </InlineNotice>
      )}
      {isEnvironmentOwned && (
        <InlineNotice tone="info">
          This profile belongs to this environment. Leave sharing off to keep it private to the environment.
        </InlineNotice>
      )}

      <div className="form-grid form-grid-2">
        <Field label="Name" htmlFor="auth-name" required>
          <Input id="auth-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Demo login" />
        </Field>
        <Field label="Refresh every iterations" htmlFor="auth-refresh" hint="0 means refresh once per VU.">
          <Input
            id="auth-refresh"
            type="number"
            min={0}
            value={refreshEvery}
            onChange={(event) => setRefreshEvery(Number(event.target.value))}
            className="mono"
          />
        </Field>
        <Field label="Login method" htmlFor="auth-method">
          <Select id="auth-method" value={method} onChange={(event) => setMethod(event.target.value)}>
            {METHODS.map((value) => <option key={value} value={value}>{value}</option>)}
          </Select>
        </Field>
        <Field label="Login path" htmlFor="auth-path" required>
          <Input id="auth-path" value={path} onChange={(event) => setPath(event.target.value)} className="mono" placeholder="/login" />
        </Field>
        <Field label="Body type" htmlFor="auth-body-type">
          <Select
            id="auth-body-type"
            value={bodyType}
            onChange={(event) => setBodyType(event.target.value as NonNullable<AuthProfileConfig["login"]["bodyType"]>)}
          >
            <option value="json">json</option>
            <option value="text">text</option>
            <option value="form">form</option>
            <option value="none">none</option>
          </Select>
        </Field>
        <Field label="Refresh skew seconds" htmlFor="auth-skew" hint="Refresh when the token expires within this window.">
          <Input
            id="auth-skew"
            type="number"
            min={0}
            value={refreshSkew}
            onChange={(event) => setRefreshSkew(Number(event.target.value))}
            className="mono"
          />
        </Field>
      </div>

      {isEnvironmentOwned && (
        <Checkbox
          label="Share globally across environments"
          hint="Off by default. Shared profiles can be selected by plans running against any environment in this project."
          checked={shareGlobally}
          onChange={setShareGlobally}
        />
      )}

      <Field label="Login headers">
        <KeyValueEditor
          value={headers}
          onChange={setHeaders}
          keyPlaceholder="Header"
          valuePlaceholder="value"
          addLabel="Add header"
          ariaLabel="Login request headers"
        />
      </Field>

      <Field
        label="Login request body"
        htmlFor="auth-body"
        hint={
          redacted
            ? "Redacted by the API. Enter the exact body to preserve or change it."
            : "JSON object for JSON bodies; raw text otherwise."
        }
      >
        <Textarea
          id="auth-body"
          value={bodyText}
          onChange={(event) => setBodyText(event.target.value)}
          rows={4}
          className="mono"
          placeholder={bodyType === "json" ? '{ "username": "{{username}}", "password": "{{password}}" }' : "request body"}
          spellCheck={false}
        />
      </Field>

      <div className="subsection">
        <div className="subsection-head">
          <div>
            <h4>Extract</h4>
            <p className="field-hint">At least one rule. Values become variables for later steps.</p>
          </div>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} onClick={() => setRules((current) => [...current, defaultRule()])}>
            Add extract rule
          </Button>
        </div>
        {rules.map((rule, index) => (
          <div className="extract-row" key={index}>
            <Input
              aria-label={`Extract rule ${index + 1} variable`}
              value={rule.var}
              onChange={(event) => updateRule(index, { var: event.target.value })}
              placeholder="variable"
              className="mono"
            />
            <Select
              aria-label={`Extract rule ${index + 1} source`}
              value={rule.from}
              onChange={(event) => updateRule(index, { from: event.target.value as ExtractRule["from"] })}
            >
              {FROM_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}
            </Select>
            {rule.from === "body" && (
              <>
                <Input
                  aria-label={`Extract rule ${index + 1} JSON path`}
                  value={rule.jsonPath ?? ""}
                  onChange={(event) => updateRule(index, { jsonPath: event.target.value })}
                  placeholder="$.token"
                  className="mono"
                />
                <Input
                  aria-label={`Extract rule ${index + 1} regex`}
                  value={rule.regex ?? ""}
                  onChange={(event) => updateRule(index, { regex: event.target.value })}
                  placeholder="regex (alternative)"
                  className="mono"
                />
              </>
            )}
            {rule.from === "header" && (
              <Input
                aria-label={`Extract rule ${index + 1} header`}
                value={rule.header ?? ""}
                onChange={(event) => updateRule(index, { header: event.target.value })}
                placeholder="X-Token"
                className="mono"
              />
            )}
            <Input
              aria-label={`Extract rule ${index + 1} default`}
              value={rule.default ?? ""}
              onChange={(event) => updateRule(index, { default: event.target.value })}
              placeholder="default (optional)"
              className="mono"
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={`Remove extract rule ${index + 1}`}
              onClick={() => setRules((current) => current.filter((_, i) => i !== index))}
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
        ))}
      </div>

      <div className="subsection">
        <h4>Apply</h4>
        <div className="form-grid form-grid-3">
          <Field label="Apply as" htmlFor="apply-type">
            <Select id="apply-type" value={applyType} onChange={(event) => setApplyType(event.target.value as AuthProfileConfig["apply"]["type"])}>
              <option value="bearer">bearer</option>
              <option value="header">header</option>
              <option value="query">query</option>
            </Select>
          </Field>
          <Field label="Header" htmlFor="apply-header">
            <Input id="apply-header" value={applyHeader} onChange={(event) => setApplyHeader(event.target.value)} className="mono" />
          </Field>
          <Field label="Prefix" htmlFor="apply-prefix">
            <Input id="apply-prefix" value={applyPrefix} onChange={(event) => setApplyPrefix(event.target.value)} className="mono" />
          </Field>
          <Field label="Query parameter" htmlFor="apply-query">
            <Input id="apply-query" value={applyQuery} onChange={(event) => setApplyQuery(event.target.value)} className="mono" />
          </Field>
        </div>
      </div>

      <Field label="Login variables" hint="Injected into the login request, e.g. username and password from environment secrets.">
        <KeyValueEditor
          value={variables}
          onChange={setVariables}
          keyPlaceholder="VARIABLE"
          valuePlaceholder="value"
          addLabel="Add login variable"
          ariaLabel="Auth profile variables"
        />
      </Field>

      <div className="form-actions">
        <Button
          variant="primary"
          onClick={save}
          loading={saving}
          disabled={!name.trim() || rules.filter((rule) => rule.var.trim()).length === 0}
          icon={<Icon name="check" size={14} />}
        >
          {isNew
            ? isPlanLocal
              ? "Create plan-local profile"
              : isEnvironmentOwned
                ? "Create environment profile"
                : "Create auth profile"
            : nameOnlyMode
              ? "Update name only"
              : "Save auth profile"}
        </Button>
        {profile && (
          <Button variant="danger" onClick={() => setDeleteOpen(true)} icon={<Icon name="trash" size={14} />}>
            Delete
          </Button>
        )}
      </div>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`Delete ${profile?.name ?? "auth profile"}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={deleting} onClick={remove} icon={<Icon name="trash" size={14} />}>
              Delete profile
            </Button>
          </>
        }
      >
        <p>
          {isPlanLocal
            ? "This removes the encrypted profile from this plan. Future runs that reference it will be rejected."
            : isEnvironmentOwned
              ? "This removes the profile from this environment. Environments or plans that still reference it will fail until another profile is selected."
              : "Environments referencing this profile will lose their auth configuration after this deletion."}
        </p>
        {error !== null && <FormError>{errorMessage(error)}</FormError>}
      </Modal>
    </div>
  );
}
