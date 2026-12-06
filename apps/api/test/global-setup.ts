import { closePool } from "../src/db.js";
import { migrate } from "../src/migrate.js";

export default async function setup(): Promise<void> {
  await migrate();
  await closePool();
}
