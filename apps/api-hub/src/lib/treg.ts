import { z } from "@rome-os/app-runtime";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import {
  dollars,
  fieldSchema,
  liveField,
  readField,
  intersectParam,
  id,
  modelInfo,
  money,
  makeRoute,
  operation,
  record,
  RequestError,
  text,
} from "./common.js";
import { request, query } from "./http.js";

// Reviewed public read contracts from the standalone treg app. Catalog entries cannot widen them.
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
  [
    "douyin-app-v3-fetch-one-video-by-share-url",
    ["douyin/app/v3/fetch_one_video_by_share_url", ["share_url"]],
  ],
  ["instagram-v1-fetch-post-by-id", ["instagram/v1/fetch_post_by_id", ["post_id"]]],
  ["reddit-app-fetch-dynamic-search", ["reddit/app/fetch_dynamic_search", ["query"], ["sort", "after"]]],
  ["tiktok.video.detail", ["tiktok/web/fetch_post_detail", ["itemId"], ["region"]]],
  [
    "twitter-web-fetch-search-timeline",
    ["twitter/web/fetch_search_timeline", ["keyword"], ["cursor", "search_type"]],
  ],
  ["xiaohongshu-app-v2-get-image-note-detail", ["xiaohongshu/app_v2/get_image_note_detail", ["note_id"]]],
  ["xiaohongshu-app-v2-get-video-note-detail", ["xiaohongshu/app_v2/get_video_note_detail", ["note_id"]]],
  ["youtube.video.comments", ["youtube/web_v2/get_video_comments", ["video_id"], ["continuation_token"]]],
]);

const tregMetadata = {
  type: z.enum(["string", "integer"]),
  required: z.boolean(),
  note: z.string().optional(),
};
const catalogParam = fieldSchema.extend(tregMetadata);
const tregParam = liveField.extend({
  ...tregMetadata,
  format: z
    .enum(["url", "uri"])
    .transform(() => "uri" as const)
    .optional(),
});

// Even a per_call listing can settle by usage. Accept only reviewed terms
// and strip informational metadata only after checking the whole quote.
const callRate = z
  .strictObject({
    type: z.enum(["per_call", "per_success"]),
    unit: z.literal("call"),
    per: z.literal(1),
    varies: z.boolean().optional(),
    currency: z.literal("USD"),
    usd: dollars,
    value: dollars.optional(),
    source: z.string().nullish(),
    source_url: z.string().nullish(),
    checked: z.string().nullish(),
    confidence: z.string().nullish(),
    note: z.string().nullish(),
  })
  .refine(({ value, usd }) => value === undefined || value === usd)
  .transform(({ type, unit, per, varies }) => ({ type, unit, per, varies }));

// treg's usd is normalized to one unit. A started block can cost more than
// that even for one result, so keep the display amount and unit together.
function discoveryRate(cost: Record<string, unknown>) {
  const unit = text(cost.unit) || text(cost.type) || "unknown";
  if (
    cost.display_usd !== undefined ||
    cost.display_unit !== undefined ||
    record(cost.display).grouped === true
  ) {
    const label = text(cost.display_unit);
    return { priceUsd: label ? money(cost.display_usd) : null, unit: label || unit };
  }
  const { usd, per } = cost;
  const priceUsd = money(usd);
  // Keep sub-micro rates out of the ledger. Quote a whole block only when
  // it can be represented without rounding away any part of the rate.
  if (priceUsd !== null || typeof usd !== "number" || !(usd > 0) || !text(cost.unit))
    return { priceUsd, unit };
  const blocks = cost.type === "per_result" ? [1000, 1000000, 1000000000] : [];
  if (typeof per === "number" && Number.isSafeInteger(per) && per > 1) blocks.unshift(per);
  for (const block of blocks) {
    const total = usd * block;
    const amount = Number(total.toFixed(6));
    if (amount > 0 && Math.abs(total - amount) <= total * Number.EPSILON && money(amount) !== null) {
      const plural = unit.endsWith("s") ? unit : unit + "s";
      return { priceUsd: amount, unit: block.toLocaleString("en-US") + " " + plural };
    }
  }
  return { priceUsd, unit };
}

export function treg(value: unknown): Endpoint {
  const r = record(value),
    nativeId = text(r.id),
    provider = text(r.provider);
  if (!/^[\w-]+(?:\.[\w-]+)+$/.test(nativeId) || !nativeId.startsWith(provider + "."))
    throw new RequestError("Invalid treg tool.");
  const local = nativeId.slice(provider.length + 1);
  const route = provider === "treg" ? routes.get(local) : undefined;
  const tool = provider === "tikhub" ? direct.get(local) : undefined;
  // A converted USD estimate is useful for discovery. Only native USD quotes
  // qualify for the reviewed execution contracts.
  const cost = record(r.cost);
  // Direct per_call listings may omit the implicit single-call unit.
  const priceBasis = callRate.safeParse(tool ? { unit: "call", per: 1, ...cost } : cost).data;
  const rate = priceBasis ? { priceUsd: money(cost.usd), unit: priceBasis.unit } : discoveryRate(cost);
  const routed = !!route && r.kind === "routed" && r.method === "POST" && r.path === "/" + local;
  const fixed =
    !!tool &&
    r.kind === "data" &&
    r.method === "GET" &&
    r.path === "/api/v1/" + tool[0] &&
    priceBasis?.type === "per_call" &&
    !priceBasis.varies;
  const input = record(r.input),
    props = record(r.method === "GET" ? input.queryParams : input.body);
  const identities = route?.[0] ?? tool?.[1] ?? [],
    allowed = [...identities, ...(route?.[1] ?? tool?.[2] ?? [])];
  let incompatible = Object.keys(input).some(
    (key) =>
      key !== "note" && (r.method === "GET" ? key !== "queryParams" : key !== "bodyType" && key !== "body"),
  );
  const fields: Field[] = Object.entries(props).flatMap(([name, val]) => {
    if (allowed.length && !allowed.includes(name)) return [];
    const param = allowed.length ? tregParam.safeParse(val).data : catalogParam.safeParse(val).data;
    const constraints = allowed.length ? readField(name, param) : fieldSchema.safeParse(param).data;
    if (!param || !constraints) {
      if (allowed.length) incompatible = true;
      return [];
    }
    const field = {
      ...constraints,
      name,
      required: param.required,
      description: text(param.note) || text(param.description),
    };
    if (!allowed.length) return [field];
    const reviewed =
      name === "limit" || field.type === "integer"
        ? { name, type: "integer", minimum: 1, maximum: 100 }
        : { name, type: field.type, minLength: 1, maxLength: 2048 };
    const effective = intersectParam(field, reviewed);
    if (!effective) incompatible = true;
    return effective ? [effective] : [];
  });
  const identity = identities.filter((k) => fields.some((f) => f.name === k));
  if (identity.length === 1) fields.find((f) => f.name === identity[0])!.required = true;
  const supported = !!(
    (fixed || (routed && priceBasis && input.bodyType === "json")) &&
    !incompatible &&
    !r.async &&
    !r.status &&
    !r.superseded_by &&
    !r.platform_blocked &&
    r.platform_eligible !== false &&
    identity.length &&
    Object.entries(props).every(
      ([name, p]) => fields.some((f) => f.name === name) || record(p).required === false,
    )
  );
  const capability = text(r.capability);
  return {
    ...modelInfo(text(r.name), nativeId),
    upstreamPath: text(r.path),
    gateway: "treg",
    routeId: makeRoute("treg", nativeId),
    nativeId,
    operation: operation(capability || local),
    name: text(r.name) || nativeId,
    description:
      text(r.summary) ||
      text(r.capability_description) ||
      (identity.length
        ? "Read " + operation(local).replaceAll(".", " ") + " using " + identity.join(" or ") + "."
        : "No summary supplied by treg."),
    provider: r.kind === "routed" ? "dynamic" : provider,
    providerName: (r.kind !== "routed" && text(r.provider_display)) || undefined,
    biller: "treg / upstream key",
    ...rate,
    priceBasis,
    method: text(r.method),
    fixed,
    supported,
    fields,
    identity,
    limitations: [
      text(cost.note),
      routed ? "treg may try multiple providers. Result fields depend on the selected provider." : "",
      "A team key may bill the upstream account. Fallback can charge treg. The gateway cap covers treg only.",
    ].filter(Boolean),
    outputSummary: text(r.capability_description) || undefined,
  };
}
export async function tregPage(q: string) {
  const { row } = await request(
    "treg",
    "/catalog/search" + query(q ? { q, limit: "25" } : { sort: "newest", limit: "75" }),
  );
  return { rows: z.array(z.unknown()).parse(row.results), cursor: null };
}
export async function inspectTreg(e: Endpoint) {
  const { row } = await request("treg", "/catalog/endpoints/" + e.nativeId);
  const entry = treg(row.endpoint);
  if (entry.routeId !== e.routeId) throw new RequestError("treg contract changed.");
  return { entry, schema: record(row.endpoint).input, pricing: record(row.endpoint).cost };
}

// Documented uncharged refusals on the initial call at https://treg.to/calling.md.
// A withheld async result or an idempotency conflict may already have been billed.
const unchargedRefusals = new Map<number, string[]>([
  [400, ["catalog_parameter_invalid"]],
  [402, ["route_max_cost", "insufficient_balance"]],
  [403, ["capability_pinned", "funds_required", "own_key_required"]],
  [422, ["invalid_identity"]],
  [502, ["suppression_answer_unreadable"]],
  [451, ["opted_out", "opted_out_answer"]],
  [
    429,
    [
      "member_spend_cap_reached",
      "trial_allowance_reached",
      "share_busy",
      "org_concurrency_limit",
      "org_rate_limit",
      "suppression_refusal_limit",
      "team_backpressure",
    ],
  ],
  [
    503,
    [
      "upstream_busy",
      "suppression_answer_timeout",
      "platform_cap_unavailable",
      "member_spend_cap_unavailable",
      "tag_budget_unavailable",
      "trial_allowance_unavailable",
      "provider_capacity_unavailable",
    ],
  ],
]);

export async function runTreg(
  e: Endpoint,
  key: string,
  input: Input,
  runId: string,
  remote?: string,
): Promise<Outcome> {
  const post = e.method === "POST";
  const qs = new URLSearchParams();
  if (!post) for (const [k, v] of Object.entries(input)) qs.set(k, String(v));
  const { res, data, row } = remote
    ? await request("treg", "/calls/" + id.parse(remote) + "/result", key)
    : await request(
        "treg",
        "/call/" + e.nativeId + (qs.size ? "?" + qs : ""),
        key,
        post ? input : undefined,
        { "Idempotency-Key": runId, "X-Treg-Route-Max-Cost": String(e.priceUsd) },
      );
  function header(name: string) {
    const h = res.headers.get("X-Treg-" + name);
    return h && !h.includes(key) ? h : null;
  }
  const cost = header("Cost-Micro"),
    served = header("Served-By");
  const pending = res.headers.has("X-Treg-Async") || res.status === 202;
  const failed =
    res.headers.has("X-Treg-Upstream-Failed") ||
    header("Result-State") === "empty" ||
    record(row._treg).incomplete === true;
  const remoteId = remote ?? id.safeParse(header("Call-Id")).data;
  const via = header("Served-Via");
  const fallback = via === "own-key-fallback" || via?.startsWith("overflow:");
  // Only a confirmed archive hit rules out an upstream charge on a zero-cost response.
  const freeHit =
    res.ok &&
    !!remoteId &&
    header("Cache") === "hit" &&
    cost === "0" &&
    !failed &&
    !res.headers.has("X-Treg-Error") &&
    !res.headers.has("X-Treg-Served-By") &&
    !res.headers.has("X-Treg-Served-Via") &&
    !res.headers.has("X-Treg-Own-Key-Status");
  // A replay or a team key can report zero gateway cost for a paid upstream operation.
  const charge =
    !pending &&
    !remote &&
    !res.headers.has("X-Treg-Idempotent-Replay") &&
    cost &&
    /^\d+$/.test(cost) &&
    Number.isSafeInteger(+cost) &&
    (+cost > 0 || freeHit)
      ? +cost
      : null;
  const refusal = row.error ?? row.code ?? row.detail;
  const meta = record(row._treg);
  // A marked 401 from the gateway rejects authentication before dispatch. A vendor
  // 401 can be billable. Require a readable refusal and no evidence of attempts.
  const authRefusal =
    res.status === 401 && [refusal, row.message].some((value) => typeof value === "string" && value.trim());
  const noDispatchEvidence =
    row.tried == null &&
    meta.tried == null &&
    row.served_by == null &&
    meta.served_by == null &&
    !res.headers.has("X-Treg-Own-Key-Status");
  // A routed 429 can follow multiple vendor attempts. Only a direct tool was stopped at the gateway.
  const directRateLimit = !post && res.status === 429 && refusal === "provider_rate_limited";
  if (
    !remote &&
    header("Error") === "1" &&
    noDispatchEvidence &&
    (authRefusal ||
      directRateLimit ||
      (typeof refusal === "string" && unchargedRefusals.get(res.status)?.includes(refusal))) &&
    !pending &&
    !failed &&
    !res.headers.has("X-Treg-Served-By") &&
    !res.headers.has("X-Treg-Served-Via") &&
    !res.headers.has("X-Treg-Idempotent-Replay") &&
    (!res.headers.has("X-Treg-Cost-Micro") || cost === "0") &&
    !row.charged &&
    !row.charged_micro &&
    !meta.charged &&
    !meta.charged_micro
  ) {
    return { status: "failed", actual: 0, remoteId, biller: "treg" };
  }
  if (!res.ok && (pending || !remoteId || header("Error") === "1" || (!failed && charge === null))) {
    return { status: "unknown", remoteId, actual: null };
  }
  return {
    status:
      failed || !res.ok
        ? "failed"
        : pending
          ? remoteId
            ? "pending"
            : "unknown"
          : data === null
            ? "unknown"
            : "ok",
    actual: charge,
    biller: fallback ? "treg (fallback)" : charge !== null ? "treg" : undefined,
    remoteId,
    provider: served && /^[\w.:-]{1,160}$/.test(served) ? served : undefined,
    data,
  };
}
export async function checkTreg(key: string) {
  const { row } = await request("treg", "/auth/me", key);
  if (!row.org_id) throw new RequestError("No active treg team.");
}
