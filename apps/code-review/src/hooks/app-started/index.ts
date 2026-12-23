import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { createScanRepository } from "../../db/repositories/repo.js";
import { startWaitingReviews } from "../../lib/review-slots.js";

export function createHook({ appContext }: AppStartedHookDeps): AppStartedHook {
  return {
    async onAppStarted() {
      // This hook runs in Rome's main process, and no review outlives that
      // process. After an app upgrade, live reviews reported in later than this.
      const romeStartedAt = new Date(Date.now() - process.uptime() * 1000);
      await startWaitingReviews(
        createScanRepository(appContext.db),
        appContext.runAction.bind(appContext),
        romeStartedAt,
      );
    },
  };
}
