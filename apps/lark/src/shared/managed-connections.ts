export const LOCAL_CONNECTION_ID = "local-cli";

export interface ManagedConnection {
  id: string;
  label: string;
  appId: string | null;
  grant: "authorized" | "unauthorized" | "degraded" | "unknown";
  talk: string;
  act: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function shouldLoadMoreConnections(state: {
  connectionCount: number | undefined;
  pageCount: number;
  hasNextPage: boolean;
  isFetching: boolean;
  isError: boolean;
}): boolean {
  return state.connectionCount === 0 &&
    state.pageCount < 5 &&
    state.hasNextPage &&
    !state.isFetching &&
    !state.isError;
}

export function projectGrantedConnections(value: unknown): ManagedConnection[] {
  const rows = record(value)?.connections;
  if (!Array.isArray(rows) || rows.length > 50)
    throw new Error("invalid_connections_response");
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const row = record(raw);
    if (!row || row.connectionKind !== "feishu" || row.identity !== "app")
      return [];
    if (
      typeof row.connectionId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(row.connectionId) ||
      row.connectionId === LOCAL_CONNECTION_ID ||
      seen.has(row.connectionId)
    )
      throw new Error("invalid_connections_response");
    seen.add(row.connectionId);
    return [
      {
        id: row.connectionId,
        label:
          typeof row.label === "string"
            ? row.label.slice(0, 200)
            : row.connectionId,
        appId: null,
        grant:
          row.health === "working"
            ? ("authorized" as const)
            : ("unknown" as const),
        talk: "unknown",
        act: "unknown",
      },
    ];
  });
}
