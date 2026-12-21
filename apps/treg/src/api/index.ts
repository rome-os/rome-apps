import { z, type RomeAppApiHandler, type RomeAppContext } from "@rome-os/app-runtime";
import { RequestError, Store, message } from "../lib/runtime.js";
import { account, call, inspect, result, search } from "../lib/service.js";

const routes = new Map<string, { execute(store: Store, args: unknown): Promise<unknown> }>(
  Object.entries({ search, inspect, call, account, result }),
);
const settings = z.strictObject({
  credential: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._~+/=-]{8,2048}$/)
    .nullable(),
});

export function createApiHandler(ctx: RomeAppContext): RomeAppApiHandler {
  return {
    async handle(req) {
      if (req.caller?.kind !== "guardian") return Response.json({ error: "Forbidden" }, { status: 403 });
      const route = req.path.join("/");
      try {
        const store = new Store(ctx.db, "ui");
        if (req.method === "GET" && route === "settings") return Response.json(store.settings());
        if (req.method === "GET" && route === "stats") return Response.json(store.weeklyStats());
        if (req.method === "GET" && route === "calls") {
          const offset = Number(req.query.get("offset"));
          if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError("Invalid offset.");
          return Response.json(store.recent(offset));
        }
        if (req.method !== "POST") throw new RequestError("Unknown route.", 404);
        if ((req.body?.byteLength ?? 0) > 65536) throw new RequestError("Request too large.", 413);
        const contentType = Object.entries(req.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1];
        if (contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          throw new RequestError("Expected JSON.", 415);
        }
        let args: unknown;
        try {
          args = JSON.parse(new TextDecoder().decode(req.body ?? undefined));
        } catch {
          throw new RequestError("Invalid JSON.");
        }
        if (route === "settings") {
          const parsed = settings.safeParse(args);
          if (!parsed.success) throw new RequestError("Invalid credential.");
          return Response.json(store.save(parsed.data.credential));
        }
        const op = routes.get(route);
        if (!op) throw new RequestError("Unknown route.", 404);
        return Response.json(await op.execute(store, args));
      } catch (error) {
        return Response.json({ error: message(error) }, { status: error instanceof RequestError ? error.status : 500 });
      }
    },
  };
}
