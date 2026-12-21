import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DrizzleDb } from "@rome-os/app-runtime";
import { accounts } from "../db/schema.js";
import type { Gateway } from "./types.js";
import { masterKey, open, seal } from "./secrets.js";
import { checkMonid } from "./monid.js";
import { checkTreg } from "./treg.js";
import { checkFal } from "./fal.js";
import { RequestError } from "./common.js";

export function account(db: DrizzleDb, gateway: Gateway) {
  return db.select().from(accounts).where(eq(accounts.gateway, gateway)).get();
}
export function credential(db: DrizzleDb, gateway: Gateway, required = false, expectedRevision?: string) {
  const a = account(db, gateway);
  if (expectedRevision !== undefined && a?.revision !== expectedRevision)
    throw new RequestError("Original connection no longer available.");
  if (a?.enabled && a.encrypted) return open(masterKey(), gateway, a.encrypted);
  if (required) throw new RequestError("Connect " + gateway + " in Connections.");
}
export function setAccount(
  db: DrizzleDb,
  gateway: Gateway,
  key: string | null | undefined,
  enabled: boolean,
) {
  const values = {
    revision: randomUUID(),
    encrypted: key ? seal(masterKey(), gateway, key) : null,
    enabled,
  };
  // A toggle must never write back a credential that another connection removed or rotated.
  db.insert(accounts)
    .values({ gateway, ...values })
    .onConflictDoUpdate({ target: accounts.gateway, set: key === undefined ? { enabled } : values })
    .run();
}
export async function testKey(db: DrizzleDb, gateway: Gateway, key?: string) {
  await { monid: checkMonid, treg: checkTreg, fal: checkFal }[gateway](key || credential(db, gateway, true)!);
  return { ok: true };
}
