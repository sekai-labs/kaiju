import { useState } from "react";
import { api } from "../api/client";
import type { EnvironmentDto } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Button, EmptyState, LoadingBlock, Panel, Tabs } from "../components/ui";
import { Icon } from "../components/Icon";
import { EnvironmentEditor } from "../components/EnvironmentEditor";
import { AuthProfileEditor } from "../components/AuthProfileEditor";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";
import { classNames, shortId } from "../lib/format";

type TabValue = "environments" | "auth";

export function EnvironmentsPage() {
  const [tab, setTab] = useState<TabValue>("environments");
  const environments = useResource((signal) => api.listEnvironments(signal), []);
  const profiles = useResource((signal) => api.listAuthProfiles(signal), []);

  const [selectedEnvId, setSelectedEnvId] = useState<string | null>(null);
  const [creatingEnv, setCreatingEnv] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [creatingProfile, setCreatingProfile] = useState(false);

  const envItems = environments.data?.items ?? [];
  const profileItems = profiles.data?.items ?? [];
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
  }

  return (
    <div className="page">
      <PageHeader
        title="Environments"
        eyebrow="Targets & identity"
        description="Base URLs, variables, write-only secrets, datasets and reusable auth profiles for plans to execute against."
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
              New auth profile
            </Button>
          )
        }
      />

      <Tabs
        tabs={[
          { value: "environments", label: "Environments", count: envItems.length },
          { value: "auth", label: "Auth profiles", count: profileItems.length },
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
            <Panel title="Profiles" bodyClassName="list-panel-body">
              {profiles.loading && profileItems.length === 0 ? (
                <LoadingBlock rows={5} compact />
              ) : profileItems.length === 0 ? (
                <EmptyState
                  title="No auth profiles"
                  description="Describe a login request and how to apply the extracted token."
                  action={<Button onClick={() => setCreatingProfile(true)} icon={<Icon name="plus" size={14} />}>New profile</Button>}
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
                          {profile.bodyRedacted && <span className="badge badge-neutral">redacted body</span>}
                          <span>{profile.config.extract?.length ?? 0} extracts</span>
                        </span>
                      </button>
                    </li>
                  ))}
                  {creatingProfile && (
                    <li>
                      <div className="entity-item entity-item-new">
                        <span className="entity-name">New auth profile</span>
                        <span className="entity-url muted">not saved</span>
                      </div>
                    </li>
                  )}
                </ul>
              )}
            </Panel>

            <Panel
              title={creatingProfile ? "New auth profile" : selectedProfile ? `Edit ${selectedProfile.name}` : "Auth profile"}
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
                  title="Select an auth profile"
                  description="Profiles are attached to environments and applied to steps."
                  action={<Button onClick={() => setCreatingProfile(true)}>New profile</Button>}
                />
              )}
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
