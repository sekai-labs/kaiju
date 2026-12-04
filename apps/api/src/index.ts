import { buildApp } from "./app.js";
import { config } from "./config.js";
import { closePool } from "./db.js";
import { migrate } from "./migrate.js";

async function main(): Promise<void> {
  if (process.env.KAIJU_AUTO_MIGRATE !== "0") {
    await migrate();
  }
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  console.log(`kaiju api listening on http://localhost:${config.port}`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`received ${signal}, shutting down`);
    await app.close().catch(() => {});
    await closePool().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
