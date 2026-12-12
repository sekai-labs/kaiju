import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { pool, withTransaction, closePool } from "../shared/db.js";

const migrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));

export async function migrate(): Promise<string[]> {
  const lockClient = await pool.connect();
  try {
    await lockClient.query("select pg_advisory_lock(hashtext('kaiju.migrations'))");
    await lockClient.query(
      `create table if not exists schema_migrations (
         name text primary key,
         applied_at timestamptz not null default now()
       )`,
    );
    const files = (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql")).sort();
    const appliedRows = await lockClient.query<{ name: string }>("select name from schema_migrations");
    const applied = new Set(appliedRows.rows.map((row) => row.name));
    const finished: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(join(migrationsDir, file), "utf8");
      await withTransaction(async (client) => {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
      });
      finished.push(file);
      console.log(`applied ${file}`);
    }
    if (finished.length === 0) console.log("database is up to date");
    return finished;
  } finally {
    await lockClient.query("select pg_advisory_unlock(hashtext('kaiju.migrations'))").catch(() => {});
    lockClient.release();
  }
}

const isMain = process.argv[1]?.endsWith("migrate.ts") || process.argv[1]?.endsWith("migrate.js");
if (isMain) {
  migrate()
    .then(() => closePool())
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
      return closePool();
    });
}
