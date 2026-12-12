import { useState } from "react";
import { api } from "../../../shared/api/client";
import type { EnvironmentDto } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Button, EmptyState, Input, LoadingBlock, Panel, Tabs } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { EnvironmentEditor } from "../components/EnvironmentEditor";
import { AuthProfileEditor } from "../components/AuthProfileEditor";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";
import { classNames, shortId } from "../../../shared/lib/format";

type TabValue = "environments" | "auth";

export function EnvironmentsPage() {
  const [tab, setTab] = useState<TabValue>("environments");
  const [envQuery, setEnvQuery] = useState("");
  const debouncedEnvQuery = useDebouncedValue(envQuery);
  const envPager = usePagination(debouncedEnvQuery);
  const environments = useResource(
    (signal) =>
      api.listEnvironmentsPage(
        { q: debouncedEnvQuery.trim() || undefined, limit: envPager.limit, offset: envPager.offset },
        signal,
      ),
    [debouncedEnvQuery, envPager.limit, envPager.offset],
  );
  const profiles = useResource((signal) => api.listAuthProfiles(signal), []);

  const [selectedEnvId, setSelectedEnvId] = useState<string | null>(null);
  const [creatingEnv, setCreatingEnv] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [creatingProfile, setCreatingProfile] = useState(false);

  const envItems = environments.data?.items ?? [];
  const envTotal = environments.data?.total ?? envItems.length;
  const profileItems = (profiles.data?.items ?? []).filter((profile) => profile.ownerType === "project");
  const selectedEnv = creatingEnv
    ? null
    : envItems.find((item) => item.id === selectedEnvId) ?? envItems[0] ?? null;
  const selectedProfile = creatingProfile
    ? null
    : profileItems.find((item) => item.id === selectedProfileId) ?? profileItems[0] ?? null;

  function handleEnvSaved(environment: EnvironmentDto) {
    setCreatingEnv(false);
    setSelectedEnvId(environment.id);
    environments.reload();
  }

  function handleEnvDeleted() {
    setSelectedEnvId(null);
    setCreatingEnv(false);
    environments.reload();
    profiles.reload();
  }

  return (
    <div className="page">
      <PageHeader
        title="Environments"
        eyebrow="Targets & identity"
        description="Targets own their profile set: base URLs, variables, write-only secrets, datasets and encrypted auth that stays private unless shared. Plan-local profiles stay inside their plan."
        actions={
          tab === "environments" ? (
            <Button
              variant="primary"
              icon={<Icon name="plus" size={14} />}
              onClick={() => { setCreatingEnv(true); setSelectedEnvId(null); }}
            >
              New environment
            </Button>
          ) : (
            <Button
              variant="primary"
              icon={<Icon name="plus" size={14} />}
              onClick={() => { setCreatingProfile(true); setSelectedProfileId(null); }}
            >
              New project profile
            </Button>
          )
        }
      />

      <Tabs
        tabs={[
          { value: "environments", label: "Environments", count: envTotal },
          { value: "auth", label: "Project auth profiles", count: profileItems.length },
        ]}
        value={tab}
        onChange={setTab}
        label="Environment settings"
      />

      {tab === "environments" ? (
        <>
          {environments.error !== null && <ErrorState error={environments.error} onRetry={environments.reload} />}
          <div className="master-detail">
            <Panel title="Targets" bodyClassName="list-panel-body">
              <div className="mb-2">
                <Input
                  value={envQuery}
                  onChange={(event) => setEnvQuery(event.target.value)}
                  placeholder="Search environments…"
                  aria-label="Search environments"
                />
              </div>
              {environments.loading && envItems.length === 0 ? (
                <LoadingBlock rows={5} compact />
              ) : envItems.length === 0 ? (
                <EmptyState
                  title="No environments"
                  description="Create one to supply base URLs, secrets, datasets and auth."
                  action={<Button onClick={() => setCreatingEnv(true)} icon={<Icon name="plus" size={14} />}>New environment</Button>}
                />
              ) : (
                <ul className="entity-list">
                  {envItems.map((environment) => (
                    <li key={environment.id}>
                      <button
                        type="button"
                        className={classNames("entity-item", !creatingEnv && selectedEnv?.id === environment.id && "entity-item-active")}
                        onClick={() => { setCreatingEnv(false); setSelectedEnvId(environment.id); }}
                        aria-current={!creatingEnv && selectedEnv?.id === environment.id ? "true" : undefined}
                      >
                        <span className="entity-name">{environment.name}</span>
                        <span className="entity-url mono">{environment.baseUrl}</span>
                        <span className="entity-meta">
                          <span>{environment.secretKeys.length} secrets</span>
                          <span>{environment.datasets.length} datasets</span>
                          {environment.authProfileId && <span>auth</span>}
                        </span>
                      </button>
                    </li>
                  ))}
                  {creatingEnv && (
                    <li>
                      <div className="entity-item entity-item-new">
                        <span className="entity-name">New environment</span>
                        <span className="entity-url muted">not saved</span>
                      </div>
                    </li>
                  )}
                </ul>
              )}
              <Pagination
                total={envTotal}
                limit={envPager.limit}
                offset={envPager.offset}
                onOffsetChange={envPager.setOffset}
                onLimitChange={envPager.setLimit}
                loading={environments.loading}
                itemLabel="environments"
              />
            </Panel>

            <Panel
              title={creatingEnv ? "New environment" : selectedEnv ? `Edit ${selectedEnv.name}` : "Environment"}
              subtitle={selectedEnv ? <span className="mono">{shortId(selectedEnv.id)} · updated {new Date(selectedEnv.updatedAt).toLocaleString()}</span> : undefined}
              bodyClassName="detail-panel-body"
            >
              {creatingEnv || selectedEnv ? (
                <EnvironmentEditor
                  key={creatingEnv ? "new" : selectedEnv?.id}
                  environment={creatingEnv ? null : selectedEnv}
                  profiles={profileItems}
                  onSaved={handleEnvSaved}
                  onDeleted={handleEnvDeleted}
                  onProfilesChanged={() => {
                    environments.reload();
                    profiles.reload();
                  }}
                />
              ) : (
                <EmptyState
                  title="Select an environment"
                  description="Choose a target from the list or create a new one."
                  action={<Button onClick={() => setCreatingEnv(true)}>New environment</Button>}
                />
              )}
            </Panel>
          </div>
        </>
      ) : (
        <>
          {profiles.error !== null && <ErrorState error={profiles.error} onRetry={profiles.reload} />}
          <div className="master-detail">
            <Panel title="Project-wide profiles" bodyClassName="list-panel-body">
              {profiles.loading && profileItems.length === 0 ? (
                <LoadingBlock rows={5} compact />
              ) : profileItems.length === 0 ? (
                <EmptyState
                  title="No project-wide auth profiles"
                  description="Shared legacy profiles visible to every environment. Environment-owned profiles live inside their environment; plan-local profiles live inside their plan."
                  action={<Button onClick={() => setCreatingProfile(true)} icon={<Icon name="plus" size={14} />}>New project profile</Button>}
                />
              ) : (
                <ul className="entity-list">
                  {profileItems.map((profile) => (
                    <li key={profile.id}>
                      <button
                        type="button"
                        className={classNames("entity-item", !creatingProfile && selectedProfile?.id === profile.id && "entity-item-active")}
                        onClick={() => { setCreatingProfile(false); setSelectedProfileId(profile.id); }}
                        aria-current={!creatingProfile && selectedProfile?.id === profile.id ? "true" : undefined}
                      >
                        <span className="entity-name">{profile.name}</span>
                        <span className="entity-url mono">
                          {profile.config.login?.method ?? "?"} {profile.config.login?.path ?? "?"}
                        </span>
                        <span className="entity-meta">
                          <span className="badge badge-neutral">project-wide</span>
                          {profile.bodyRedacted && <span className="badge badge-neutral">redacted body</span>}
                          <span>{profile.config.extract?.length ?? 0} extracts</span>
                        </span>
                      </button>
                    </li>
                  ))}
                  {creatingProfile && (
                    <li>
                      <div className="entity-item entity-item-new">
                        <span className="entity-name">New project auth profile</span>
                        <span className="entity-url muted">not saved</span>
                      </div>
                    </li>
                  )}
                </ul>
              )}
            </Panel>

            <Panel
              title={creatingProfile ? "New project auth profile" : selectedProfile ? `Edit ${selectedProfile.name}` : "Project auth profile"}
              subtitle={selectedProfile ? <span className="mono">{shortId(selectedProfile.id)}</span> : undefined}
              bodyClassName="detail-panel-body"
            >
              {creatingProfile || selectedProfile ? (
                <AuthProfileEditor
                  key={creatingProfile ? "new-profile" : selectedProfile?.id}
                  profile={creatingProfile ? null : selectedProfile}
                  onSaved={(profile) => {
                    setCreatingProfile(false);
                    setSelectedProfileId(profile.id);
                    profiles.reload();
                  }}
                  onDeleted={() => {
                    setSelectedProfileId(null);
                    setCreatingProfile(false);
                    profiles.reload();
                  }}
                />
              ) : (
                <EmptyState
                  title="Select a project auth profile"
                  description="Project-wide profiles are visible to every environment. Prefer environment-owned or plan-local profiles for narrower scope."
                  action={<Button onClick={() => setCreatingProfile(true)}>New project profile</Button>}
                />
              )}
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
