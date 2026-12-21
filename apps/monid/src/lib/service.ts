import { z } from "@rome-os/app-runtime";
import { searchCatalog } from "./catalog-search.js";
import { request, requireJson, bounded } from "./http.js";
import {
  budget,
  checkUrl,
  operation,
  params,
  publicInput,
  query,
  remoteId,
  RequestError,
  type Store,
} from "./runtime.js";

// Freeze the read surface independently of catalog changes. Only reviewed flat
// parameters are forwarded, even if a provider later offers private options.
// Discovery omits the input schema. Describe the reviewed fields here instead
// of making one inspect request per result. Calls always check the live schema.
type Param = z.infer<typeof field> & { name: string };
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
    choice("date_range", "any_time", "last_1_year", "last_24_hours", "last_30_days", "last_6_months", "last_7_days"),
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
allow("sft", "POST", ["free/x/search"], [{ name: "query", type: "string", maxLength: 300 }, integer("limit", 1, 10)]);
allow("sft", "POST", ["free/youtube/video"], [{ name: "video", type: "string", minLength: 11, maxLength: 500 }]);
allow("sft", "POST", ["free/tiktok/video"], [{ name: "video", type: "string", minLength: 15, maxLength: 500 }]);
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

const usd = z.object({
  currency: z.literal("USD"),
  value: z.number().nonnegative(),
  unit: z.enum(["MICRO_DOLLAR", "DOLLAR"]).optional(),
});
function dollars(value: unknown): number | null {
  const parsed = usd.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data.value / (parsed.data.unit === "MICRO_DOLLAR" ? 1e6 : 1);
}

const endpoint = z.object({
  provider: z.string(),
  endpoint: z.string(),
  description: z.string().nullish(),
  metrics: z.object({ status: z.string().nullish() }).nullish(),
  price: z
    .object({ type: z.string(), amount: z.unknown().optional(), currency: z.string().optional() })
    .passthrough()
    .nullish(),
});
function summary(row: z.infer<typeof endpoint>) {
  const id = row.provider + ":" + row.endpoint;
  const price = row.price;
  const priceUsd = dollars(
    typeof price?.amount === "number" ? { value: price.amount, currency: price.currency } : price?.amount,
  );
  const supported =
    reads.has(id) &&
    price?.type === "PER_CALL" &&
    priceUsd !== null &&
    price.flatFee == null &&
    price.tiers == null &&
    price.variants == null &&
    (price.currency == null || price.currency === "USD");
  return {
    id,
    description: row.description?.slice(0, 500) ?? "",
    priceUsd,
    pricing: price?.type ?? "unknown",
    health: row.metrics?.status ?? null,
    supported,
  };
}

export const search = operation(
  z.strictObject({
    query: query.describe("Platform and task, e.g. 抖音视频详情, Douyin video detail, XHS or RedNote notes."),
    limit: z.number().int().min(1).max(20).default(15),
  }),
  async (store, args) => {
    publicInput(args.query);
    const key = store.key();
    return searchCatalog(args.query, args.limit, async (query, limit) => {
      publicInput(query);
      const data = requireJson(await request("/v1/discover", key, { query, limit }));
      const parsed = z.object({ results: z.array(z.unknown()) }).safeParse(data);
      if (!parsed.success) throw new RequestError("Unexpected discovery response.", 502);
      return parsed.data.results.slice(0, limit).flatMap((row) => {
        const item = endpoint.safeParse(row);
        if (!item.success) return [];
        const info = summary(item.data);
        const read = info.supported ? reads.get(info.id) : undefined;
        const fields = read?.fields.map((p, i) => ({ ...p, required: i === 0 })) ?? [];
        return [{ ...info, fields }];
      });
    });
  },
);

const field = z.object({
  type: z.enum(["string", "number", "integer", "boolean"]),
  description: z.string().optional(),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});
const objectSchema = z.object({
  type: z.literal("object"),
  properties: z.record(z.string(), z.unknown()),
  required: z.array(z.string()).default([]),
});
const contract = endpoint.extend({
  method: z.string().optional(),
  input: z.record(z.string(), z.unknown()).nullish(),
  inputSchema: z.unknown().optional(),
});
const target = z.strictObject({
  id: z
    .string()
    .max(300)
    .regex(/^[a-zA-Z0-9._-]+:\/[^\s?#]+$/)
    .describe("provider:/endpoint from search"),
});

async function inspectEndpoint(key: string, id: string) {
  const split = id.indexOf(":");
  const provider = id.slice(0, split);
  const path = id.slice(split + 1);
  const raw = requireJson(await request("/v1/inspect", key, { provider, endpoint: path }));
  const parsed = contract.safeParse(raw);
  if (!parsed.success || parsed.data.provider !== provider || parsed.data.endpoint !== path) {
    throw new RequestError("Monid returned a different contract.", 502);
  }
  const row = parsed.data;
  const info = summary(row);
  const policy = reads.get(id);
  const slot = row.method === "GET" ? "queryParams" : "body";
  const schema = objectSchema.safeParse(row.input?.[slot]);
  const fields =
    policy && schema.success
      ? policy.fields.flatMap(({ name }) => {
          const prop = field.safeParse(schema.data.properties[name]);
          if (!prop.success) return [];
          return [
            { name, ...prop.data, required: schema.data.required.includes(name) || name === policy.fields[0]!.name },
          ];
        })
      : [];
  const supported =
    !!policy &&
    info.supported &&
    row.method === policy.method &&
    schema.success &&
    fields.some((f) => f.name === policy.fields[0]!.name) &&
    schema.data.required.every((k) => fields.some((f) => f.name === k)) &&
    Object.keys(row.input ?? {}).every((k) => k === slot || (k === "bodyType" && row.input?.bodyType === "json"));
  return {
    ...info,
    supported,
    provider,
    endpoint: path,
    slot,
    method: row.method,
    fields,
    price: row.price,
    schema: row.input ?? row.inputSchema,
  };
}

export const inspect = operation(target, (store, args) => inspectEndpoint(store.key(), args.id));
type Detail = Awaited<ReturnType<typeof inspectEndpoint>>;

function validate(detail: Detail, input: z.infer<typeof params>) {
  if (!detail.supported || Object.keys(input).some((k) => !detail.fields.some((f) => f.name === k))) {
    throw new RequestError("Only supported public reads and their listed fields are allowed.");
  }
  for (const f of detail.fields) {
    const v = input[f.name];
    if (v === undefined && !f.required) continue;
    if (
      (f.type === "integer" ? !Number.isSafeInteger(v) : typeof v !== f.type) ||
      (f.enum && !f.enum.includes(v)) ||
      (typeof v === "number" && (v < (f.minimum ?? 0) || v > (f.maximum ?? 100))) ||
      (typeof v === "string" && (v.length < (f.minLength ?? 1) || v.length > (f.maxLength ?? 2048)))
    ) {
      throw new RequestError("Missing or invalid parameter: " + f.name);
    }
    if (typeof v !== "string") continue;
    publicInput(v);
    if (f.name === "url" || (f.name === "video" && !/^[A-Za-z0-9_-]+$/.test(v))) {
      const platform = detail.endpoint.split("/").at(-2)!;
      const domains = [platform + ".com"];
      if (platform === "youtube") domains.push("youtu.be");
      if (platform === "xiaohongshu") domains.push("xhslink.com");
      if (platform === "bilibili") domains.push("b23.tv");
      checkUrl(v, domains);
    }
  }
}

const runReply = z.object({
  runId: remoteId,
  status: z.string(),
  provider: z.string().optional(),
  endpoint: z.string().optional(),
  providerResponse: z.object({ httpStatus: z.number().int().nullish() }).nullish(),
  cost: z.unknown().optional(),
  billing: z.object({ actualCost: z.unknown().optional() }).nullish(),
  output: z.unknown().optional(),
});

function outcome(
  store: Store,
  localId: string,
  id: string,
  reply: Awaited<ReturnType<typeof request>>,
  expected?: string,
) {
  const { data, res } = reply;
  const parsed = runReply.safeParse(data);
  const run = parsed.success ? parsed.data : undefined;
  if (
    !run ||
    (expected && expected !== run.runId) ||
    (run.provider && !id.startsWith(run.provider + ":")) ||
    (run.endpoint && id.slice(id.indexOf(":") + 1) !== run.endpoint)
  ) {
    if (expected) throw new RequestError("Run lookup failed. Check the existing run again later.", 502);
    return store.finish(localId, {
      remoteId: null,
      status: res.status >= 400 && res.status < 500 ? "failed" : "unknown",
      httpStatus: res.status,
      providerStatus: null,
      costUsd: null,
    });
  }
  const providerStatus = run.providerResponse?.httpStatus ?? null;
  const failed =
    !res.ok ||
    ["FAILED", "BLOCKED", "TIMED_OUT", "STOPPED", "CANCELLED", "CANCELED"].includes(run.status) ||
    (providerStatus !== null && (providerStatus < 200 || providerStatus >= 300));
  const status = failed
    ? "failed"
    : run.status === "COMPLETED"
      ? "ok"
      : res.status === 202 || ["READY", "PENDING", "QUEUED", "RUNNING", "IN_PROGRESS"].includes(run.status)
        ? "pending"
        : "unknown";
  const row = store.finish(localId, {
    remoteId: run.runId,
    status,
    providerStatus,
    httpStatus: res.status,
    costUsd: dollars(run.billing?.actualCost) ?? dollars(run.cost),
  });
  return status === "ok" ? { ...row, ...bounded(run.output, store.source) } : row;
}

export const call = operation(
  target.extend({
    input: params.describe("Flat public fields from search or inspect. The app places them in body or queryParams."),
    dryRun: z.boolean().default(true),
    maxCostUsd: budget.optional(),
  }),
  async (store, args) => {
    const key = store.key();
    const detail = await inspectEndpoint(key, args.id);
    validate(detail, args.input);
    const input = { [detail.slot]: args.input };
    const { provider, endpoint, priceUsd } = detail;
    if (args.dryRun) return { status: "preview", provider, endpoint, input, priceUsd };
    if (args.maxCostUsd === undefined || priceUsd === null || priceUsd > args.maxCostUsd) {
      throw new RequestError("The current per-call price exceeds the approved budget or no budget was provided.");
    }
    const localId = store.start(args.id, args.maxCostUsd);
    const reply = await request("/v1/run", key, { provider, endpoint, input });
    return outcome(store, localId, args.id, reply);
  },
);

export const result = operation(z.strictObject({ remoteId }), async (store, { remoteId }) => {
  const row = store.find(remoteId);
  const reply = await request("/v1/runs/" + remoteId, store.key());
  return outcome(store, row.id, row.endpoint, reply, remoteId);
});

export const account = operation(z.strictObject({}), async (store) => {
  const raw = requireJson(await request("/v1/wallet/balance", store.key()));
  const wallet = z.object({ balance: z.unknown().optional(), held: z.unknown().optional() }).safeParse(raw);
  if (!wallet.success || dollars(wallet.data.balance) === null) throw new RequestError("Unknown wallet format.", 502);
  return { balanceUsd: dollars(wallet.data.balance), heldUsd: dollars(wallet.data.held) };
});
