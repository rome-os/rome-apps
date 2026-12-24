import { isNotNull, isNull } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Endpoint, Gateway, Policy, RunStatus } from "../lib/types.js";

export const endpoints = sqliteTable(
  "api_hub__endpoints",
  {
    rowid: integer("rowid").primaryKey(),
    routeId: text("route_id").notNull().unique(),
    gateway: text("gateway").notNull().$type<Gateway>(),
    entry: text("entry", { mode: "json" }).notNull().$type<Endpoint>(),
    updated: integer("updated").notNull(),
  },
  (t) => [index("api_hub__by_gateway").on(t.gateway, t.updated)],
);
export const settings = sqliteTable("api_hub__settings", {
  id: integer("id").primaryKey(),
  policy: text("policy", { mode: "json" }).notNull().$type<Policy>(),
  revision: integer("revision").notNull().default(0),
});
export const accounts = sqliteTable("api_hub__accounts", {
  gateway: text("gateway").primaryKey().$type<Gateway>(),
  encrypted: text("encrypted"),
  revision: text("revision").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
});
export const sync = sqliteTable("api_hub__sync", {
  gateway: text("gateway").primaryKey().$type<Gateway>(),
  updated: integer("updated"),
  cursor: text("cursor"),
  checkpoint: integer("checkpoint"),
  error: text("error"),
  lease: integer("lease").notNull().default(0),
});
// The last balance each platform reported, with what the local ledger held at that moment.
export const balances = sqliteTable("api_hub__balances", {
  gateway: text("gateway").primaryKey().$type<Gateway>(),
  revision: text("revision").notNull(),
  balance: integer("balance"),
  ledger: integer("ledger").notNull().default(0),
  checked: integer("checked"),
  attempted: integer("attempted").notNull(),
  error: text("error", { enum: ["permission", "unavailable"] }),
});
// Differences between a balance and the ledger, kept as they are without a cause.
export const adjustments = sqliteTable(
  "api_hub__adjustments",
  {
    id: integer("id").primaryKey(),
    gateway: text("gateway").notNull().$type<Gateway>(),
    revision: text("revision").notNull(),
    created: integer("created").notNull(),
    // Positive when more left the balance than the ledger knew about.
    amount: integer("amount").notNull(),
    // The part that counts toward spending limits.
    counted: integer("counted").notNull(),
    balance: integer("balance").notNull(),
  },
  (t) => [index("api_hub__adjusted").on(t.created)],
);
export const runs = sqliteTable(
  "api_hub__runs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull().unique(),
    digest: text("digest").notNull(),
    routeId: text("route_id").notNull(),
    operation: text("operation").notNull(),
    gateway: text("gateway").notNull().$type<Gateway>(),
    provider: text("provider").notNull(),
    biller: text("biller").notNull(),
    revision: text("revision").notNull(),
    created: integer("created").notNull(),
    submitted: integer("submitted"),
    completed: integer("completed"),
    status: text("status").notNull().$type<RunStatus>(),
    source: text("source").notNull(),
    reserved: integer("reserved").notNull(),
    actual: integer("actual"),
    confirmedAt: integer("confirmed_at"),
    // When a balance check took over this estimate. Nobody has to look up its exact charge.
    reconciled: integer("reconciled"),
    remoteId: text("remote_id"),
    // The approved fal path this job was sent to. A model ID can later point elsewhere.
    target: text("target"),
    // The approved price had no ceiling, whoever ends up billing the call.
    metered: integer("metered", { mode: "boolean" }).notNull().default(false),
    pollUntil: integer("poll_until").notNull().default(0),
    monidPollState: text("monid_poll_state", { enum: ["checking", "interrupted"] }),
    pauseRevision: integer("pause_revision"),
    monidDispatchPossible: integer("monid_dispatch_possible", { mode: "boolean" }).notNull().default(false),
    monidCeilingLost: integer("monid_ceiling_lost", { mode: "boolean" }).notNull().default(false),
    monidGatewayMax: integer("monid_gateway_max").notNull().default(0),
    monidVendorMax: integer("monid_vendor_max").notNull().default(0),
    monidWorkspaceMayCharge: integer("monid_workspace_may_charge", { mode: "boolean" })
      .notNull()
      .default(false),
    approval: text("approval"),
    output: text("output"),
  },
  (t) => [
    index("api_hub__frequency").on(t.routeId, t.status, t.completed),
    index("api_hub__budget").on(t.submitted),
    index("api_hub__unsettled").on(t.gateway, t.status).where(isNull(t.actual)),
    index("api_hub__pause").on(t.pauseRevision).where(isNotNull(t.pauseRevision)),
    index("api_hub__recent").on(t.created),
  ],
);
export type Run = typeof runs.$inferSelect;
