import { randomUUID } from "node:crypto";
import { z, type AppDbContext } from "@rome-os/app-runtime";
import { and, desc, eq, gte, notInArray, sql } from "drizzle-orm";
import { createAppDbSchema, type calls } from "../db/schema.js";

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function message(error: unknown) {
  return error instanceof RequestError ? error.message : "Unexpected error. Check call history before retrying.";
}

export type Call = typeof calls.$inferSelect;
type Outcome = Pick<Call, "status" | "costUsd" | "remoteId" | "httpStatus" | "providerStatus">;

export class Store {
  private readonly tables;
  private readonly db;

  constructor(
    ctx: AppDbContext,
    readonly source: "agent" | "ui",
  ) {
    this.tables = createAppDbSchema(ctx.tablePrefix);
    this.db = ctx.connection;
  }

  private credential() {
    return this.db.select().from(this.tables.settings).get()?.credential;
  }

  settings() {
    return { configured: !!this.credential() };
  }

  save(credential: string | null) {
    const t = this.tables.settings;
    if (credential === null) this.db.delete(t).run();
    else
      this.db.insert(t).values({ id: 1, credential }).onConflictDoUpdate({ target: t.id, set: { credential } }).run();
    return this.settings();
  }

  key() {
    const key = this.credential();
    if (!key) throw new RequestError("Configure Monid in Settings first.");
    return key;
  }

  weeklyStats() {
    const t = this.tables.calls;
    return this.db
      .select({
        count: sql<number>`count(*)`,
        succeeded: sql<number>`count(*) filter (where ${t.status} = 'ok')`,
        unknownCosts: sql<number>`count(*) - count(${t.costUsd})`,
        costUsd: sql<number | null>`sum(${t.costUsd})`,
      })
      .from(t)
      .where(gte(t.createdAt, Date.now() - 7 * 86_400_000))
      .get()!;
  }

  recent(offset: number) {
    const t = this.tables.calls;
    const rows = this.db.select().from(t).orderBy(desc(t.createdAt), desc(t.id)).limit(51).offset(offset).all();
    return { items: rows.slice(0, 50), more: rows.length > 50 };
  }

  find(remoteId: string) {
    const t = this.tables.calls;
    const row = this.db.select().from(t).where(eq(t.remoteId, remoteId)).get();
    if (!row) throw new RequestError("Unknown run ID for this app.", 404);
    return row;
  }

  start(endpoint: string, maxCostUsd: number) {
    const id = randomUUID();
    // Until a complete reply is recorded, even a process crash leaves cost unknown.
    this.db
      .insert(this.tables.calls)
      .values({
        id,
        endpoint,
        maxCostUsd,
        source: this.source,
        createdAt: Date.now(),
        status: "unknown",
      })
      .run();
    return id;
  }

  finish(id: string, outcome: Outcome) {
    const t = this.tables.calls;
    // UI and action lookups may complete out of order. Test the stored state
    // in the UPDATE itself and retain any charge omitted by a later lookup.
    const unsettled = outcome.status === "pending" || outcome.status === "unknown";
    this.db
      .update(t)
      .set({ ...outcome, costUsd: outcome.costUsd ?? t.costUsd })
      .where(and(eq(t.id, id), unsettled ? notInArray(t.status, ["ok", "failed"]) : undefined))
      .run();
    return this.db
      .select({
        id: t.id,
        status: t.status,
        remoteId: t.remoteId,
        costUsd: t.costUsd,
        httpStatus: t.httpStatus,
        providerStatus: t.providerStatus,
      })
      .from(t)
      .where(eq(t.id, id))
      .get()!;
  }
}

export function operation<S extends z.ZodType, T>(schema: S, run: (store: Store, args: z.infer<S>) => Promise<T>) {
  return {
    schema,
    run,
    execute(store: Store, args: unknown) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new RequestError("Invalid parameters.");
      return run(store, parsed.data);
    },
  };
}

export const remoteId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const params = z.record(
  z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  z.union([z.string().trim().min(1).max(2048), z.number().finite(), z.boolean()]),
);
export const query = z.string().trim().min(1).max(256);
export const budget = z
  .number()
  .min(0)
  .refine((n) => Number.isSafeInteger(Math.round(n * 1e6)) && Number(n.toFixed(6)) === n)
  .describe("Maximum accepted fixed price in USD, up to six decimal places. Required when dryRun is false.");

export function publicInput(raw: string) {
  if (
    /bearer\s+|(?:^|[?&;\s])(?:cookie|password|authorization|(?:api[_-]?key)|(?:access[_-]?)?token|session(?:id)?|signature|secret)\s*[:=]|monid_(live|test)_|treg_[a-z0-9]{12,}/i.test(
      raw,
    )
  ) {
    throw new RequestError("Credentials are not accepted in queries or parameters.");
  }
}

export function checkUrl(raw: string, domains: string[]) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RequestError("Use a public HTTPS link.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !domains.some((d) => url.hostname === d || url.hostname.endsWith("." + d))
  ) {
    throw new RequestError("Use a public HTTPS link for this platform.");
  }
  for (const [name, value] of url.searchParams) publicInput(name + "=" + value);
}
