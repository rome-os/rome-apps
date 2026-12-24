import type { DrizzleDb } from "@rome-os/app-runtime";
import { and, eq, lte } from "drizzle-orm";
import { balances } from "../db/schema.js";
import { account, credential } from "./accounts.js";
import { UpstreamError } from "./http.js";
import { falBalance } from "./fal.js";
import { monidBalance } from "./monid.js";
import { tregBalance } from "./treg.js";
import { gateways, type Gateway } from "./types.js";

// What each platform says is left. It is shown as reported and never touches API Hub's own
// spending, which cannot know about top-ups, late billing or the same key used elsewhere.
const readers = { fal: falBalance, monid: monidBalance, treg: tregBalance };
const pause = 5 * 60000;

const stored = (db: DrizzleDb, gateway: Gateway) =>
  db.select().from(balances).where(eq(balances.gateway, gateway)).get();

export async function readBalance(db: DrizzleDb, gateway: Gateway, force = false) {
  const a = account(db, gateway);
  if (!a?.enabled || !a.encrypted) return;
  const { revision } = a,
    attempted = Date.now(),
    last = stored(db, gateway),
    known = last?.revision === revision;
  if (known && !force && attempted - last.attempted < pause) return;
  const attempt = { revision, attempted };
  db.insert(balances)
    .values({ gateway, ...attempt })
    .onConflictDoUpdate({
      target: balances.gateway,
      // Another key can belong to another account.
      set: known ? attempt : { ...attempt, balance: null, checked: null, error: null },
    })
    .run();
  const result = await readers[gateway](credential(db, gateway, true, revision)!).then(
    (balance) => ({ balance, checked: attempted, error: null }),
    (error: unknown) => ({
      error:
        error instanceof UpstreamError && [401, 403].includes(error.upstreamStatus)
          ? ("permission" as const)
          : ("unavailable" as const),
    }),
  );
  // A slow reply must not replace a newer one, or the balance of another key.
  db.update(balances)
    .set(result)
    .where(
      and(eq(balances.gateway, gateway), eq(balances.revision, revision), lte(balances.attempted, attempted)),
    )
    .run();
}
export async function readBalances(db: DrizzleDb, force = false) {
  await Promise.all(gateways.map((gateway) => readBalance(db, gateway, force)));
}
// Runs beside a request without delaying it. Each platform is asked at most every five minutes.
export function readBalancesSoon(db: DrizzleDb) {
  void readBalances(db).catch(() => undefined);
}
export function balanceView(db: DrizzleDb) {
  return gateways.flatMap((gateway) => {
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
  });
}
