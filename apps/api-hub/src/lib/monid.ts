import { z } from "@rome-os/app-runtime";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import { id, modelInfo, money, makeRoute, micro, operation, record, RequestError, text } from "./common.js";
import { request, query } from "./http.js";

// Reviewed public read contracts from the standalone monid app. Catalog entries cannot widen them.
type Param = Omit<Field, "required">;
const reads = new Map<string, { method: string; fields: Param[] }>();
function allow(provider: string, method: string, paths: string[], params: (string | Param)[]) {
  const fields = params.map((p): Param => (typeof p === "string" ? { name: p, type: "string" } : p));
  for (const path of paths) reads.set(provider + ":/" + path, { method, fields });
}
const choice = (name: string, ...values: string[]): Param => ({ name, type: "string", enum: values });
const integer = (name: string, minimum: number, maximum: number): Param => ({
  name,
  type: "integer",
  minimum,
  maximum,
});
const trim: Param = { name: "trim", type: "boolean" };
allow(
  "everyinfra",
  "POST",
  [
    "bilibili/video",
    "douyin/video",
    "douyin/transcript",
    "kuaishou/video",
    "tiktok/video",
    "xiaohongshu/note",
    "xiaohongshu/video",
    "xiaohongshu/transcript",
    "youtube/video",
  ],
  ["url"],
);
allow("everyinfra", "POST", ["bilibili/profile", "douyin/profile", "xiaohongshu/profile"], ["user_id"]);
allow("everyinfra", "POST", ["bilibili/general_search"], ["keyword", "page_token"]);
allow(
  "everyinfra",
  "POST",
  ["xiaohongshu/search"],
  [
    "keyword",
    choice("content_type", "all", "image", "video"),
    choice("sort", "most_collected", "most_commented", "most_liked", "newest", "relevance"),
    choice(
      "date_range",
      "any_time",
      "last_1_year",
      "last_24_hours",
      "last_30_days",
      "last_6_months",
      "last_7_days",
    ),
    "page_token",
  ],
);
allow(
  "sft",
  "POST",
  ["free/reddit/search"],
  [
    { name: "query", type: "string", maxLength: 300 },
    integer("limit", 1, 25),
    choice("sort", "relevance", "new", "top", "comments"),
    choice("postedWithin", "yesterday", "this-week", "this-month", "this-year", "all-time"),
  ],
);
allow(
  "sft",
  "POST",
  ["free/x/search"],
  [{ name: "query", type: "string", maxLength: 300 }, integer("limit", 1, 10)],
);
allow(
  "sft",
  "POST",
  ["free/youtube/video"],
  [{ name: "video", type: "string", minLength: 11, maxLength: 500 }],
);
allow(
  "sft",
  "POST",
  ["free/tiktok/video"],
  [{ name: "video", type: "string", minLength: 15, maxLength: 500 }],
);
allow(
  "litescrape",
  "GET",
  ["google/search"],
  ["q", "gl", "hl", integer("start", 0, Number.MAX_SAFE_INTEGER), integer("num", 1, 10)],
);
allow("litescrape", "GET", ["instagram/post"], ["url", trim]);
allow(
  "litescrape",
  "GET",
  ["reddit/search"],
  [
    { name: "q", type: "string", maxLength: 500 },
    choice("sort", "comments", "hot", "new", "relevance", "top"),
    integer("limit", 1, 100),
    "after",
    choice("time", "all", "day", "hour", "month", "week", "year"),
  ],
);
allow(
  "scrapecreators",
  "GET",
  ["reddit/search"],
  [
    "query",
    choice("sort", "relevance", "new", "top", "comment_count"),
    choice("timeframe", "all", "day", "week", "month", "year"),
    "after",
  ],
);
allow("scrapecreators", "GET", ["threads/search"], ["query", trim]);
allow("scrapecreators", "GET", ["twitter/search-posts"], ["query", "cursor"]);
allow("scrapecreators", "GET", ["youtube/video"], ["url", "language"]);
allow(
  "tikhub",
  "GET",
  ["api/v1/reddit/app/fetch_dynamic_search"],
  [
    { name: "query", type: "string", maxLength: 512 },
    "after",
    choice("search_type", "post", "community", "comment", "media", "people"),
  ],
);
allow("tikhub", "GET", ["api/v1/douyin/app/v3/fetch_one_video"], ["aweme_id"]);
allow("tikhub", "GET", ["api/v1/douyin/app/v3/fetch_one_video_by_share_url"], ["share_url"]);
allow("tikhub", "GET", ["api/v1/twitter/web/fetch_search_timeline"], ["keyword", "search_type"]);
allow(
  "tikhub",
  "GET",
  ["api/v1/twitter/web_v2/fetch_search_timeline"],
  [
    { name: "keyword", type: "string", maxLength: 1024 },
    choice("search_type", "Top", "Latest", "Media", "People", "Lists"),
  ],
);

function usd(val: unknown) {
  const a = record(val);
  if (a.currency !== "USD" || typeof a.value !== "number") return null;
  return money(
    a.unit === "MICRO_DOLLAR" ? a.value / 1e6 : a.unit == null || a.unit === "DOLLAR" ? a.value : null,
  );
}
const param = z.object({
  type: z.enum(["integer", "number", "string", "boolean"]),
  description: z.string().max(10000).optional(),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
});
export function monid(value: unknown, live = false): Endpoint {
  const r = record(value),
    provider = text(r.provider),
    path = text(r.endpoint);
  if (!/^[\w.-]+$/.test(provider) || !/^\/[^\s?#]+$/.test(path))
    throw new RequestError("Invalid Monid endpoint.");
  const nativeId = provider + ":" + path,
    p = record(r.price),
    policy = reads.get(nativeId);
  const priceUsd = typeof p.amount === "number" && p.currency === "USD" ? money(p.amount) : usd(p.amount);
  const fixed =
    p.type === "PER_CALL" &&
    priceUsd !== null &&
    p.flatFee == null &&
    p.tiers == null &&
    p.variants == null &&
    (p.currency == null || p.currency === "USD");
  const method = text(r.method) || policy?.method;
  const input = record(r.input),
    slot = method === "GET" ? "queryParams" : "body",
    schema = record(input[slot]);
  const props = record(schema.properties),
    required = z.array(z.string()).safeParse(schema.required ?? []).data;
  const fields: Field[] = live
    ? Object.entries(props).flatMap(([name, obj]) => {
        const f = param.safeParse(obj);
        if (!f.success || (policy && !policy.fields.some((v) => v.name === name && v.type === f.data.type)))
          return [];
        return [
          {
            ...f.data,
            name,
            description: text(f.data.description),
            required: !!required?.includes(name) || name === policy?.fields[0]?.name,
          },
        ];
      })
    : (policy?.fields.map((v, i) => ({ ...v, required: i === 0 })) ?? []);
  const supported =
    !!policy &&
    fixed &&
    (!r.status || r.status === "active") &&
    (!live ||
      (r.method === policy.method &&
        schema.type === "object" &&
        !!required &&
        fields.some((f) => f.name === policy.fields[0]?.name) &&
        required.every((k) => fields.some((f) => f.name === k)) &&
        Object.keys(input).every((k) => k === slot || (k === "bodyType" && input.bodyType === "json"))));
  const limitations: string[] = [];
  if (nativeId === "everyinfra:/douyin/video_stats")
    limitations.push("The completion rate is a fraction between 0 and 1. Media links are not included.");
  if (nativeId === "everyinfra:/douyin/video")
    limitations.push("view_count does not report real plays. Use video stats for playback metrics.");
  if (nativeId === "anyapi:/douyin.video")
    limitations.push("views may be empty and cannot establish play count.");
  return {
    ...modelInfo(text(r.displayName), path),
    upstreamPath: path,
    routeId: makeRoute("monid", nativeId),
    gateway: "monid",
    nativeId,
    operation: operation(path),
    name: text(r.displayName) || path,
    description:
      text(r.displayDescription) ||
      text(r.description) ||
      text(r.summary) ||
      (policy
        ? "Read " + operation(path).replaceAll(".", " ") + " using " + policy.fields[0]!.name + "."
        : "No summary supplied by Monid."),
    provider,
    biller: "Monid",
    method,
    priceUsd: fixed ? priceUsd : null,
    unit: fixed ? "call" : text(p.type) || "unknown",
    fixed,
    fields,
    supported,
    limitations,
    outputSummary: text(r.summary) || undefined,
  };
}
export async function monidPage(q: string, cursor?: string) {
  const { row } = await request(
    "monid",
    "/public/v1/endpoints" +
      query({ limit: q ? "20" : "50", ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) }),
  );
  return { rows: z.array(z.unknown()).parse(row.items), cursor: text(row.cursor) || null };
}
export async function inspectMonid(e: Endpoint, key: string) {
  const { row } = await request("monid", "/v1/inspect", key, {
    provider: e.provider,
    endpoint: e.nativeId.slice(e.provider.length + 1),
  });
  const entry = monid(row, true);
  if (entry.routeId !== e.routeId) throw new RequestError("Monid contract changed.");
  return { entry, schema: row.input, pricing: row.price };
}
export async function runMonid(
  e: Endpoint,
  key: string,
  input: Input,
  runId: string,
  remote?: string,
): Promise<Outcome> {
  const path = e.nativeId.slice(e.provider.length + 1);
  const { row } = remote
    ? await request("monid", "/v1/runs/" + id.parse(remote), key)
    : await request(
        "monid",
        "/v1/run",
        key,
        {
          provider: e.provider,
          endpoint: path,
          input: { [e.method === "GET" ? "queryParams" : "body"]: input },
          maxCost: e.priceUsd,
          tag: runId,
        },
        { "Idempotency-Key": runId },
      );
  const remoteId = id.parse(row.runId);
  if (
    (remote && remote !== remoteId) ||
    (row.provider && row.provider !== e.provider) ||
    (row.endpoint && row.endpoint !== path)
  )
    throw new RequestError("Run identity changed.");
  const code = record(row.providerResponse).httpStatus;
  const failed = typeof code === "number" && (code < 200 || code >= 300);
  const status = text(row.status);
  const cost = usd(record(row.billing).actualCost) ?? usd(row.cost);
  return {
    remoteId,
    status:
      failed || ["FAILED", "BLOCKED", "TIMED_OUT", "STOPPED", "CANCELLED", "CANCELED"].includes(status)
        ? "failed"
        : status === "COMPLETED"
          ? "ok"
          : "pending",
    actual: cost === null ? null : micro(cost),
    data: row.output,
  };
}
export async function checkMonid(key: string) {
  const { row } = await request("monid", "/v1/wallet/balance", key);
  if (usd(row.balance) === null) throw new RequestError("Cannot confirm the Monid wallet.");
}
