import { config } from "../../shared/config.js";
import { one } from "../../shared/db.js";

const ALLOW_REGISTRATION_KEY = "allow_registration";

export async function isRegistrationAllowed(): Promise<boolean> {
  const row = await one<{ value: unknown }>(
    "select value from system_settings where key = $1",
    [ALLOW_REGISTRATION_KEY],
  );
  if (row) return Boolean(row.value);
  return config.allowRegistration;
}

export async function setRegistrationAllowed(allowed: boolean): Promise<boolean> {
  const row = await one<{ value: unknown }>(
    `insert into system_settings (key, value, updated_at)
     values ($1, $2::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()
     returning value`,
    [ALLOW_REGISTRATION_KEY, JSON.stringify(Boolean(allowed))],
  );
  return Boolean(row?.value ?? allowed);
}
