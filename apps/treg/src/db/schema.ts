import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export function createAppDbSchema(prefix = "treg") {
  const settings = sqliteTable(`${prefix}__settings`, {
    id: integer("id").primaryKey(),
    credential: text("credential").notNull(),
  });
  const calls = sqliteTable(
    `${prefix}__calls`,
    {
      id: text("id").primaryKey(),
      createdAt: integer("created_at").notNull(),
      source: text("source").notNull(),
      endpoint: text("endpoint").notNull(),
      status: text("status").notNull(),
      remoteId: text("remote_id"),
      maxCostUsd: real("max_cost_usd").notNull(),
      costUsd: real("cost_usd"),
      httpStatus: integer("http_status"),
      servedBy: text("served_by"),
      servedVia: text("served_via"),
    },
    (t) => [index(`${prefix}__calls_created`).on(t.createdAt), index(`${prefix}__calls_remote`).on(t.remoteId)],
  );
  return { settings, calls };
}

export const { settings, calls } = createAppDbSchema();
