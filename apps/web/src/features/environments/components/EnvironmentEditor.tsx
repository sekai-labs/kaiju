import { useState } from "react";
import { api, errorMessage } from "../../../shared/api/client";
import type { AuthProfileDto, EnvironmentDto, EnvironmentInput } from "../../../shared/api/types";
import { Button, Checkbox, Field, FormError, Input, InlineNotice, Modal, Select, Textarea } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { KeyValueEditor } from "../../../shared/components/KeyValueEditor";
import { AuthProfileEditor } from "./AuthProfileEditor";
import { useResource } from "../../../shared/hooks/useResource";
import { formatBytes } from "../../../shared/lib/format";

interface DatasetDraft {
  id: number;
  name: string;
  filename: string;
  content: string;
}

type ProfileDialog =
  | { mode: "new" }
  | { mode: "edit"; profile: AuthProfileDto }
  | null;

export function EnvironmentEditor({
  environment,
  profiles,
  onSaved,
  onDeleted,
  onProfilesChanged,
}: {
  environment: EnvironmentDto | null;
  profiles: AuthProfileDto[];
  onSaved: (environment: EnvironmentDto) => void;
  onDeleted: () => void;
  onProfilesChanged?: () => void;
}) {
  const [name, setName] = useState(environment?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(environment?.baseUrl ?? "");
  const [timeout, setTimeout] = useState(environment?.timeout ?? "");
  const [authProfileId, setAuthProfileId] = useState(environment?.authProfileId ?? "");
  const [allowedHosts, setAllowedHosts] = useState((environment?.allowedHosts ?? []).join(", "));
  const [variables, setVariables] = useState<Record<string, string>>(environment?.variables ?? {});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [datasets, setDatasets] = useState<DatasetDraft[]>([]);
  const [nextDatasetId, setNextDatasetId] = useState(1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [profileDialog, setProfileDialog] = useState<ProfileDialog>(null);
  const [profileError, setProfileError] = useState<unknown>(null);
  const [profileBusyId, setProfileBusyId] = useState<string | null>(null);

  const environmentId = environment?.id ?? null;
  const profileResource = useResource(
    (signal) =>
      environmentId
        ? api.listAuthProfiles(signal, { environmentId })
        : Promise.resolve({ items: [] as AuthProfileDto[] }),
    [environmentId],
  );
  const visibleProfiles = profileResource.data?.items ?? profiles;
  const ownedProfiles = visibleProfiles.filter(
    (profile) => profile.ownerType === "environment" && profile.ownerId === environmentId,
  );

  const isNew = !environment;
  const secretEntries = Object.entries(secrets).filter(([key]) => key.trim());
  const datasetEntries = datasets.filter((dataset) => dataset.name.trim() && dataset.filename.trim() && dataset.content);

  async function toggleShare(profile: AuthProfileDto, shareGlobally: boolean) {
    if (!environmentId) return;
    setProfileBusyId(profile.id);
    setProfileError(null);
    try {
      await api.updateAuthProfile(profile.id, { shareGlobally }, { environmentId });
      profileResource.reload();
      onProfilesChanged?.();
    } catch (cause) {
      setProfileError(cause);
    } finally {
      setProfileBusyId(null);
    }
  }

  function handleProfileSaved() {
    setProfileDialog(null);
    profileResource.reload();
    onProfilesChanged?.();
  }


  async function save() {
    setSaving(true);
    setError(null);
    setSaved(null);
    const payload: EnvironmentInput = {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      variables,
      authProfileId: authProfileId || null,
      allowedHosts: allowedHosts.split(/[\s,]+/).map((host) => host.trim()).filter(Boolean),
      ...(timeout.trim() ? { timeout: timeout.trim() } : {}),
      ...(secretEntries.length > 0 ? { secrets } : {}),
      ...(datasetEntries.length > 0
        ? {
            datasets: datasetEntries.map((dataset) => ({
              name: dataset.name.trim(),
              filename: dataset.filename.trim(),
              content: dataset.content,
            })),
          }
        : {}),
    };
    try {
      const result = environment
        ? await api.updateEnvironment(environment.id, payload)
        : await api.createEnvironment(payload);
      onSaved(result);
      setSaved(environment ? "Environment updated." : "Environment created.");
      setDatasets([]);
      setSecrets({});
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!environment) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteEnvironment(environment.id);
      setDeleteOpen(false);
      onDeleted();
    } catch (cause) {
      setError(cause);
    } finally {
      setDeleting(false);
    }
  }

  function addDataset() {
    setDatasets((current) => [...current, { id: nextDatasetId, name: "", filename: "", content: "" }]);
    setNextDatasetId((value) => value + 1);
  }

  async function readFile(id: number, file: File) {
    const content = await file.text();
    setDatasets((current) =>
      current.map((dataset) =>
        dataset.id === id
          ? {
              ...dataset,
              filename: file.name,
              content,
              name: dataset.name || file.name.replace(/\.[^.]+$/, ""),
            }
          : dataset,
      ),
    );
  }

  return (
    <div className="environment-editor">
      {error !== null && (
        <FormError>
          <strong>{isNew ? "Could not create environment" : "Could not save environment"}</strong>
          <p>{errorMessage(error)}</p>
        </FormError>
      )}
      {saved && <InlineNotice tone="good">{saved}</InlineNotice>}

      <div className="form-grid form-grid-2">
        <Field label="Name" htmlFor="env-name" required>
          <Input id="env-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Staging" />
        </Field>
        <Field label="Base URL" htmlFor="env-base" required>
          <Input
            id="env-base"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://staging.example.com"
            className="mono"
            type="url"
          />
        </Field>
        <Field label="Timeout" htmlFor="env-timeout" hint="Optional run wall-clock override, e.g. 10m.">
          <Input id="env-timeout" value={timeout} onChange={(event) => setTimeout(event.target.value)} placeholder="10m" className="mono" />
        </Field>
        <Field
          label="Auth profile"
          htmlFor="env-auth"
          hint="Project profiles, profiles owned by this environment, and globally shared profiles."
        >
          <Select id="env-auth" value={authProfileId} onChange={(event) => setAuthProfileId(event.target.value)}>
            <option value="">No auth profile</option>
            {visibleProfiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.ownerType === "environment" && profile.ownerId === environmentId
                  ? `${profile.name} (this environment)`
                  : profile.ownerType === "environment" && profile.shareGlobally
                    ? `${profile.name} (shared)`
                    : profile.name}
              </option>
            ))}
            {authProfileId && !visibleProfiles.some((profile) => profile.id === authProfileId) && (
              <option value={authProfileId}>Current profile (unavailable)</option>
            )}
          </Select>
        </Field>
      </div>

      <div className="subsection">
        <div className="subsection-head">
          <div>
            <h4>Environment auth profiles</h4>
            <p className="field-hint">
              Profiles owned by this environment. They stay private unless you share them globally.
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon name="plus" size={13} />}
            disabled={!environment}
            onClick={() => setProfileDialog({ mode: "new" })}
          >
            Add profile
          </Button>
        </div>
        {profileError !== null && <FormError>{errorMessage(profileError)}</FormError>}
        {!environment ? (
          <InlineNotice tone="info">Save the environment first, then add profiles that belong to it.</InlineNotice>
        ) : ownedProfiles.length === 0 ? (
          <p className="field-hint">No environment-owned auth profiles yet.</p>
        ) : (
          <ul className="divide-y divide-white/10 rounded-lg border border-white/10">
            {ownedProfiles.map((profile) => (
              <li key={profile.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium">{profile.name}</span>
                    {profile.id === authProfileId && (
                      <span className="badge badge-neutral">default</span>
                    )}
                    {profile.shareGlobally && <span className="badge badge-neutral">shared</span>}
                  </div>
                  <p className="mono truncate text-xs text-white/50">
                    {profile.config.login?.method ?? "?"} {profile.config.login?.path ?? "?"}
                  </p>
                </div>
                <Checkbox
                  label="Share globally"
                  checked={profile.shareGlobally}
                  disabled={profileBusyId === profile.id}
                  onChange={(checked) => void toggleShare(profile, checked)}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setProfileDialog({ mode: "edit", profile })}
                >
                  Edit
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Field label="Allowed hosts" htmlFor="env-hosts" hint="Comma or newline separated. Empty means the project allowlist governs.">
        <Textarea
          id="env-hosts"
          rows={2}
          value={allowedHosts}
          onChange={(event) => setAllowedHosts(event.target.value)}
          placeholder="localhost, *.staging.example.com"
          className="mono"
        />
      </Field>

      <Field label="Variables" hint="Non-secret values exposed to plans as {{name}}.">
        <KeyValueEditor value={variables} onChange={setVariables} ariaLabel="Environment variables" />
      </Field>

      <div className="subsection">
        <div className="subsection-head">
          <div>
            <h4>Secrets</h4>
            <p className="field-hint">Write-only. The API returns key names only.</p>
          </div>
          {environment && environment.secretKeys.length > 0 && (
            <div className="chip-row">
              {environment.secretKeys.map((key) => <span key={key} className="badge badge-neutral mono">{key}</span>)}
            </div>
          )}
        </div>
        <KeyValueEditor
          value={secrets}
          onChange={setSecrets}
          keyPlaceholder="SECRET_NAME"
          valuePlaceholder="secret value"
          addLabel="Add secret"
          ariaLabel="Environment secrets"
        />
        {secretEntries.length > 0 && (
          <InlineNotice tone="warn">
            Providing secrets replaces the entire secret map. Re-enter every secret that must remain available.
          </InlineNotice>
        )}
      </div>

      <div className="subsection">
        <div className="subsection-head">
          <div>
            <h4>Datasets</h4>
            <p className="field-hint">CSV contents injected row-by-row into steps that name the dataset. Max 5 MB each.</p>
          </div>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} onClick={addDataset}>
            Add dataset
          </Button>
        </div>

        {environment && environment.datasets.length > 0 && (
          <div className="dataset-existing">
            <span className="field-label">Existing datasets</span>
            <ul className="dataset-list">
              {environment.datasets.map((dataset) => (
                <li key={dataset.name}>
                  <span className="mono">{dataset.name}</span>
                  <span className="muted">{dataset.filename}</span>
                  <span className="mono muted">{formatBytes(dataset.bytes)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {datasets.map((dataset) => (
          <div className="dataset-row" key={dataset.id}>
            <Input
              aria-label="Dataset name"
              value={dataset.name}
              onChange={(event) =>
                setDatasets((current) => current.map((item) => (item.id === dataset.id ? { ...item, name: event.target.value } : item)))
              }
              placeholder="dataset name"
              className="mono"
            />
            <Input
              aria-label="Dataset filename"
              value={dataset.filename}
              onChange={(event) =>
                setDatasets((current) => current.map((item) => (item.id === dataset.id ? { ...item, filename: event.target.value } : item)))
              }
              placeholder="file.csv"
              className="mono"
            />
            <input
              type="file"
              accept=".csv,text/csv,text/plain"
              aria-label={`Upload dataset ${dataset.name || dataset.id}`}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void readFile(dataset.id, file);
              }}
              className="file-input"
            />
            <Textarea
              aria-label={`Dataset content for ${dataset.name || dataset.id}`}
              value={dataset.content}
              onChange={(event) =>
                setDatasets((current) => current.map((item) => (item.id === dataset.id ? { ...item, content: event.target.value } : item)))
              }
              rows={2}
              placeholder="or paste CSV content"
              className="mono dataset-content"
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={`Remove dataset ${dataset.name || dataset.id}`}
              onClick={() => setDatasets((current) => current.filter((item) => item.id !== dataset.id))}
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
        ))}
        {datasets.length > 0 && (
          <InlineNotice tone="warn">
            Adding datasets replaces the environment's full dataset list; existing datasets are not preserved.
          </InlineNotice>
        )}
      </div>

      <div className="form-actions">
        <Button variant="primary" onClick={save} loading={saving} disabled={!name.trim() || !baseUrl.trim()} icon={<Icon name="check" size={14} />}>
          {isNew ? "Create environment" : "Save environment"}
        </Button>
        {environment && (
          <Button variant="danger" onClick={() => setDeleteOpen(true)} icon={<Icon name="trash" size={14} />}>
            Delete
          </Button>
        )}
      </div>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`Delete ${environment?.name ?? "environment"}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={deleting} onClick={remove} icon={<Icon name="trash" size={14} />}>
              Delete environment
            </Button>
          </>
        }
      >
        <p>
          This permanently removes the environment, its encrypted secrets, dataset contents and environment-owned
          auth profiles. Runs already executed keep their encrypted snapshot and are not affected.
        </p>
        {error !== null && <FormError>{errorMessage(error)}</FormError>}
      </Modal>

      <Modal
        open={profileDialog !== null}
        onClose={() => setProfileDialog(null)}
        title={
          profileDialog?.mode === "edit"
            ? `Edit ${profileDialog.profile.name}`
            : "New environment auth profile"
        }
        width={760}
      >
        {environment && profileDialog && (
          <AuthProfileEditor
            key={profileDialog.mode === "new" ? "new-environment-profile" : profileDialog.profile.id}
            profile={profileDialog.mode === "edit" ? profileDialog.profile : null}
            owner={{ type: "environment", id: environment.id }}
            onSaved={handleProfileSaved}
            onDeleted={handleProfileSaved}
          />
        )}
      </Modal>
    </div>
  );
}
