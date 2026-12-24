import {
  defineAction,
  getCurrentActionContext,
  z,
  type ActionConfig,
  type ActionResult,
  type PreviewPayload,
  type AppActionRuntimeDeps,
  type DrizzleDb,
} from "@rome-os/app-runtime";
import { budget, decisions } from "./budget.js";
import { readBalances, readBalancesSoon } from "./balance.js";
import { search, searchSchema, inspect, synchronize } from "./catalog.js";
import { id, message } from "./common.js";
import {
  approvalPreview,
  executeApproved,
  privateGuardian,
  reconcile,
  submit,
  waitingForRome,
} from "./approvals.js";
import { routeSchema, callSchema, find, getRun } from "./runs.js";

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
  run: (db: DrizzleDb, args: z.infer<S>, deps: AppActionRuntimeDeps) => Promise<ActionResult> | ActionResult,
  options: { maintenance?: boolean; preview?: (db: DrizzleDb, args: z.infer<S>) => PreviewPayload } = {},
) {
  return (config: ActionConfig, deps: AppActionRuntimeDeps) =>
    defineAction({
      config,
      schema,
      preview: options.preview ? (args) => options.preview!(deps.appContext.db.connection, args) : undefined,
      async execute(args) {
        if (!options.maintenance && !privateGuardian(getCurrentActionContext())) {
          return { status: "error", error: "Private guardian context required." };
        }
        try {
          if (Buffer.byteLength(JSON.stringify(args)) > 65536)
            return { status: "error", error: "Input too large." };
          const result = await run(deps.appContext.db.connection, args, deps);
          if (!options.maintenance) readBalancesSoon(deps.appContext.db.connection);
          return result.status === "ok" && result.data !== undefined
            ? { status: "ok", data: limitResult(result.data) }
            : result;
        } catch (e) {
          return { status: "error", error: message(e) };
        }
      },
    });
}

const ok = (data: unknown): ActionResult => ({ status: "ok", data });
export const searchAction = action(searchSchema, async (db, args) =>
  ok(await search(db, args, decisions(db))),
);
export const inspectAction = action(routeSchema, async (db, { routeId }) => ok(await inspect(db, routeId)));
export const callAction = action(callSchema, (_, args, deps) => submit(deps, args));
const runSchema = z.strictObject({ runId: id });
export const approveCallAction = action(
  runSchema,
  async (db, { runId }) => ok(await executeApproved(db, runId)),
  { preview: (db, { runId }) => approvalPreview(db, runId) },
);
export const getRunAction = action(runSchema, async (db, { runId }, deps) => {
  await reconcile(db, deps, find(db, runId));
  return ok(await getRun(db, runId));
});
export const syncApprovalsAction = action(z.strictObject({}), async (db, _, deps) => {
  for (const row of waitingForRome(db).all()) await reconcile(db, deps, row);
  return ok({ ok: true });
});
export const budgetAction = action(z.strictObject({}), (db) => ok(budget(db)));
export const syncAction = action(
  z.strictObject({}),
  async (db) => {
    await Promise.all([synchronize(db), readBalances(db)]);
    return ok({ ok: true });
  },
  { maintenance: true },
);
