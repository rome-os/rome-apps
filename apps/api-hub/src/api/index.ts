import { z, type RomeAppApiHandler, type RomeAppContext } from "@rome-os/app-runtime";
import { setAccount, testKey } from "../lib/accounts.js";
import { budget, decisions, savePolicy } from "../lib/budget.js";
import { balanceView, readBalances, readBalancesSoon } from "../lib/balance.js";
import { search, searchSchema, connections, synchronize } from "../lib/catalog.js";
import { RequestError, id, message, dollars } from "../lib/common.js";
import {
  call,
  dashboardCallSchema,
  inspectForDashboard,
  routeSchema,
  getRun,
  history,
  resolveApproval,
  retire,
  settle,
  unsent,
} from "../lib/runs.js";
import { waitingForRome } from "../lib/approvals.js";
import { gateways, maxRequestBytes } from "../lib/types.js";

const gateway = z.enum(gateways);
const secret = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9:._~+\/=-]{8,2048}$/);
export function createApiHandler(ctx: RomeAppContext): RomeAppApiHandler {
  const db = ctx.db.connection;
  return {
    async handle(req) {
      if (req.caller?.kind !== "guardian" || req.caller.via !== "cookie")
        return Response.json({ error: "Sign in as guardian." }, { status: 403 });
      const route = req.path.join("/");
      try {
        if (req.method === "GET" && route === "state") {
          if (waitingForRome(db).get())
            await ctx.runAction("api-hub:sync_approvals", {}).catch(() => undefined);
          readBalancesSoon(db);
          const offset = z.coerce.number().int().min(0).max(100000);
          const recent = offset.parse(req.query.get("offset") ?? 0);
          const pending = offset.parse(req.query.get("pendingOffset") ?? 0);
          return Response.json({
            connections: connections(db),
            budget: budget(db),
            balances: balanceView(db),
            history: history(db, recent, pending),
          });
        }
        const contentType = Object.entries(req.headers).find(
          ([key]) => key.toLowerCase() === "content-type",
        )?.[1];
        if (req.method !== "POST" || contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
          throw new RequestError("Use JSON POST.", 415);
        if ((req.body?.byteLength ?? 0) > maxRequestBytes) throw new RequestError("Input too large.", 413);
        const args: unknown = JSON.parse(new TextDecoder().decode(req.body));
        switch (route) {
          case "search":
            return Response.json(await search(db, searchSchema.parse(args), decisions(db)));
          case "inspect": {
            const found = await inspectForDashboard(db, routeSchema.parse(args).routeId);
            const { availability } = decisions(db)(found.entry);
            return Response.json({ ...found, availability });
          }
          case "call": {
            const order = dashboardCallSchema.parse(args);
            try {
              return Response.json(await call(db, order, "ui"));
            } catch (e) {
              if (!order.requestId || !unsent(db, order.requestId)) throw e;
              const status = e instanceof RequestError ? e.status : 500;
              return Response.json({ error: message(e), unsent: true }, { status });
            }
          }
          case "get_run":
            return Response.json(await getRun(db, z.strictObject({ runId: id }).parse(args).runId));
          case "connection": {
            const v = z
              .strictObject({
                gateway,
                key: secret.nullable().optional(),
                enabled: z.boolean(),
                expected: z
                  .strictObject({ revision: z.string().nullable(), enabled: z.boolean() })
                  .optional(),
              })
              .parse(args);
            setAccount(db, v.gateway, v.key, v.enabled, v.expected);
            if (v.key && v.enabled)
              await ctx.runAction("api-hub:sync", {}, { detached: true }).catch(() => undefined);
            break;
          }
          case "test": {
            const v = z.strictObject({ gateway, key: secret.optional() }).parse(args);
            await testKey(db, v.gateway, v.key);
            break;
          }
          case "sync":
            return Response.json(
              await synchronize(db, z.strictObject({ gateway }).parse(args).gateway, true),
            );
          case "balances":
            await readBalances(db, true);
            break;
          case "policy":
            savePolicy(db, args);
            break;
          case "retire":
            return Response.json(retire(db, z.strictObject({ runId: id }).parse(args).runId));
          case "settle": {
            const v = z.strictObject({ runId: id, actualUsd: dollars }).parse(args);
            return Response.json(settle(db, v.runId, v.actualUsd));
          }
          case "resolve": {
            const v = z.strictObject({ runId: id, approve: z.boolean() }).parse(args);
            return Response.json(await resolveApproval(db, v.runId, v.approve));
          }
          default:
            throw new RequestError("Unknown route.", 404);
        }
        return Response.json({ ok: true });
      } catch (e) {
        if (e instanceof z.ZodError || e instanceof SyntaxError)
          return Response.json({ error: "Check the supplied values." }, { status: 400 });
        return Response.json({ error: message(e) }, { status: e instanceof RequestError ? e.status : 500 });
      }
    },
  };
}
