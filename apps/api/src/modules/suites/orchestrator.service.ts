import { advanceCampaignForRun } from "../campaigns/campaigns.service.js";
import { advanceSuiteForRun } from "./suites.service.js";
import { setRunFinishedHandler } from "../runs/runs.service.js";

/** Wire post-run orchestration exactly once at app startup. */
export function registerOrchestration(): void {
  setRunFinishedHandler(async (runId) => {
    await advanceCampaignForRun(runId);
    await advanceSuiteForRun(runId);
  });
}
