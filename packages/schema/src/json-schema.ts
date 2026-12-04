import { zodToJsonSchema } from "zod-to-json-schema";
import { PlanSchema } from "./plan.js";
import { AuthProfileConfigSchema, CampaignSchema, EnvironmentSchema, SuiteSchema } from "./env.js";

const options = { target: "jsonSchema7" as const, $refStrategy: "none" as const };

export const PLAN_JSON_SCHEMA = {
  $id: "https://kaiju.dev/schemas/plan.schema.json",
  ...zodToJsonSchema(PlanSchema, { ...options }),
};

export const ENVIRONMENT_JSON_SCHEMA = {
  $id: "https://kaiju.dev/schemas/environment.schema.json",
  ...zodToJsonSchema(EnvironmentSchema, { ...options }),
};

export const AUTH_PROFILE_JSON_SCHEMA = {
  $id: "https://kaiju.dev/schemas/auth-profile.schema.json",
  ...zodToJsonSchema(AuthProfileConfigSchema, { ...options }),
};

export const SUITE_JSON_SCHEMA = {
  $id: "https://kaiju.dev/schemas/suite.schema.json",
  ...zodToJsonSchema(SuiteSchema, { ...options }),
};

export const CAMPAIGN_JSON_SCHEMA = {
  $id: "https://kaiju.dev/schemas/campaign.schema.json",
  ...zodToJsonSchema(CampaignSchema, { ...options }),
};

export const JSON_SCHEMAS = {
  plan: PLAN_JSON_SCHEMA,
  environment: ENVIRONMENT_JSON_SCHEMA,
  authProfile: AUTH_PROFILE_JSON_SCHEMA,
  suite: SUITE_JSON_SCHEMA,
  campaign: CAMPAIGN_JSON_SCHEMA,
} as const;
