import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN, PlanSchema } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { decryptJson, hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one } from "../src/shared/db.js";
import type { EnvSnapshot } from "../src/modules/environments/environments.service.js";

const projectId = randomUUID();
const userId = randomUUID();
const slug = `auth-profiles-${projectId.slice(0, 8)}`;
let token = "";
let app: FastifyInstance;

const profileConfig = {
  login: { method: "POST", path: "/login" },
  extract: [{ var: "token", from: "body", jsonPath: "$.token" }],
};

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectId,
    "Auth profile ownership project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [userId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "Auth Admin"],
  );
  token = signJwt({ sub: userId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectId]);
  await app.close();
  await closePool();
});

function auth(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function createPlan(name: string, authProfile: string): Promise<{ id: string; versionId: string }> {
  const plan = PlanSchema.parse(structuredClone(EXAMPLE_PLAN));
  plan.name = name;
  plan.authProfile = authProfile;
  const created = await app.inject({
    method: "POST",
    url: "/api/plans",
    headers: auth(),
    payload: { name, plan },
  });
  expect(created.statusCode).toBe(201);
  return { id: created.json().id, versionId: created.json().currentVersionId };
}

describe("auth profile ownership", () => {
  it("keeps plan-local profiles inside the exact plan and snapshots them per run", async () => {
    const localName = "plan-local-login";
    const planA = await createPlan("Local auth plan A", localName);
    const planB = await createPlan("Local auth plan B", localName);

    const created = await app.inject({
      method: "POST",
      url: `/api/plans/${planA.id}/auth-profiles`,
      headers: auth(),
      payload: { name: localName, config: profileConfig },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      name: localName,
      ownerType: "plan",
      ownerId: planA.id,
      shareGlobally: false,
    });

    // The profile is visible only when the exact plan is selected.
    const visible = await app.inject({
      method: "GET",
      url: `/api/auth-profiles?planId=${planA.id}`,
      headers: auth(),
    });
    expect(visible.statusCode).toBe(200);
    expect(visible.json().items.some((item: { name: string }) => item.name === localName)).toBe(true);

    const otherPlan = await app.inject({
      method: "GET",
      url: `/api/auth-profiles?planId=${planB.id}`,
      headers: auth(),
    });
    expect(otherPlan.json().items.some((item: { name: string }) => item.name === localName)).toBe(false);

    const run = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: planA.versionId },
    });
    expect(run.statusCode).toBe(201);
    const stored = await one<{ env_snapshot_encrypted: string }>(
      "select env_snapshot_encrypted from runs where id = $1",
      [run.json().id],
    );
    expect(stored).not.toBeNull();
    const snapshot = decryptJson<EnvSnapshot>(stored!.env_snapshot_encrypted, {} as EnvSnapshot);
    expect(snapshot.authProfiles[localName]).toMatchObject(profileConfig);

    // Cross-plan resolution must fail rather than falling back to another plan's profile.
    const crossPlanRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: planB.versionId },
    });
    expect(crossPlanRun.statusCode).toBe(400);
    expect(crossPlanRun.json().error.message).toContain(`Unknown auth profile "${localName}"`);

    // Plan JSON never contains profile config material.
    const summary = await app.inject({
      method: "GET",
      url: `/api/plans/${planA.id}`,
      headers: auth(),
    });
    expect(summary.statusCode).toBe(200);
    expect(JSON.stringify(summary.json())).not.toContain("config_encrypted");
    expect(JSON.stringify(summary.json())).not.toContain("plan_auth_profiles");
    expect(summary.json().plan.localAuthProfiles).toBeUndefined();
  });

  it("resolves plan-local profiles through suite and campaign run paths", async () => {
    const localName = "suite-local-login";
    const planA = await createPlan("Local auth suite plan", localName);
    const planB = await createPlan("Local auth cross-plan suite plan", localName);

    const created = await app.inject({
      method: "POST",
      url: `/api/plans/${planA.id}/auth-profiles`,
      headers: auth(),
      payload: { name: localName, config: profileConfig },
    });
    expect(created.statusCode).toBe(201);

    const suite = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: "Local auth suite",
        mode: "parallel",
        items: [{ planVersionId: planA.versionId, label: "local" }],
        continueOnFailure: true,
      },
    });
    expect(suite.statusCode).toBe(201);
    const suiteRun = await app.inject({
      method: "POST",
      url: `/api/suites/${suite.json().id}/run`,
      headers: auth(),
    });
    expect(suiteRun.statusCode).toBe(201);
    expect(suiteRun.json().items[0].runId).toBeTruthy();

    const crossPlanSuite = await app.inject({
      method: "POST",
      url: "/api/suites",
      headers: auth(),
      payload: {
        name: "Cross-plan local auth suite",
        mode: "parallel",
        items: [{ planVersionId: planB.versionId, label: "cross-plan" }],
        continueOnFailure: true,
      },
    });
    expect(crossPlanSuite.statusCode).toBe(201);
    const crossPlanRun = await app.inject({
      method: "POST",
      url: `/api/suites/${crossPlanSuite.json().id}/run`,
      headers: auth(),
    });
    expect(crossPlanRun.statusCode).toBe(400);
    expect(crossPlanRun.json().error.message).toContain(`Unknown auth profile "${localName}"`);

    const campaign = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Local auth campaign",
        planVersionId: planA.versionId,
        vuLevels: [1],
        repeats: 1,
        randomize: false,
      },
    });
    expect(campaign.statusCode).toBe(201);

    const crossPlanCampaign = await app.inject({
      method: "POST",
      url: "/api/campaigns",
      headers: auth(),
      payload: {
        name: "Cross-plan local auth campaign",
        planVersionId: planB.versionId,
        vuLevels: [1],
        repeats: 1,
        randomize: false,
      },
    });
    expect(crossPlanCampaign.statusCode).toBe(400);
    expect(crossPlanCampaign.json().error.message).toContain(`Unknown auth profile "${localName}"`);
  });

  it("hides private environment profiles from the unscoped list and exposes them in-scope", async () => {
    const environment = await app.inject({
      method: "POST",
      url: "/api/environments",
      headers: auth(),
      payload: { name: "Private auth env", baseUrl: "https://private.example.com" },
    });
    expect(environment.statusCode).toBe(201);
    const environmentId = environment.json().id as string;

    const profile = await app.inject({
      method: "POST",
      url: "/api/auth-profiles",
      headers: auth(),
      payload: {
        name: "env-private-login",
        config: profileConfig,
        ownerType: "environment",
        ownerId: environmentId,
        shareGlobally: false,
      },
    });
    expect(profile.statusCode).toBe(201);
    expect(profile.json()).toMatchObject({
      ownerType: "environment",
      ownerId: environmentId,
      shareGlobally: false,
    });

    const unscoped = await app.inject({ method: "GET", url: "/api/auth-profiles", headers: auth() });
    expect(unscoped.json().items.some((item: { name: string }) => item.name === "env-private-login")).toBe(false);

    const scoped = await app.inject({
      method: "GET",
      url: `/api/auth-profiles?environmentId=${environmentId}`,
      headers: auth(),
    });
    expect(scoped.json().items.some((item: { name: string }) => item.name === "env-private-login")).toBe(true);

    // Another environment cannot read or use the private profile.
    const otherEnvironment = await app.inject({
      method: "POST",
      url: "/api/environments",
      headers: auth(),
      payload: { name: "Other auth env", baseUrl: "https://other.example.com" },
    });
    expect(otherEnvironment.statusCode).toBe(201);
    const hidden = await app.inject({
      method: "GET",
      url: `/api/auth-profiles/${profile.json().id}?environmentId=${otherEnvironment.json().id}`,
      headers: auth(),
    });
    expect(hidden.statusCode).toBe(404);

    // Explicit sharing makes it visible to the other environment.
    const shared = await app.inject({
      method: "PATCH",
      url: `/api/auth-profiles/${profile.json().id}?environmentId=${environmentId}`,
      headers: auth(),
      payload: { shareGlobally: true },
    });
    expect(shared.statusCode).toBe(200);
    expect(shared.json().shareGlobally).toBe(true);
    const otherScoped = await app.inject({
      method: "GET",
      url: `/api/auth-profiles?environmentId=${otherEnvironment.json().id}`,
      headers: auth(),
    });
    expect(otherScoped.json().items.some((item: { name: string }) => item.name === "env-private-login")).toBe(true);
  });
});
