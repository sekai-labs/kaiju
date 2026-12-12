import { closePool } from "../src/shared/db.js";
import { migrate } from "../src/app/migrate.js";

export default async function setup(): Promise<void> {
  await migrate();
  await closePool();
}
