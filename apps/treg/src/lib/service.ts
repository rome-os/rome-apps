import { z } from "@rome-os/app-runtime";
import { searchCatalog } from "./catalog-search.js";
import { request, requireJson, bounded } from "./http.js";
import { budget, checkUrl, operation, params, publicInput, query, remoteId, RequestError } from "./runtime.js";

// Reviewed identities and optional filters, independent of what the gateway
// adds to its catalog. A routed read needs at least one identity field.
const routes = new Map<string, [identities: string[], filters?: string[]]>([
  ["bilibili.search.videos", [["q"], ["limit"]]],
  ["bilibili.video.comments", [["aid", "bvid"]]],
  ["douyin.search.videos", [["q"], ["limit", "cursor"]]],
  ["douyin.search.users", [["q"], ["limit", "cursor"]]],
  ["douyin.user.videos", [["sec_uid"], ["limit", "cursor"]]],
  ["douyin.video.comments", [["video_id"], ["cursor", "limit"]]],
  ["douyin.video.detail", [["video_id", "url"]]],
  ["google.serp.organic", [["q"], ["country", "language", "limit"]]],
  ["instagram.hashtag.posts", [["hashtag"], ["cursor"]]],
  ["instagram.post.detail", [["shortcode", "url", "post_id"]]],
  ["instagram.search.users", [["q"], ["cursor"]]],
  ["instagram.user.profile", [["username", "user_id"]]],
  ["instagram.user.posts", [["username", "user_id"], ["cursor"]]],
  [
    "instagram.user.reels",
    [
      ["username", "user_id"],
      ["limit", "cursor"],
    ],
  ],
  ["reddit.search.posts", [["q"], ["sort"]]],
  ["tiktok.search.videos", [["q"], ["limit", "cursor"]]],
  ["tiktok.user.videos", [["sec_uid"], ["limit", "cursor"]]],
  ["tiktok.video.detail", [["video_id", "url"]]],
  ["x.search.posts", [["q"], ["cursor"]]],
  ["x.user.posts", [["username", "user_id"], ["cursor"]]],
  ["x.user.profile", [["username", "user_id"]]],
  ["xiaohongshu.note.comments", [["note_id"]]],
  ["xiaohongshu.user.notes", [["user_id"]]],
  ["youtube.channel.videos", [["channel_id"], ["cursor"]]],
  ["youtube.search.videos", [["q"], ["cursor"]]],
  ["youtube.video.comments", [["video_id", "url"], ["cursor"]]],
  ["youtube.video.detail", [["video_id", "url"]]],
]);
const direct = new Map<string, [string, string[], string[]?]>([
  ["bilibili-web-fetch-one-video", ["bilibili/web/fetch_one_video", ["bv_id"]]],
  ["bilibili-web-fetch-one-video-v3", ["bilibili/web/fetch_one_video_v3", ["url"]]],
  ["douyin-app-v3-fetch-one-video", ["douyin/app/v3/fetch_one_video", ["aweme_id"]]],
  ["douyin-app-v3-fetch-one-video-by-share-url", ["douyin/app/v3/fetch_one_video_by_share_url", ["share_url"]]],
  ["instagram-v1-fetch-post-by-id", ["instagram/v1/fetch_post_by_id", ["post_id"]]],
  ["reddit-app-fetch-dynamic-search", ["reddit/app/fetch_dynamic_search", ["query"], ["sort", "after"]]],
  ["tiktok.video.detail", ["tiktok/web/fetch_post_detail", ["itemId"], ["region"]]],
  ["twitter-web-fetch-search-timeline", ["twitter/web/fetch_search_timeline", ["keyword"], ["cursor", "search_type"]]],
  ["xiaohongshu-app-v2-get-image-note-detail", ["xiaohongshu/app_v2/get_image_note_detail", ["note_id"]]],
  ["xiaohongshu-app-v2-get-video-note-detail", ["xiaohongshu/app_v2/get_video_note_detail", ["note_id"]]],
  ["youtube.video.comments", ["youtube/web_v2/get_video_comments", ["video_id"], ["continuation_token"]]],
]);

const endpoint = z.object({
  id: z.string(),
  provider: z.string(),
  method: z.string(),
  kind: z.string().nullish(),
  path: z.string(),
  name: z.string().nullish(),
  summary: z.string().nullish(),
  status: z.string().nullish(),
  superseded_by: z.unknown().optional(),
  async: z.unknown().optional(),
  input: z.unknown().optional(),
  cost: z
    .object({
      usd: z.number().nonnegative().nullish(),
      currency: z.string().optional(),
      type: z.string().optional(),
      varies: z.boolean().optional(),
    })
    .passthrough()
    .nullish(),
  observed: z.object({ ok_rate: z.number().nullish() }).nullish(),
});
type Endpoint = z.infer<typeof endpoint>;

function policy(row: Endpoint) {
  if (row.async || row.superseded_by || row.status || row.cost?.currency !== "USD" || row.cost.usd == null) return;
  const local = row.id.slice(row.provider.length + 1);
  if (!row.id.startsWith(row.provider + ".")) return;
  const routed = routes.get(local);
  if (row.provider === "treg" && routed && row.kind === "routed" && row.method === "POST" && row.path === "/" + local) {
    return { identity: routed[0], optional: routed[1] ?? [], routed: true };
  }
  const tool = direct.get(local);
  if (
    row.provider === "tikhub" &&
    tool &&
    row.kind === "data" &&
    row.method === "GET" &&
    row.path === "/api/v1/" + tool[0] &&
    row.cost.type === "per_call" &&
    !row.cost.varies
  ) {
    return { identity: tool[1], optional: tool[2] ?? [], routed: false };
  }
}

function summary(row: Endpoint) {
  return {
    id: row.id,
    description: (row.summary || row.name || "").slice(0, 500),
    priceUsd: row.cost?.currency === "USD" ? (row.cost.usd ?? null) : null,
    pricing: row.kind === "routed" ? "routed" : (row.cost?.type ?? "unknown"),
    health: row.observed?.ok_rate == null ? null : Math.round(row.observed.ok_rate * 100) + "%",
  };
}

const target = z.strictObject({
  id: z
    .string()
    .max(250)
    .regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/)
    .describe("Exact catalog tool ID"),
});
const spec = z.object({ type: z.enum(["string", "integer"]), note: z.string().optional(), required: z.boolean() });
const inputs = z.record(z.string(), z.unknown());

async function inspectEndpoint(id: string) {
  const raw = requireJson(await request("/catalog/endpoints/" + id, undefined));
  const parsed = z.object({ endpoint }).safeParse(raw);
  if (!parsed.success || parsed.data.endpoint.id !== id) throw new RequestError("Unexpected tool contract.", 502);
  const row = parsed.data.endpoint;
  return { ...summary(row), ...parameters(row), method: row.method, price: row.cost, schema: row.input };
}

function parameters(row: Endpoint) {
  const read = policy(row);
  const schema = z
    .object({ body: inputs.optional(), bodyType: z.string().optional(), queryParams: inputs.optional() })
    .safeParse(row.input);
  const props =
    schema.success && read
      ? read.routed && schema.data.bodyType === "json"
        ? schema.data.body
        : !read.routed
          ? schema.data.queryParams
          : undefined
      : undefined;
  const fields =
    props && read
      ? [...read.identity, ...read.optional].flatMap((name) => {
          const parsed = spec.safeParse(props[name]);
          if (!parsed.success) return [];
          const { type, note, required } = parsed.data;
          return [
            {
              name,
              type,
              description: note,
              required: required || (read.identity.length === 1 && read.identity[0] === name),
            },
          ];
        })
      : [];
  const supported =
    !!props &&
    !!read &&
    fields.some((f) => read.identity.includes(f.name)) &&
    Object.entries(props).every(
      ([k, v]) => fields.some((f) => f.name === k) || z.object({ required: z.literal(false) }).safeParse(v).success,
    );
  return {
    supported,
    identity: read?.identity.filter((name) => fields.some((f) => f.name === name)) ?? [],
    fields,
  };
}

export const search = operation(
  z.strictObject({
    query: query.describe("Platform and task, e.g. 抖音视频详情, Douyin video detail, XHS or RedNote comments."),
    limit: z.number().int().min(1).max(25).default(20),
  }),
  async (_store, args) => {
    publicInput(args.query);
    return searchCatalog(args.query, args.limit, async (query, limit) => {
      publicInput(query);
      const qs = new URLSearchParams({ q: query, limit: String(limit) });
      const raw = requireJson(await request("/catalog/search?" + qs, undefined));
      const parsed = z.object({ results: z.array(z.unknown()) }).safeParse(raw);
      if (!parsed.success) throw new RequestError("Unexpected catalog response.", 502);
      return parsed.data.results.slice(0, limit).flatMap((row) => {
        const item = endpoint.safeParse(row);
        if (!item.success) return [];
        const { fields, identity, supported } = parameters(item.data);
        return [
          {
            ...summary(item.data),
            supported,
            identity,
            fields: fields.map(({ name, type, required }) => ({
              name,
              type,
              required,
              ...(type === "integer" ? { minimum: 1, maximum: 100 } : {}),
            })),
          },
        ];
      });
    });
  },
);

export const inspect = operation(target, (_store, { id }) => inspectEndpoint(id));

function validate(detail: Awaited<ReturnType<typeof inspectEndpoint>>, input: z.infer<typeof params>) {
  if (!detail.supported || Object.keys(input).some((k) => !detail.fields.some((f) => f.name === k))) {
    throw new RequestError("Only supported public reads and their listed fields are allowed.");
  }
  if (!detail.identity.some((k) => Object.hasOwn(input, k)))
    throw new RequestError("Provide one of: " + detail.identity.join(", "));
  for (const f of detail.fields) {
    const v = input[f.name];
    if (v === undefined && !f.required) continue;
    if (f.type === "integer") {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 100)
        throw new RequestError("Use an integer between 1 and 100.");
    } else {
      if (typeof v !== "string") throw new RequestError("Missing or invalid parameter: " + f.name);
      publicInput(v);
      if (f.name === "url" || f.name === "share_url") {
        const platform = detail.id.split(".")[1]!.split("-")[0]!;
        const domains = [platform + ".com"];
        if (platform === "youtube") domains.push("youtu.be");
        if (platform === "bilibili") domains.push("b23.tv");
        checkUrl(v, domains);
      }
    }
  }
}

function header(res: Response, name: string, key: string) {
  const value = res.headers.get("X-Treg-" + name);
  return value && !value.includes(key) && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : null;
}

export const call = operation(
  target.extend({
    input: params.describe("Flat public fields from search or inspect. The app chooses GET query or POST body."),
    dryRun: z.boolean().default(true),
    maxCostUsd: budget.optional(),
  }),
  async (store, args) => {
    const detail = await inspectEndpoint(args.id);
    validate(detail, args.input);
    const { id, method, priceUsd } = detail;
    if (args.dryRun) return { status: "preview", id, method, input: args.input, priceUsd, maxCostUsd: args.maxCostUsd };
    const key = store.key();
    if (!args.maxCostUsd) throw new RequestError("Provide a positive per-call ceiling in USD.");
    const q = new URLSearchParams();
    if (method === "GET") for (const [k, v] of Object.entries(args.input)) q.set(k, String(v));
    const localId = store.start(id, args.maxCostUsd);
    const { res, data } = await request(
      "/call/" + id + (q.size ? "?" + q : ""),
      key,
      method === "POST" ? args.input : undefined,
      {
        "X-Treg-Route-Max-Cost": String(args.maxCostUsd),
        "Idempotency-Key": localId,
      },
    );
    // Only gateway headers establish the charge. A provider can spoof body fields.
    const micro = res.headers.get("X-Treg-Cost-Micro");
    const costUsd =
      micro && /^\d+$/.test(micro) && Number.isSafeInteger(Number(micro)) && !res.headers.has("X-Treg-Async")
        ? Number(micro) / 1e6
        : null;
    const responseId = remoteId.safeParse(header(res, "Call-Id", key));
    const empty =
      res.headers.get("X-Treg-Result-State") === "empty" ||
      (method === "POST" &&
        res.ok &&
        z.object({ _treg: z.object({ incomplete: z.literal(true) }) }).safeParse(data).success);
    const status = res.headers.has("X-Treg-Upstream-Failed")
      ? "failed"
      : empty
        ? "empty"
        : !res.ok
          ? "failed"
          : data === null || res.status === 202 || res.headers.has("X-Treg-Async")
            ? "unknown"
            : "ok";
    const record = store.finish(localId, {
      status,
      remoteId: responseId.success ? responseId.data : null,
      costUsd,
      httpStatus: res.status,
      servedBy: header(res, "Served-By", key),
      servedVia: header(res, "Served-Via", key),
    });
    return status === "ok" ? { ...record, ...bounded(data, store.source) } : record;
  },
);

export const result = operation(z.strictObject({ remoteId }), async (store, { remoteId }) => {
  const row = store.find(remoteId);
  const data = requireJson(await request("/calls/" + remoteId + "/result", store.key()));
  return { ...row, originalStatus: row.status, status: "retrieved", ...bounded(data, store.source) };
});

export const account = operation(z.strictObject({}), async (store) => {
  const key = store.key();
  const raw = requireJson(await request("/auth/me", key));
  const me = z.object({ org_id: z.union([z.number().int().positive(), remoteId]) }).safeParse(raw);
  if (!me.success) throw new RequestError("No active team for this token.");
  const data = requireJson(await request("/orgs/" + me.data.org_id + "/balance", key));
  const team = z.object({ balance_micro: z.number().int(), org_id: z.union([z.number(), z.string()]) }).safeParse(data);
  if (!team.success || String(team.data.org_id) !== String(me.data.org_id))
    throw new RequestError("Unknown balance format.", 502);
  return { balanceUsd: team.data.balance_micro / 1e6 };
});
