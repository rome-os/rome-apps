import {
  defineAction,
  getCurrentActionContext,
  z,
  type ActionConfig,
  type AppActionRuntimeDeps,
  type DrizzleDb,
} from "@rome-os/app-runtime";
import { budget, decisions } from "./budget.js";
import { search, searchSchema, inspect, synchronize } from "./catalog.js";
import { id, message } from "./common.js";
import { routeSchema, callSchema, call, getRun } from "./runs.js";

function action<S extends z.ZodType>(
  schema: S,
  run: (db: DrizzleDb, args: z.infer<S>) => unknown,
  maintenance = false,
) {
  return (config: ActionConfig, deps: AppActionRuntimeDeps) =>
    defineAction({
      config,
      schema,
      async execute(args) {
        const ctx = getCurrentActionContext(),
          channel = ctx?.channelContext;
        if (
          !maintenance &&
          (ctx?.actorKind !== "guardian" ||
            (channel !== undefined &&
              (channel?.threadType !== "private" ||
                (channel.senderBondLevel !== undefined && channel.senderBondLevel !== "guardian"))))
        ) {
          return { status: "error", error: "Private guardian context required." };
        }
        try {
          if (Buffer.byteLength(JSON.stringify(args)) > 65536)
            return { status: "error", error: "Input too large." };
          const data = await run(deps.appContext.db.connection, args);
          const json = JSON.stringify(data);
          if (json.length > 60000)
            return { status: "ok", data: { truncated: true, preview: json.slice(0, 56000) } };
          return { status: "ok", data };
        } catch (e) {
          return { status: "error", error: message(e) };
        }
      },
    });
}
export const searchAction = action(searchSchema, (db, args) => search(db, args, decisions(db)));
export const inspectAction = action(routeSchema, (db, { routeId }) => inspect(db, routeId));
export const callAction = action(callSchema, (db, args) => call(db, args, "agent"));
export const getRunAction = action(z.strictObject({ runId: id }), (db, args) => getRun(db, args.runId));
export const budgetAction = action(z.strictObject({}), (db) => budget(db));
export const syncAction = action(
  z.strictObject({}),
  async (db) => {
    await synchronize(db);
    return { ok: true };
  },
  true,
);
