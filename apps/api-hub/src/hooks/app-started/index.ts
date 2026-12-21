import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { synchronize } from "../../lib/catalog.js";
export function createHook({ appContext: ctx, logger }: AppStartedHookDeps): AppStartedHook {
  return {
    async onAppStarted() {
      try {
        const actionName = "api-hub:sync";
        if (!(await ctx.listRoutines()).some((r) => r.actionName === actionName)) {
          const result = await ctx.runAction("system:create_routine", {
            name: "API Hub catalog refresh",
            key: "api-hub.daily",
            actionName,
            args: {},
            trigger: {
              type: "schedule",
              tzid: "UTC",
              tzMode: "floating",
              localTime: "03:20",
              rrule: "FREQ=DAILY",
            },
          });
          if (result.status === "error") logger.warn("API Hub daily refresh registration failed");
        }
      } finally {
        await synchronize(ctx.db.connection);
      }
    },
  };
}
