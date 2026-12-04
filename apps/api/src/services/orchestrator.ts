import { advanceCampaignForRun } from "./campaigns.js";
import { advanceSuiteForRun } from "./suites.js";
import { setRunFinishedHandler } from "./runs.js";

/** Wire post-run orchestration exactly once at app startup. */
export function registerOrchestration(): void {
  setRunFinishedHandler(async (runId) => {
    await advanceCampaignForRun(runId);
    await advanceSuiteForRun(runId);
  });
}
