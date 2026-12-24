import { randomUUID } from "node:crypto";
import { z, type DrizzleDb } from "@rome-os/app-runtime";
import { and, count, desc, eq, lt, lte, isNotNull, isNull, inArray, sql } from "drizzle-orm";
import { accounts, runs, type Run, refusals } from "../db/schema.js";
import { account, credential } from "./accounts.js";
import { budget, check, countedMicro, nextPauseRevision, pauseSpending } from "./budget.js";
import { current, inspect } from "./catalog.js";
import { fingerprint, quotesBulk, dollars, id, micro, RequestError } from "./common.js";
import { validate } from "./contract.js";
import { masterKey, open, seal } from "./secrets.js";
import { runFal } from "./fal.js";
import { monidPlatformBiller, platformKey, runMonid } from "./monid.js";
import { runTreg } from "./treg.js";
import { purchaseTotal } from "./types.js";
import type { Endpoint, Outcome } from "./types.js";

export const routeSchema = z.strictObject({ routeId: z.string().min(1).max(700) });
export const callSchema = routeSchema.extend({
  input: z.record(
    z.string().regex(/^[^\s\p{Cc}]{1,120}$/u),
    z.union([
      z.string().max(60000),
      z.number(),
      z.boolean(),
      z.null(),
      z.array(z.unknown()),
      z.record(z.string(), z.unknown()),
    ]),
  ),
  requestId: id.optional(),
  dryRun: z.boolean().default(true),
  approvalOnly: z
    .boolean()
    .optional()
    .describe("Require approval even if the current price qualifies for automatic execution."),
  maxCostUsd: dollars.optional(),
});
// The dashboard sends back the quote it displayed, so nothing else can be submitted.
export const dashboardCallSchema = callSchema.extend({ quote: z.string().length(64).optional() });
type Call = z.infer<typeof dashboardCallSchema>;
export const approvalTtl = 15 * 60000;
// A lost response and an abandoned submission both leave the charge unknown.
const interruptedSubmission = {
  status: "unknown",
  monidPollState: sql`case when ${runs.gateway} = 'monid' then 'interrupted' end`,
} as const;
function clean(db: DrizzleDb, now = Date.now()) {
  db.update(runs)
    .set(interruptedSubmission)
    .where(and(eq(runs.status, "submitting"), lt(runs.submitted, now - 120000)))
    .run();
  db.update(runs)
    .set({ status: "expired", approval: null })
    .where(and(eq(runs.status, "approval"), lte(runs.created, now - approvalTtl)))
    .run();
  db.update(runs)
    .set({ output: null })
    .where(and(isNotNull(runs.output), lt(runs.completed, now - 86400000)))
    .run();
  // No request is still under way after this long.
  db.delete(refusals)
    .where(lt(refusals.created, now - 7 * 86400000))
    .run();
}
export function find(db: DrizzleDb, runId: string) {
  const row = db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!row) throw new RequestError("Unknown run.", 404);
  return row;
}
function info(r: Run) {
  return {
    runId: r.id,
    status: r.status,
    ...(r.status === "approval" ? { approvalReason: unpack(r).warning } : {}),
    operation: r.operation,
    routeId: r.routeId,
    gateway: r.gateway,
    provider: r.provider,
    biller: r.biller,
    created: r.created,
    source: r.source,
    remoteId: r.remoteId,
    ...(r.confirmedAt !== null ? { confirmedAt: r.confirmedAt } : {}),
    canSettle: r.submitted !== null && r.actual === null && ["ok", "failed", "unknown"].includes(r.status),
    // Nothing is reserved for a free call or for one without a published price.
    estimateUsd: r.reserved ? r.reserved / 1e6 : null,
    actualUsd: r.actual === null ? null : r.actual / 1e6,
    // What Budget counts or holds. Without a receipt this is not a confirmed charge.
    countedUsd: r.submitted === null ? null : countedMicro(r) / 1e6,
  };
}
// Age only enables a guardian decision. Never infer a result or release funds on a timer.
const trackingGracePeriod = 24 * 60 * 60 * 1000;
function retirementReason(r: Run, revision: string | undefined, now: number) {
  if (r.status !== "pending" || r.submitted === null || r.actual !== null || !r.remoteId) return null;
  if (r.revision !== revision) return "key_changed";
  return now - r.submitted >= trackingGracePeriod ? "stale" : null;
}
export function history(db: DrizzleDb, offset = 0, requestedPendingOffset = 0) {
  const now = Date.now();
  clean(db, now);
  const size = 30;
  const order = [desc(runs.created), desc(runs.id)];
  const recent = db
    .select()
    .from(runs)
    .orderBy(...order)
    .limit(size + 1)
    .offset(offset)
    .all();
  const waiting = eq(runs.status, "approval");
  const pendingCount = db.select({ n: count() }).from(runs).where(waiting).get()!.n;
  // Resolving the last request on a page returns the guardian to the last nonempty page.
  const last = Math.floor(Math.max(0, pendingCount - 1) / size) * size;
  const pendingOffset = requestedPendingOffset >= pendingCount ? last : requestedPendingOffset;
  const pending = db
    .select()
    .from(runs)
    .where(waiting)
    .orderBy(...order)
    .limit(size)
    .offset(pendingOffset)
    .all();
  const revisions = new Map(
    db
      .select({ gateway: accounts.gateway, revision: accounts.revision })
      .from(accounts)
      .all()
      .map((a) => [a.gateway, a.revision]),
  );
  return {
    recent: recent.slice(0, size).map((r) => {
      const retireReason = retirementReason(r, revisions.get(r.gateway), now);
      return { ...info(r), canRetire: retireReason !== null, retireReason };
    }),
    more: recent.length > size,
    pendingCount,
    pendingOffset,
    pending: pending.map((r) => approvalView(r, now)),
  };
}
export function unpack(
  r: Run,
  now = Date.now(),
): {
  rome?: { root: string; id?: string };
  call: Call;
  quote: string;
  warning: string;
  unit: string;
  limitations: string[];
  bounded: boolean;
  estimateUsd?: number | null;
  // What the requested quantity costs, if this buys one.
  totalUsd?: number;
  startingPrice?: true;
  pricing?: unknown;
} {
  if (!r.approval || r.status !== "approval" || now - r.created >= approvalTtl)
    throw new RequestError("Approval unavailable or expired.", 409);
  return JSON.parse(open(masterKey(), r.id, r.approval));
}
export function approvalView(r: Run, now = Date.now()) {
  const { rome, quote: _quote, ...details } = unpack(r, now);
  return { ...info(r), ...details, managedByRome: !!rome, romeApprovalId: rome?.id };
}

export function bindApproval(db: DrizzleDb, runId: string, root: string, id: string) {
  const r = find(db, runId);
  if (r.status !== "approval") return;
  const data = unpack(r);
  if (data.rome?.root !== root || data.rome.id) throw new RequestError("Approval already bound.", 409);
  data.rome.id = id;
  db.update(runs)
    .set({ approval: seal(masterKey(), r.id, JSON.stringify(data)) })
    .where(and(eq(runs.id, r.id), eq(runs.approval, r.approval!)))
    .run();
}

export function closeApproval(db: DrizzleDb, runId: string, status: "failed" | "rejected") {
  const result = db
    .update(runs)
    .set({ status, approval: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "approval")))
    .returning()
    .get();
  if (!result) throw new RequestError("Approval no longer available.", 409);
  return info(result);
}
export async function resolveApproval(db: DrizzleDb, runId: string, approve: boolean) {
  const r = find(db, runId);
  const pending = unpack(r);
  if (pending.rome) throw new RequestError("Resolve this request through Rome.", 409);
  if (!approve) return closeApproval(db, runId, "rejected");
  return call(db, pending.call, "ui", { approvalId: r.id });
}
// The terms a guardian sees: price, inputs, effect and who runs and bills the call.
// Stored approvals hash this list with the policy, so changing its layout voids pending ones.
function termsOf(e: Endpoint, pricing: unknown) {
  return [
    e.routeId,
    e.operation,
    e.model,
    e.version,
    e.provider,
    e.biller,
    e.method,
    e.upstreamPath,
    e.arrayEncoding,
    e.priceUsd,
    e.unit,
    ...(e.priceBasis ? [e.priceBasis] : []),
    // Property and choice order are not part of the approved contract.
    e.fields
      .map((f) => ({ ...f, enum: f.enum?.map((v) => JSON.stringify(v)).sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    e.identity?.map((entry) => JSON.stringify([entry].flat().sort())).sort(),
    e.effect,
    // The full published pricing rule, including parts the displayed price leaves out.
    pricing,
    e.fixed,
    e.platformBillingConfirmed,
    e.limitations,
  ];
}
export const quoteOf = (e: Endpoint, pricing: unknown) => fingerprint(termsOf(e, pricing));
// What the dashboard shows and sends back. Another key can mean another account, so it is included.
const displayed = (e: Endpoint, pricing: unknown, revision?: string) =>
  fingerprint([quoteOf(e, pricing), revision, e.supported]);
export async function inspectForDashboard(db: DrizzleDb, routeId: string) {
  const revision = account(db, current(db, routeId).gateway)?.revision;
  const found = await inspect(db, routeId);
  return { ...found, quote: displayed(found.entry, found.pricing, revision) };
}
function ready(db: DrizzleDb, requestId: string, digest: string) {
  const previous = db.select().from(runs).where(eq(runs.requestId, requestId)).get();
  if (previous && previous.digest !== digest)
    throw new RequestError("This request ID was already used for different parameters.", 409);
  if (!previous && db.select().from(refusals).where(eq(refusals.requestId, requestId)).get())
    throw new RequestError("This request was already refused. Run it again.", 409);
  return previous;
}
type CallOptions = { approvalId?: string; root?: string; replaying?: boolean };
// Requests that are being checked but are not stored yet, by request ID.
const checking = new Map<string, Promise<void>>();
// After a lost response, a retry can arrive while the first attempt is still reading the live
// price. It waits until that attempt is stored or refused, so a refusal means nothing was sent.
export async function call(db: DrizzleDb, args: Call, source: "ui" | "agent", options: CallOptions = {}) {
  const { requestId } = args;
  if (args.dryRun || !requestId || options.approvalId)
    return submit(db, args, source, options, () => undefined);
  while (checking.has(requestId)) await checking.get(requestId);
  let release = () => {};
  const turn = new Promise<void>((resolve) => (release = resolve));
  checking.set(requestId, turn);
  const settled = () => {
    if (checking.get(requestId) === turn) checking.delete(requestId);
    release();
  };
  try {
    return await submit(db, args, source, options, settled);
  } finally {
    settled();
  }
}
// Settles that a request was never sent, unless it was or still can be. If it is delivered late,
// it is refused then too, because the guardian may have placed the order again meanwhile.
export function refuse(db: DrizzleDb, requestId: string) {
  if (checking.has(requestId)) return false;
  return db.transaction(
    (tx) => {
      if (tx.select().from(runs).where(eq(runs.requestId, requestId)).get()) return false;
      tx.insert(refusals).values({ requestId, created: Date.now() }).onConflictDoNothing().run();
      return true;
    },
    { behavior: "immediate" },
  );
}
async function submit(
  db: DrizzleDb,
  args: Call,
  source: "ui" | "agent",
  { approvalId, root, replaying }: CallOptions,
  settled: () => void,
) {
  const { routeId, input, requestId, dryRun, maxCostUsd } = args;
  const digest = fingerprint([
    routeId,
    Object.entries(input).sort(([a], [b]) => a.localeCompare(b)),
    maxCostUsd,
    ...(args.approvalOnly ? ["approvalOnly"] : []),
  ]);
  if (!dryRun) {
    if (!requestId) throw new RequestError("A unique requestId is required to submit.");
    clean(db);
    const existing = ready(db, requestId, digest);
    if (existing && !approvalId) return info(existing);
    if (replaying && !existing) throw new RequestError("Original approval no longer available.", 409);
  }
  const route = current(db, routeId);
  const revision = account(db, route.gateway)?.revision;
  const key = credential(db, route.gateway, !dryRun, revision);
  const { entry: e, pricing } = await inspect(db, routeId);
  const terms = displayed(e, pricing, revision);
  // Compare first, so that a new required input is not reported against an outdated form.
  if (args.quote !== undefined && args.quote !== terms)
    throw new RequestError("The price or terms changed. Review them before running.", 409);
  if (!e.supported) throw new RequestError("This endpoint cannot run here.");
  if (!e.detailed) throw new RequestError("Connect " + e.gateway + " to load its inputs.");
  validate(e.fields, e.identity, input);
  // The price of thousands of characters says nothing about what one request costs.
  const total = purchaseTotal(e, input);
  const estimated =
    total !== undefined
      ? micro(total ?? 0)
      : e.priceUsd == null || quotesBulk(e.unit)
        ? 0
        : micro(e.priceUsd);
  const initial = check(e, budget(db), args.approvalOnly);
  const exceeds = maxCostUsd !== undefined && (!initial.bounded || estimated > micro(maxCostUsd));
  const reason = "Cannot guarantee the requested ceiling.";
  if (dryRun)
    return {
      status: "preview" as const,
      entry: e,
      quote: terms,
      decision: exceeds ? { ...initial, allowed: false, auto: false, reason } : initial,
      configured: !!key,
    };
  if (exceeds) throw new RequestError(reason);

  // Nothing asynchronous between the final policy check and committing the reservation.
  const { row, send, created } = db.transaction(
    (tx) => {
      const previous = ready(db, requestId!, digest);
      if (previous && !approvalId) return { row: previous, send: false, created: false };
      const a = account(db, e.gateway);
      if (!a?.enabled || !a.encrypted || a.revision !== revision)
        throw new RequestError("Connection changed. Preview again.");
      const state = budget(db);
      const decision = check(e, state, args.approvalOnly);
      const quote = fingerprint([...termsOf(e, pricing), state.policy]);
      if (!decision.allowed) throw new RequestError(decision.reason);
      const now = Date.now();
      if (approvalId) {
        if (
          !previous ||
          previous.id !== approvalId ||
          previous.revision !== revision ||
          unpack(previous).quote !== quote
        )
          throw new RequestError(
            "Connection, policy or quote changed. Reject and create a new request.",
            409,
          );
        const row = tx
          .update(runs)
          .set({ status: "submitting", approval: null, submitted: now })
          .where(and(eq(runs.id, approvalId), eq(runs.status, "approval")))
          .returning()
          .get();
        if (!row) throw new RequestError("Already processed.", 409);
        return { row, send: true, created: false };
      }
      const runId = randomUUID(),
        send = decision.auto;
      const row = tx
        .insert(runs)
        .values({
          id: runId,
          requestId: requestId!,
          digest,
          revision: a.revision,
          source,
          routeId,
          operation: e.operation,
          provider: e.provider,
          gateway: e.gateway,
          biller: e.biller,
          created: now,
          submitted: send ? now : null,
          status: send ? "submitting" : "approval",
          reserved: estimated,
          target: e.gateway === "fal" ? e.upstreamPath : null,
          metered: e.gateway === "monid" && !e.fixed,
          approval: send
            ? null
            : seal(
                masterKey(),
                runId,
                JSON.stringify({
                  rome: root ? { root } : undefined,
                  call: args,
                  quote,
                  warning: decision.reason,
                  unit: e.unit,
                  limitations: e.limitations,
                  bounded: decision.bounded,
                  estimateUsd: e.priceUsd,
                  totalUsd: total ?? undefined,
                  startingPrice: e.startingPrice,
                  // The displayed rate can leave out a flat fee, tier or minimum.
                  pricing: e.fixed ? undefined : pricing,
                }),
              ),
        })
        .returning()
        .get();
      return { row, send, created: true };
    },
    { behavior: "immediate" },
  );
  settled();
  if (!send) return created && root ? { ...info(row), newApproval: true } : info(row);
  let result: Outcome;
  try {
    result = await execute(e, key!, input, row);
  } catch {
    const uncertain = db
      .update(runs)
      .set(interruptedSubmission)
      .where(and(eq(runs.id, row.id), eq(runs.status, "submitting")))
      .returning()
      .get();
    return info(uncertain ?? find(db, row.id));
  }
  return finish(db, row, result);
}
function execute(e: Endpoint, key: string, input: Call["input"], run: Run) {
  const remote = run.remoteId ?? undefined;
  if (e.gateway === "monid") return runMonid(e, key, input, run);
  if (e.gateway === "treg") return runTreg(e, key, input, run.id, remote);
  return runFal(e, key, input, remote);
}
// Stop local tracking only after rechecking eligibility inside the transaction.
// The budget still counts the reservation until the guardian verifies the bill.
export function retire(db: DrizzleDb, runId: string) {
  return db.transaction(
    (tx) => {
      const row = find(tx, runId);
      if (!retirementReason(row, account(tx, row.gateway)?.revision, Date.now()))
        throw new RequestError(
          "A pending job can be retired after 24 hours or if its original key was replaced or removed.",
          409,
        );
      const retired = tx
        .update(runs)
        .set({ status: "unknown" })
        .where(and(eq(runs.id, runId), eq(runs.status, "pending"), isNull(runs.actual)))
        .returning()
        .get();
      if (!retired) throw new RequestError("Request already updated.", 409);
      return info(retired);
    },
    { behavior: "immediate" },
  );
}
// Only the signed-in guardian can record a verified total. Preserve the
// original outcome and estimate, and never replace a gateway receipt.
export function settle(db: DrizzleDb, runId: string, actualUsd: number) {
  return db.transaction(
    (tx) => {
      const row = tx
        .update(runs)
        .set({ actual: micro(actualUsd), confirmedAt: Date.now(), monidPollState: null })
        .where(
          and(
            eq(runs.id, runId),
            isNotNull(runs.submitted),
            isNull(runs.actual),
            inArray(runs.status, ["ok", "failed", "unknown"]),
          ),
        )
        .returning()
        .get();
      if (!row) throw new RequestError("Only unresolved charges on finished requests can be recorded.", 409);
      if (row.gateway === "monid" && !row.metered && row.actual! > row.reserved) pauseSpending(tx);
      return info(row);
    },
    { behavior: "immediate" },
  );
}
function requiresPause(current: Run, result: Run) {
  if (result.gateway !== "monid") return false;
  const changedBiller = current.metered
    ? platformKey(current.biller) && !platformKey(result.biller)
    : current.biller === monidPlatformBiller && result.biller !== monidPlatformBiller;
  // A metered call never had a ceiling to exceed.
  if (current.metered) return changedBiller;
  const lostCeiling = !current.monidCeilingLost && result.monidCeilingLost;
  const newHigh = Math.max(result.monidGatewayMax, result.monidVendorMax);
  const pendingOverage =
    newHigh > result.reserved && newHigh > Math.max(current.monidGatewayMax, current.monidVendorMax);
  const finalOverage = result.actual !== null && result.actual > result.reserved;
  return lostCeiling || changedBiller || pendingOverage || finalOverage;
}
function remainingPollState(r: Run, outcome: Outcome): Run["monidPollState"] {
  return r.monidPollState === "interrupted" && outcome.actual === null ? "interrupted" : null;
}
// What a pending job keeps on hold, and when its platform allows the next check.
const held = (outcome: Outcome) => ({
  reserved: outcome.reserved,
  pollUntil: outcome.retryAfter ? Date.now() + outcome.retryAfter * 1000 : undefined,
});
function finish(db: DrizzleDb, r: Run, outcome: Outcome) {
  let row: Run;
  try {
    row = recordReceipt(db, r, outcome);
  } catch (error) {
    if (r.gateway !== "monid" && r.status !== "submitting") throw error;
    // If storing the pause or output rolls back the receipt, retain billing
    // evidence without retrying the request or overwriting a newer poll.
    const pending = outcome.status === "pending" && !!outcome.remoteId;
    const evidence = {
      remoteId: outcome.remoteId ?? r.remoteId,
      biller: outcome.biller ?? r.biller,
      actual: pending ? null : outcome.actual,
      ...outcome.monidEvidence,
      monidCeilingLost: r.monidCeilingLost || (r.gateway === "monid" && outcome.actual === null),
      monidPollState: remainingPollState(r, outcome),
    };
    const recovered = db
      .update(runs)
      .set({
        status: pending ? "pending" : "unknown",
        ...held(outcome),
        ...evidence,
        pauseRevision: requiresPause(r, { ...r, ...evidence }) ? nextPauseRevision : undefined,
      })
      .where(and(eq(runs.id, r.id), eq(runs.status, r.status), eq(runs.pollUntil, r.pollUntil)))
      .returning()
      .get();
    return info(recovered ?? find(db, r.id));
  }
  return view(row);
}
function recordReceipt(db: DrizzleDb, r: Run, outcome: Outcome) {
  const final = outcome.status === "ok" || outcome.status === "failed";
  const raw = outcome.status === "ok" ? JSON.stringify(outcome.data ?? null) : null;
  const data = raw && raw.length > 150000 ? { truncated: true, preview: raw.slice(0, 140000) } : outcome.data;
  const output = raw ? seal(masterKey(), r.id, JSON.stringify(data ?? null)) : null;
  return db.transaction(
    (tx) => {
      const current = tx.select().from(runs).where(eq(runs.id, r.id)).get()!;
      if (!["submitting", "pending"].includes(current.status)) return current;
      // A stalled worker must not settle after a newer lookup acquired the lease.
      if (current.pollUntil !== r.pollUntil) return current;
      const pollCost = current.pollCost + (outcome.pollCost ?? 0);
      const result = tx
        .update(runs)
        .set({
          status: outcome.status,
          completed: final ? Date.now() : null,
          // A verified synchronous charge survives an unreadable provider result.
          // The charge of the job says nothing about what the checks on it cost.
          actual: outcome.status === "pending" || outcome.actual === null ? null : outcome.actual + pollCost,
          pollCost,
          provider: outcome.provider ?? current.provider,
          biller: outcome.biller ?? current.biller,
          remoteId: outcome.remoteId ?? current.remoteId,
          ...held(outcome),
          ...outcome.monidEvidence,
          monidPollState: remainingPollState(current, outcome),
          output,
        })
        .where(eq(runs.id, r.id))
        .returning()
        .get();
      if (requiresPause(current, result)) pauseSpending(tx);
      return result;
    },
    { behavior: "immediate" },
  );
}
function view(row: Run) {
  return { ...info(row), data: row.output ? JSON.parse(open(masterKey(), row.id, row.output)) : undefined };
}
export async function getRun(db: DrizzleDb, runId: string) {
  clean(db);
  const row = find(db, runId);
  if (!row.remoteId || row.status !== "pending") return view(row);
  if (row.gateway === "treg") {
    // Checks are normally free. Once one of this job was charged, more of them follow the spending rules.
    if (row.pollCost) {
      const { policy, daily, weekly } = budget(db);
      const spent = [daily, weekly].some(
        (period) => period.limitUsd !== null && period.spentUsd + period.heldUsd >= period.limitUsd,
      );
      if (policy.paused || spent) return view(row);
    }
    // Claim the check, so that readers share one. A failed check waits this long too.
    // recordReceipt then stores when the platform wants the next one.
    const now = Date.now();
    const claimed = db
      .update(runs)
      .set({ pollUntil: now + 30000 })
      .where(and(eq(runs.id, runId), eq(runs.status, "pending"), lte(runs.pollUntil, now)))
      .returning()
      .get();
    return claimed ? finish(db, claimed, await lookup(db, claimed)) : view(find(db, runId));
  }
  if (row.gateway !== "monid") return finish(db, row, await lookup(db, row));
  // Both the dashboard and actions use this database. Claim one lookup per
  // run without holding a transaction over HTTP. GET times out after 10 s.
  const now = Date.now();
  const claimed = db
    .update(runs)
    .set({
      pollUntil: now + 30000,
      // A lost receipt could have shown a successful workspace call. Carry
      // that risk into both refusal checks and settlement before retrying.
      monidDispatchPossible: sql`${runs.monidDispatchPossible} or ${runs.monidPollState} is not null`,
      monidWorkspaceMayCharge: sql`${runs.monidWorkspaceMayCharge} or ${runs.monidPollState} is not null`,
      monidPollState: sql`case when ${runs.monidPollState} is null then 'checking' else 'interrupted' end`,
    })
    .where(and(eq(runs.id, runId), eq(runs.status, "pending"), lte(runs.pollUntil, now)))
    .returning()
    .get();
  if (!claimed) return view(find(db, runId));
  let receipt: Outcome | undefined;
  try {
    receipt = await lookup(db, claimed);
    return finish(db, claimed, receipt);
  } finally {
    // Release the lease independently. Once a receipt arrived only its
    // successful persistence can clear the marker set by this lookup.
    db.update(runs)
      .set({
        pollUntil: 0,
        monidPollState: !receipt && claimed.monidPollState === "checking" ? null : undefined,
      })
      .where(and(eq(runs.id, runId), eq(runs.pollUntil, claimed.pollUntil)))
      .run();
  }
}
async function lookup(db: DrizzleDb, row: Run) {
  if (!row.remoteId) throw new RequestError("Missing remote run ID.");
  const key = credential(db, row.gateway, true, row.revision)!;
  // Check settlement against the original billing route, independent of later catalog refreshes.
  const route = current(db, row.routeId);
  const entry = { ...route, biller: row.biller, upstreamPath: row.target ?? route.upstreamPath };
  return execute(entry, key, {}, row);
}
