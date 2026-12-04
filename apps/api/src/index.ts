import { buildApp } from "./app.js";
import { config } from "./config.js";
import { closePool } from "./db.js";
import { migrate } from "./migrate.js";
import { drainExportJobs } from "./services/exports.js";
import { drainSchedules } from "./routes/schedules.js";
import { reapExpiredJobs } from "./services/queue.js";

async function main(): Promise<void> {
  if (process.env.KAIJU_AUTO_MIGRATE !== "0") {
    await migrate();
  }
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  console.log(`kaiju api listening on http://localhost:${config.port}`);

  const workerId = `api-${process.pid}`;
  let workerBusy = false;
  if (!config.disableWorkers) {
    const timer = setInterval(() => {
      if (workerBusy) return;
      workerBusy = true;
      void drainExportJobs(workerId)
        .then(async () => {
          await reapExpiredJobs();
        })
        .catch((error) => {
          console.error("export worker error", error);
        })
        .finally(() => {
          workerBusy = false;
        });
    }, 2000);
    timer.unref();
    console.log("export worker started");

    const scheduleTimer = setInterval(() => {
      void drainSchedules(workerId).catch((error) => {
        console.error("schedule worker error", error);
      });
    }, 15_000);
    scheduleTimer.unref();
  }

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
