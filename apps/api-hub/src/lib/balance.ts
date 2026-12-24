import type { DrizzleDb } from "@rome-os/app-runtime";
import { and, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { adjustments, balances, runs } from "../db/schema.js";
import { account, credential } from "./accounts.js";
import { UpstreamError } from "./http.js";
import { falBalance } from "./fal.js";
import { monidBalance } from "./monid.js";
import { tregBalance } from "./treg.js";
import { gateways, type Gateway } from "./types.js";

const readers = { fal: falBalance, monid: monidBalance, treg: tregBalance };
const minute = 60000;
const pause = 5 * minute;
const patience = 60 * minute;
const finished = ["ok", "failed", "unknown"] as const;

function ledger(db: DrizzleDb, gateway: Gateway, revision: string) {
  return db.get<{ total: number; open: number; estimated: number }>(sql`select
 coalesce(sum(case when status in ('ok','failed','unknown') then coalesce(actual,reserved) end),0) as total,
 count(*) filter(where status in ('submitting','pending')) as open,
 coalesce(sum(case when status in ('ok','failed','unknown') and actual is null and reconciled is null
   then reserved end),0) as estimated
 from api_hub__runs where gateway=${gateway} and revision=${revision} and submitted is not null`)!;
}
function acceptEstimates(db: DrizzleDb, gateway: Gateway, revision: string, before: number) {
  db.update(runs)
    .set({ reconciled: Date.now(), monidPollState: null })
    .where(
      and(
        eq(runs.gateway, gateway),
        eq(runs.revision, revision),
        inArray(runs.status, [...finished]),
        isNull(runs.actual),
        isNull(runs.reconciled),
        lte(runs.submitted, before),
      ),
    )
    .run();
}
const stored = (db: DrizzleDb, gateway: Gateway) =>
  db.select().from(balances).where(eq(balances.gateway, gateway)).get();

// Compares the platform's balance with the ledger and records the difference as it is. It can be
// an estimate that was off, late billing, a top-up or the same key used elsewhere.
export async function reconcile(db: DrizzleDb, gateway: Gateway, force = false) {
  const a = account(db, gateway);
  if (!a?.enabled || !a.encrypted) return;
  const { revision } = a,
    start = Date.now(),
    last = stored(db, gateway),
    known = last?.revision === revision ? last : undefined;
  if (known && !force && start - known.attempted < pause) return;
  const before = ledger(db, gateway, revision);
  // A running job may or may not be charged yet. Wait for a quiet moment, but not forever.
  const recent = !force && !!known?.checked && start - known.checked < patience;
  if (recent && before.open) return;
  const attempt = { revision, attempted: start };
  db.insert(balances)
    .values({ gateway, ...attempt })
    .onConflictDoUpdate({
      target: balances.gateway,
      // Another key can belong to another account, so its first balance is a new starting point.
      set: known ? attempt : { ...attempt, balance: null, ledger: 0, checked: null, error: null },
    })
    .run();
  let balance: number;
  try {
    balance = await readers[gateway](credential(db, gateway, true, revision)!);
  } catch (error) {
    const permission = error instanceof UpstreamError && [401, 403].includes(error.upstreamStatus);
    db.update(balances)
      .set({ error: permission ? "permission" : "unavailable" })
      .where(and(eq(balances.gateway, gateway), eq(balances.revision, revision)))
      .run();
    // This key can never confirm a charge, so its estimates stand.
    if (permission) acceptEstimates(db, gateway, revision, start);
    return;
  }
  db.transaction(
    (tx) => {
      const base = stored(tx, gateway);
      if (base?.revision !== revision || (base.checked ?? 0) > start) return;
      const after = ledger(tx, gateway, revision);
      if (recent && (after.total !== before.total || after.open)) return;
      const amount = base.balance === null ? 0 : base.balance - (before.total - base.ledger) - balance;
      if (amount) {
        // A lower charge than expected can only give back estimates and earlier corrections.
        // Anything larger is money added to the account, which must not raise a spending limit.
        const { counted } = tx.get<{ counted: number }>(sql`select coalesce(sum(counted),0) as counted
 from api_hub__adjustments where gateway=${gateway} and revision=${revision}
 and created>=${start - 7 * 24 * 60 * minute}`)!;
        const reversible = before.estimated + Math.max(0, counted);
        tx.insert(adjustments)
          .values({
            gateway,
            revision,
            created: start,
            amount,
            counted: amount > 0 || -amount <= reversible ? amount : 0,
            balance,
          })
          .run();
      }
      tx.update(balances)
        .set({ balance, ledger: before.total, checked: start, error: null })
        .where(eq(balances.gateway, gateway))
        .run();
      acceptEstimates(tx, gateway, revision, start);
    },
    { behavior: "immediate" },
  );
}
export async function reconcileAll(db: DrizzleDb, force = false) {
  await Promise.all(gateways.map((gateway) => reconcile(db, gateway, force)));
}
// Runs beside a request without delaying it. Each platform is asked at most every five minutes.
export function reconcileSoon(db: DrizzleDb) {
  void reconcileAll(db).catch(() => undefined);
}
export function balanceView(db: DrizzleDb) {
  return {
    platforms: gateways.flatMap((gateway) => {
      const a = account(db, gateway);
      if (!a?.enabled || !a.encrypted) return [];
      const row = stored(db, gateway);
      const known = row?.revision === a.revision ? row : undefined;
      return [
        {
          gateway,
          balanceUsd: known?.balance == null ? null : known.balance / 1e6,
          checked: known?.checked ?? null,
          error: known?.error ?? null,
        },
      ];
    }),
    adjustments: db
      .select()
      .from(adjustments)
      .orderBy(desc(adjustments.created), desc(adjustments.id))
      .limit(20)
      .all()
      .map(({ id, gateway, created, amount, balance }) => ({
        id,
        gateway,
        created,
        amountUsd: amount / 1e6,
        balanceUsd: balance / 1e6,
      })),
  };
}
