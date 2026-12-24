import { z } from "@rome-os/app-runtime";
import {
  blockRate,
  id,
  modelInfo,
  makeRoute,
  money,
  operation,
  record,
  RequestError,
  text,
} from "./common.js";
import { definitions, expand, objectFields, split } from "./contract.js";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import { query, request, UpstreamError } from "./http.js";

export function fal(value: unknown): Endpoint {
  const row = record(value),
    meta = record(row.metadata),
    nativeId = text(row.endpoint_id);
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(nativeId) || nativeId.includes(".."))
    throw new RequestError("Unknown fal endpoint.");
  const category = text(meta.category),
    name = text(meta.display_name) || nativeId;
  const mode = nativeId.split("/").at(-1);
  const status = text(meta.status);
  const unsupportedReason = status && status !== "active" ? ("retired" as const) : undefined;
  const family = modelInfo(name, nativeId);
  const version = name.match(/(?:^|[ .-])v?(\d+\.\d+)(?:\s|$)/i)?.[1];
  return {
    gateway: "fal",
    routeId: makeRoute("fal", nativeId),
    nativeId,
    model: family.model ?? name,
    version: family.version ?? version,
    operation: operation(
      category === "text-to-image"
        ? "image.generate.text"
        : category === "text-to-video"
          ? "video.generate.text"
          : mode === "reference-to-video"
            ? "video.generate.reference"
            : category === "image-to-video"
              ? "video.generate.image"
              : "model." + (category || "inference"),
    ),
    name,
    provider: "unknown",
    inferenceProvider: null,
    biller: "fal",
    description: text(meta.description) || "No summary supplied by fal.",
    fields: [],
    detailed: false,
    // A model only returns its output. Some also leave a file, voice or trained model behind.
    effect:
      category === "training" ||
      /(?:^|[/_-])(?:create|upload|clone|trainer|training|voice-design)(?:[/_-]|$)/.test(nativeId)
        ? "unknown"
        : "read",
    supported: !unsupportedReason,
    unsupportedReason,
    priceUsd: null,
    fixed: false,
    unit: "unknown",
    limitations: ["fal bills by actual usage. Account prices are estimates."],
  };
}
export async function falPage(q: string, cursor?: string) {
  const { row } = await request(
    "fal",
    "/v1/models" + query({ limit: q ? "20" : "100", ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) }),
  );
  return {
    rows: z.array(z.unknown()).parse(row.models),
    cursor: row.has_more ? text(row.next_cursor) || null : null,
  };
}
const rate = z.object({
  endpoint_id: z.string(),
  unit_price: z.number().min(0),
  unit: z.string().trim().min(1).max(100),
  currency: z.literal("USD"),
});
// The quote can be for a block of units. `published` is the rate exactly as fal states it.
type FalPrice = {
  quote: { priceUsd: number | null; unit: string };
  published: { usd: number; unit: string };
};
export async function falPrices(nativeIds: string[], key: string) {
  const params = new URLSearchParams();
  for (const nativeId of nativeIds) params.append("endpoint_id", nativeId);
  const { row } = await request("fal", "/v1/models/pricing?" + params, key);
  const prices = new Map<string, FalPrice>();
  // A partial or out-of-order reply must not move a quote to a different model.
  for (const raw of z.array(z.unknown()).parse(row.prices)) {
    const price = rate.safeParse(raw).data;
    if (!price) continue;
    const { unit_price: usd, unit } = price;
    const priceUsd = money(usd);
    prices.set(price.endpoint_id, {
      quote: priceUsd === null ? blockRate(usd, unit, [1000, 1000000, 1000000000]) : { priceUsd, unit },
      published: { usd, unit },
    });
  }
  return prices;
}
export async function checkFal(key: string) {
  // Any priced model proves that the key works. Take one from the live catalog.
  const { rows } = await falPage("");
  const ids = rows
    .map((row) => text(record(row).endpoint_id))
    .filter(Boolean)
    .slice(0, 10);
  if (!(await falPrices(ids, key)).size) throw new RequestError("fal returned no USD prices for this key.");
}
// A model ID can be an alias. The contract's only POST names the real submission path.
function submission(open: Record<string, unknown>) {
  const posts = Object.entries(record(open.paths)).filter(([, methods]) => record(methods).post);
  const [path, methods] = posts.length === 1 ? posts[0]! : [];
  if (!path || !/^(?:\/[\w.-]+){2,}$/.test(path) || path.includes("..")) return;
  const body = record(record(record(methods).post).requestBody);
  return { path, schema: record(record(record(body.content)["application/json"]).schema) };
}
// fal's sync_mode returns the file inside the response and keeps no copy. API Hub stores only
// the first part of a large result, so always ask for a link instead.
const linked = (fields: Field[]) =>
  fields.flatMap((f) =>
    f.name !== "sync_mode"
      ? [f]
      : f.required || f.default === true
        ? [{ ...f, required: true, enum: [false] }]
        : [],
  );
export async function inspectFal(e: Endpoint, key?: string, priced = true) {
  const { row } = await request(
    "fal",
    "/v1/models" + query({ endpoint_id: e.nativeId, expand: "openapi-3.0" }),
    key,
  );
  const raw = record(z.array(z.unknown()).parse(row.models)[0]),
    entry = fal(raw);
  if (entry.nativeId !== e.nativeId) throw new RequestError("fal endpoint changed.");
  const open = record(raw.openapi),
    post = submission(open),
    schema = post?.schema ?? {};
  const fields = Object.keys(schema).length ? objectFields(schema, "body", open) : null;
  entry.detailed = true;
  entry.upstreamPath = post?.path;
  entry.fields = linked(fields ?? []);
  // A model that can use the caller's own tools, or call an address back, can do more than read.
  const contract = JSON.stringify([schema, definitions(schema, open)]);
  if (/"(?:mcp_?servers?|\w*web_?hook\w*|call_?back_?ur[il])"/i.test(contract)) entry.effect = "unknown";
  if (!fields && !entry.unsupportedReason)
    Object.assign(entry, { supported: false, unsupportedReason: "inputs" });
  let pricing: FalPrice["published"] | null = null;
  if (key && priced) {
    const prices = await falPrices([e.nativeId], key).catch(() => null);
    const price = prices?.get(e.nativeId);
    if (price) {
      Object.assign(entry, price.quote);
      pricing = price.published;
    }
  }
  const name = text(schema.$ref).split("/").at(-1);
  return {
    entry,
    schema: expand(name ? record(record(open.components).schemas)[name] : schema, open),
    pricing,
  };
}
// Jobs live under the app itself: owner/app, without the model's variant path.
function queueApp(path: string) {
  const parts = path.slice(1).split("/");
  return "/" + parts.slice(0, ["workflows", "comfy"].includes(parts[0]!) ? 3 : 2).join("/");
}
export async function runFal(e: Endpoint, key: string, input: Input, remote?: string): Promise<Outcome> {
  const target = e.upstreamPath ?? "/" + e.nativeId;
  if (!remote) {
    try {
      const { row } = await request("queue", target, key, split(e.fields, input).body);
      return { status: "pending", remoteId: id.parse(row.request_id), actual: null };
    } catch (error) {
      // Authentication failed before acceptance. A later polling failure says nothing about the job.
      if (error instanceof UpstreamError && error.upstreamStatus === 401)
        return { status: "failed", actual: 0 };
      throw error;
    }
  }
  const path = queueApp(target) + "/requests/" + id.parse(remote);
  const { row } = await request("queue", path + "/status", key);
  if (row.request_id !== remote) throw new RequestError("Unexpected request identity.");
  if (row.status !== "COMPLETED") return { status: "pending", remoteId: remote, actual: null };
  // A runner may already have billed GPU time even when generation fails.
  if (text(row.error)) return { status: "failed", remoteId: remote, actual: null };
  if (row.error != null || row.error_type != null)
    return { status: "unknown", remoteId: remote, actual: null };
  try {
    const { data } = await request("queue", path, key);
    return { status: "ok", data, remoteId: remote, actual: null };
  } catch (error) {
    // Only the result lookup after a matched completion can confirm missing
    // output or a terminal model error. Neither establishes the final charge.
    if (error instanceof UpstreamError) {
      if (error.upstreamStatus === 404) return { status: "unknown", remoteId: remote, actual: null };
      if (error.upstreamStatus === 422 || error.upstreamStatus === 499)
        return { status: "failed", remoteId: remote, actual: null };
    }
    throw error;
  }
}
// Free, but the key needs permission to read billing.
export async function falBalance(key: string) {
  const { row } = await request("fal", "/v1/account/billing" + query({ expand: "credits" }), key);
  const credits = z.object({ current_balance: z.number(), currency: z.literal("USD") }).parse(row.credits);
  return Math.round(credits.current_balance * 1e6);
}
