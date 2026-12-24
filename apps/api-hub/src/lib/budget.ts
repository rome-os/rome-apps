import { z, type DrizzleDb } from "@rome-os/app-runtime";
import { sql } from "drizzle-orm";
import { settings } from "../db/schema.js";
import { dollars, micro, RequestError } from "./common.js";
import type { Endpoint, Policy } from "./types.js";
import type { Decision } from "./catalog.js";
import { account } from "./accounts.js";
import { monidPlatformBiller } from "./monid.js";
export const policySchema = z.strictObject({
  dailyUsd: dollars.nullable(),
  weeklyUsd: dollars.nullable(),
  autoBelowUsd: dollars,
  allowReads: z.boolean(),
  paused: z.boolean(),
  timeZone: z
    .string()
    .max(80)
    .refine((s) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: s });
        return !!s;
      } catch {
        return false;
      }
    }),
});
// A recovery write may be the only update that succeeds. Allocate a revision
// inside that same UPDATE so even two failures on one run invalidate stale forms.
const latestPause = sql`coalesce((
  select max(pause_revision) from api_hub__runs where pause_revision is not null
), 0)`;
export const nextPauseRevision = sql`max(${latestPause},
  coalesce((select revision from api_hub__settings where id = 1), 0)) + 1`;

function readSettings(db: DrizzleDb) {
  const pause = db.get<{ revision: number }>(sql`select ${latestPause} as revision`)!.revision;
  const current = db.select().from(settings).get() ?? {
    revision: 0,
    policy: {
      dailyUsd: null,
      weeklyUsd: null,
      autoBelowUsd: 0,
      allowReads: false,
      paused: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  };
  // Saving the current policy advances past the recovered pause. Neither
  // settlement nor the start of a new budget period acknowledges it.
  return pause > current.revision
    ? { revision: pause, policy: { ...current.policy, paused: true } }
    : current;
}
export function policy(db: DrizzleDb): Policy {
  return readSettings(db).policy;
}

// Policy writes run in an immediate transaction with the preceding read.
function writePolicy(db: DrizzleDb, policy: Policy, revision: number) {
  const next = { policy, revision: revision + 1 };
  db.insert(settings)
    .values({ id: 1, ...next })
    .onConflictDoUpdate({ target: settings.id, set: next })
    .run();
}
export function pauseSpending(db: DrizzleDb) {
  const current = readSettings(db);
  writePolicy(db, { ...current.policy, paused: true }, current.revision);
}
const policyUpdate = policySchema.extend({ revision: z.number().int().nonnegative().optional() });
export function savePolicy(db: DrizzleDb, args: unknown) {
  const { revision, ...next } = policyUpdate.parse(args);
  db.transaction(
    (tx) => {
      if (revision !== readSettings(tx).revision)
        throw new RequestError("Spending policy changed. Refresh and review it before saving.", 409);
      writePolicy(tx, next, revision);
    },
    { behavior: "immediate" },
  );
}
export function periods(now: number, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const day = 86400000;
  const date = Date.parse(fmt.format(now));
  // Locate the beginning of a local calendar day even across offset changes.
  function midnight(target: number) {
    let low = target - day,
      high = target + day;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (Date.parse(fmt.format(mid)) < target) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return { daily: midnight(date), weekly: midnight(date - ((new Date(date).getUTCDay() + 6) % 7) * day) };
}
export function budget(db: DrizzleDb, now = Date.now()) {
  const { policy: p, revision: policyRevision } = readSettings(db),
    starts = periods(now, p.timeZone);
  function usage(start: number, cap: number | null) {
    // Until the first receipt is durable, even a fixed quote can change.
    // A crash or failed recovery write must not leave spendable headroom.
    const { spent, held, unconfirmed } = db.get<{
      spent: number;
      held: number;
      unconfirmed: number;
    }>(sql`select coalesce(sum(case when reconciled is null then actual else coalesce(actual,reserved) end),0) spent,
 coalesce(sum(case when actual is null and reconciled is null then reserved else 0 end),0) held,
 count(*) filter(where actual is null and reconciled is null and (gateway!='monid' or biller!=${monidPlatformBiller}
   or status in ('submitting', 'unknown') or monid_poll_state is not null or monid_ceiling_lost
   or monid_gateway_max > reserved or monid_vendor_max > reserved)) unconfirmed
 from api_hub__runs where submitted>=${start}`)!;
    const { adjusted } = db.get<{ adjusted: number }>(
      sql`select coalesce(sum(counted),0) adjusted from api_hub__adjustments where created>=${start}`,
    )!;
    const used = Math.max(0, spent + adjusted);
    return {
      unconfirmed,
      limitUsd: cap,
      spentUsd: used / 1e6,
      adjustedUsd: adjusted / 1e6,
      heldUsd: held / 1e6,
      remainingUsd: cap === null ? null : unconfirmed ? 0 : Math.max(0, micro(cap) - used - held) / 1e6,
    };
  }
  return {
    policy: p,
    policyRevision,
    // Until a receipt is durable we cannot distinguish an in-flight write
    // from a lost one. A new budget period cannot verify an earlier charge.
    monidReceiptPending: !!db.get(sql`select 1 from api_hub__runs
      where gateway = 'monid' and actual is null and reconciled is null
      and (monid_poll_state is not null or status = 'submitting') limit 1`),
    daily: usage(starts.daily, p.dailyUsd),
    weekly: usage(starts.weekly, p.weeklyUsd),
  };
}
export function check(e: Endpoint, state: ReturnType<typeof budget>, approvalOnly = false) {
  const { policy: p, daily, weekly } = state;
  const cost = e.priceUsd == null ? null : micro(e.priceUsd);
  // Team BYOK charges and fal's unit rate cannot be capped by a gateway quote.
  const bounded = e.gateway === "monid" && e.platformBillingConfirmed === true && e.fixed && cost !== null;
  const deny = (reason: string) => ({ allowed: false, auto: false, reason, bounded });
  if (!e.supported) return deny("This endpoint cannot run here.");
  if (p.paused) return deny("Spending is paused.");
  for (const period of [daily, weekly]) {
    if (period.remainingUsd === null) continue;
    if (period.unconfirmed) return deny("An earlier uncapped charge is still unknown.");
    if (!bounded) return deny("Cannot enforce a total cost ceiling with active limits.");
    if (cost !== null && cost > micro(period.remainingUsd)) return deny("Insufficient remaining budget.");
  }
  const approval = (reason: string) => ({ allowed: true, auto: false, bounded, reason });
  // Only calls the platform itself describes as reads can skip approval.
  if (e.effect !== "read") return approval("Confirm a call that may change data");
  if (!bounded) return approval("Confirm uncertain final cost");
  if (!p.allowReads) return approval("Automatic public reads are disabled");
  if (cost >= micro(p.autoBelowUsd))
    return approval("Price meets or exceeds the automatic approval threshold");
  if (state.monidReceiptPending) return approval("An earlier Monid charge is unverified");
  if (approvalOnly) return approval("Confirmation requested");
  return { allowed: true, auto: true, bounded, reason: "Within spending policy" };
}
export function decisions(db: DrizzleDb): Decision {
  const state = budget(db);
  const accounts = new Map();
  return (e) => {
    if (!accounts.has(e.gateway)) accounts.set(e.gateway, account(db, e.gateway));
    const a = accounts.get(e.gateway),
      decision = check(e, state);
    const availability = !e.supported
      ? "catalog_only"
      : !a?.enabled || !a?.encrypted
        ? "connect"
        : decision.allowed
          ? "callable"
          : "blocked";
    return {
      availability,
      approvalReason: availability === "callable" && !decision.auto ? decision.reason : undefined,
      decisionHint:
        availability === "callable"
          ? decision.auto
            ? "auto"
            : "approval"
          : decision.allowed
            ? "unavailable"
            : decision.reason,
    };
  };
}
