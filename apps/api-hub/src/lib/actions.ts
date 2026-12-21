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

const maxResultBytes = 60000;

function limitResult(data: unknown) {
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) <= maxResultBytes) return data;
  // Keep receipts machine-readable. Only the provider output may be shortened.
  const run = data && typeof data === "object" && "runId" in data && "data" in data ? data : undefined;
  const payload = run ? JSON.stringify(run.data) : json;
  let preview = payload.slice(0, 56000);
  for (;;) {
    const truncated = { truncated: true, preview };
    const result = run ? { ...run, data: truncated } : truncated;
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes <= maxResultBytes || !preview.length) return result;
    // Account for UTF-8 and JSON escaping in the final envelope.
    preview = preview.slice(0, Math.floor((preview.length * maxResultBytes) / bytes));
  }
}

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
          return { status: "ok", data: limitResult(data) };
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
