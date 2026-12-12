import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_PLAN, type Plan } from "@kaiju/schema";
import { buildApp } from "../src/app/app.js";
import { hashPassword, signJwt } from "../src/shared/crypto.js";
import { closePool, one } from "../src/shared/db.js";
import { decryptJson } from "../src/shared/crypto.js";
import type { EnvSnapshot } from "../src/modules/environments/environments.service.js";

const projectId = randomUUID();
const adminId = randomUUID();
const memberId = randomUUID();
const slug = `sheets-${projectId.slice(0, 8)}`;
let adminToken = "";
let memberToken = "";
let app: FastifyInstance;

beforeAll(async () => {
  await one("insert into projects (id, name, slug) values ($1,$2,$3)", [
    projectId,
    "Data sheets project",
    slug,
  ]);
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'admin')",
    [adminId, projectId, `${slug}@kaiju.test`, hashPassword("secret123"), "Sheet Admin"],
  );
  await one(
    "insert into users (id, project_id, email, password_hash, display_name, role) values ($1,$2,$3,$4,$5,'member')",
    [memberId, projectId, `${slug}-member@kaiju.test`, hashPassword("secret123"), "Sheet Member"],
  );
  adminToken = signJwt({ sub: adminId, projectId, role: "admin", email: `${slug}@kaiju.test` });
  memberToken = signJwt({ sub: memberId, projectId, role: "member", email: `${slug}-member@kaiju.test` });
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await one("delete from projects where id = $1", [projectId]);
  await app.close();
  await closePool();
});

function auth(token = adminToken): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe("data sheets", () => {
  let sheetId = "";
  const sheetName = "customers";
  const sheetRows = [
    { email: "a,b@example.com", name: 'Doe, "Jane"' },
    { email: "b@example.com", name: "Bob" },
  ];

  it("creates, lists and reads a sheet", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(),
      payload: {
        name: sheetName,
        description: "Testcase customers",
        columns: ["email", "name"],
        rows: sheetRows,
      },
    });
    expect(created.statusCode).toBe(201);
    const sheet = created.json();
    sheetId = sheet.id;
    expect(sheet.name).toBe(sheetName);
    expect(sheet.columns).toEqual(["email", "name"]);
    expect(sheet.rowCount).toBe(2);

    const list = await app.inject({ method: "GET", url: "/api/data-sheets", headers: auth() });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().items[0].id).toBe(sheetId);
    expect(list.json().items[0].rowCount).toBe(2);

    const full = await app.inject({ method: "GET", url: `/api/data-sheets/${sheetId}`, headers: auth() });
    expect(full.statusCode).toBe(200);
    expect(full.json().rows).toEqual(sheetRows);
  });

  it("lets a member write sheets", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(memberToken),
      payload: { name: "member-sheet", columns: ["value"], rows: [{ value: "x" }] },
    });
    expect(created.statusCode).toBe(201);
  });

  it("rejects duplicate columns and unknown row columns", async () => {
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(),
      payload: { name: "duplicate", columns: ["email", "email"], rows: [] },
    });
    expect(duplicate.statusCode).toBe(400);

    const unknown = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(),
      payload: { name: "unknown", columns: ["email"], rows: [{ email: "a@example.com", extra: "nope" }] },
    });
    expect(unknown.statusCode).toBe(400);

    const badValue = await app.inject({
      method: "POST",
      url: "/api/data-sheets",
      headers: auth(),
      payload: { name: "bad-value", columns: ["email"], rows: [{ email: { nested: true } }] },
    });
    expect(badValue.statusCode).toBe(400);
  });

  it("imports RFC4180 CSV with quoted commas, quotes and newlines", async () => {
    const csv = [
      "email,name,note",
      '"a,b@example.com","Doe, Jane","line one',
      'line two"',
      '"quote""d@example.com",Simple,',
    ].join("\n");
    const imported = await app.inject({
      method: "POST",
      url: "/api/data-sheets/import",
      headers: auth(),
      payload: { csv },
    });
    expect(imported.statusCode).toBe(200);
    const parsed = imported.json();
    expect(parsed.columns).toEqual(["email", "name", "note"]);
    expect(parsed.rowCount).toBe(2);
    expect(parsed.rows[0]).toEqual({
      email: "a,b@example.com",
      name: "Doe, Jane",
      note: "line one\nline two",
    });
    expect(parsed.rows[1]).toEqual({ email: 'quote"d@example.com', name: "Simple", note: null });
  });

  it("renames a sheet with a partial patch", async () => {
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/data-sheets/${sheetId}`,
      headers: auth(),
      payload: { name: "customers-renamed" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().name).toBe("customers-renamed");
    expect(patched.json().rows).toEqual(sheetRows);

    const restored = await app.inject({
      method: "PATCH",
      url: `/api/data-sheets/${sheetId}`,
      headers: auth(),
      payload: { name: sheetName },
    });
    expect(restored.statusCode).toBe(200);
  });

  it("appends sheets to the run environment snapshot and lets environments win", async () => {
    // The bundled JSON literal narrows its steps; widen it to the validated plan shape.
    const plan = structuredClone(EXAMPLE_PLAN) as unknown as Plan;
    plan.name = "Data sheet run";
    plan.groups = [plan.groups[0]!];
    plan.groups[0]!.steps = [
      {
        id: "create-order",
        method: "POST",
        path: "/orders",
        bodyType: "json",
        dataset: sheetName,
        body: { email: "{{email}}", name: "{{name}}" },
        weight: 1,
        extract: [],
        auth: true,
      },
    ];
    plan.datasets = [{ name: sheetName, columns: ["email", "name"], delimiter: "," }];

    const createdPlan = await app.inject({
      method: "POST",
      url: "/api/plans",
      headers: auth(),
      payload: { name: plan.name, plan },
    });
    expect(createdPlan.statusCode).toBe(201);
    const versionId = createdPlan.json().currentVersionId as string;

    const run = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: versionId },
    });
    expect(run.statusCode).toBe(201);
    const runId = run.json().id as string;

    const stored = await one<{ env_snapshot_encrypted: string }>(
      "select env_snapshot_encrypted from runs where id = $1",
      [runId],
    );
    expect(stored).toBeTruthy();
    const snapshot = decryptJson<EnvSnapshot>(stored!.env_snapshot_encrypted, {
      baseUrl: "",
      variables: {},
      secrets: {},
      auth: null,
      authProfiles: {},
      defaultAuthProfile: null,
      datasets: [],
    });
    const dataset = snapshot.datasets.find((entry) => entry.name === sheetName);
    expect(dataset).toBeTruthy();
    expect(dataset!.filename).toBe(`${sheetName}.csv`);
    expect(dataset!.content).toBe(
      'email,name\n"a,b@example.com","Doe, ""Jane"""\nb@example.com,Bob',
    );

    const environment = await app.inject({
      method: "POST",
      url: "/api/environments",
      headers: auth(),
      payload: {
        name: "env-wins",
        baseUrl: "http://localhost:4100",
        datasets: [{ name: sheetName, filename: "env.csv", content: "envColumn\nenvValue" }],
      },
    });
    expect(environment.statusCode).toBe(201);

    const environmentRun = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: auth(),
      payload: { planVersionId: versionId, environmentId: environment.json().id },
    });
    expect(environmentRun.statusCode).toBe(201);
    const envStored = await one<{ env_snapshot_encrypted: string }>(
      "select env_snapshot_encrypted from runs where id = $1",
      [environmentRun.json().id],
    );
    const envSnapshot = decryptJson<EnvSnapshot>(envStored!.env_snapshot_encrypted, {
      baseUrl: "",
      variables: {},
      secrets: {},
      auth: null,
      authProfiles: {},
      defaultAuthProfile: null,
      datasets: [],
    });
    const envDataset = envSnapshot.datasets.find((entry) => entry.name === sheetName);
    expect(envDataset).toEqual({
      name: sheetName,
      filename: "env.csv",
      content: "envColumn\nenvValue",
    });
  });

  it("deletes a sheet", async () => {
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/data-sheets/${sheetId}`,
      headers: auth(),
    });
    expect(deleted.statusCode).toBe(200);
    const missing = await app.inject({
      method: "GET",
      url: `/api/data-sheets/${sheetId}`,
      headers: auth(),
    });
    expect(missing.statusCode).toBe(404);
  });
});
