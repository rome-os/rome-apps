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
export function credential(db: DrizzleDb, gateway: Gateway, required = false) {
  const a = account(db, gateway);
  if (a?.enabled && a.encrypted) return open(masterKey(), gateway, a.encrypted);
  if (required) throw new RequestError("Connect " + gateway + " in Connections.");
}
export function setAccount(
  db: DrizzleDb,
  gateway: Gateway,
  key: string | null | undefined,
  enabled: boolean,
) {
  const previous = account(db, gateway);
  const encrypted =
    key === undefined ? (previous?.encrypted ?? null) : key ? seal(masterKey(), gateway, key) : null;
  const row = {
    gateway,
    revision: key === undefined && previous ? previous.revision : randomUUID(),
    encrypted,
    enabled,
  };
  db.insert(accounts).values(row).onConflictDoUpdate({ target: accounts.gateway, set: row }).run();
}
export async function testKey(db: DrizzleDb, gateway: Gateway, key?: string) {
  await { monid: checkMonid, treg: checkTreg, fal: checkFal }[gateway](key || credential(db, gateway, true)!);
  return { ok: true };
}
