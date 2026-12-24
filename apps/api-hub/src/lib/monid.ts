import { z } from "@rome-os/app-runtime";
import type { Endpoint, Field, Input, MonidEvidence, Outcome } from "./types.js";
import {
  fieldSchema,
  dollars,
  annotations,
  liveField,
  readField,
  intersectParam,
  id,
  modelInfo,
  money,
  makeRoute,
  micro,
  operation,
  record,
  RequestError,
  text,
} from "./common.js";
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

export const monidPlatformBiller = "Monid";
export const workspaceKeySuffix = " (workspace key)";
const uncertainBiller = "Monid / workspace key";

// https://monid.ai/openapi.json — InspectResponse and EndpointByok. Only authenticated
// inspections omit byok to indicate Monid's key. Reject partial responses or run receipts.
const inspectBilling = z.object({
  description: z.string(),
  tags: z.array(z.string()),
  categories: z.array(z.string()),
  byok: z.object({ enabled: z.literal(true), fallback: z.boolean() }).optional(),
  credentialSource: z.never().optional(),
  vendorCalls: z.never().optional(),
  vendorReportedCost: z.never().optional(),
  fallbackReason: z.never().optional(),
  fallbackSkippedReason: z.never().optional(),
  fallbackEstimate: z.never().optional(),
});

// Cost, Price.amount, vendor charges and wallet balances are already in dollars.
// Only the deprecated RunBilling.reportedCost accepts scaled integer units.
function dollarValue(val: unknown) {
  const a = record(val);
  if (a.currency !== "USD" || (a.unit !== undefined && a.unit !== "DOLLAR")) return null;
  return typeof a.value === "number" && Number.isFinite(a.value) && a.value >= 0 ? a.value : null;
}
function usd(val: unknown) {
  return money(dollarValue(val));
}
// Only pending evidence rounds upward. Compare back in dollars because
// multiplying an exact six-decimal charge by 1e6 can overshoot an integer.
function pendingMicro(amount: number | null) {
  // Saturation is above every valid debit and forces manual reconciliation.
  if (amount === null) return Number.MAX_SAFE_INTEGER;
  const nearest = Math.round(amount * 1e6);
  if (!Number.isSafeInteger(nearest)) return Number.MAX_SAFE_INTEGER;
  return nearest / 1e6 < amount ? nearest + 1 : nearest;
}
function reportedUsd(val: unknown) {
  const a = record(val);
  if (a.currency !== "USD" || typeof a.value !== "number" || !Number.isSafeInteger(a.value)) return null;
  switch (a.unit) {
    case "MICRO_DOLLAR":
      return money(a.value / 1e6);
    case "CENT":
      return money(a.value / 100);
    case "DOLLAR":
      return money(a.value);
    default:
      return null;
  }
}
function gatewayCharges(row: Record<string, unknown>, parse = usd) {
  const billing = record(row.billing);
  const charges = [];
  if (row.cost !== undefined) charges.push(parse(row.cost));
  if (billing.reportedCost !== undefined) charges.push(reportedUsd(billing.reportedCost));
  if (billing.actualCost !== undefined) charges.push(parse(billing.actualCost));
  return charges;
}
// Display simple per-result rates, but only per-call amounts can cap spending.
// Mixed or unknown pricing rules have no comparable single rate.
const simplePrice = z.strictObject({
  type: z.enum(["PER_CALL", "PER_RESULT"]),
  amount: z.strictObject({
    currency: z.literal("USD"),
    value: dollars,
    unit: z.literal("DOLLAR").optional(),
  }),
  currency: z.literal("USD").optional(),
  notes: z.array(z.string()).optional(),
});
const liveObject = z.strictObject({
  ...annotations,
  $schema: z.string().optional(),
  type: z.literal("object"),
  properties: z.record(z.string(), z.unknown()),
  required: z.array(z.string()).optional(),
  additionalProperties: z.boolean().optional(),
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
  // Some public listings use a scalar. Authenticated inspection must supply the full amount.
  const quote =
    !live && typeof p.amount === "number" ? { ...p, amount: { currency: p.currency, value: p.amount } } : p;
  const rate = simplePrice.safeParse(quote).data;
  const priceUsd = rate?.amount.value ?? null;
  const fixed = rate?.type === "PER_CALL";
  const method = text(r.method) || policy?.method;
  const input = record(r.input),
    slot = method === "GET" ? "queryParams" : "body",
    schema = record(input[slot]);
  const checked = live ? liveObject.safeParse(schema).data : undefined;
  const props = checked?.properties ?? record(schema.properties),
    required = checked
      ? (checked.required ?? [])
      : (z.array(z.string()).safeParse(schema.required).data ?? []);
  let incompatible = false;
  const fields: Field[] = live
    ? Object.entries(props).flatMap(([name, obj]) => {
        const reviewed = policy?.fields.find((v) => v.name === name);
        if (policy && !reviewed) return [];
        const f = reviewed ? readField(name, liveField.safeParse(obj).data) : fieldSchema.safeParse(obj).data;
        if (!f) {
          if (reviewed) incompatible = true;
          return [];
        }
        const field = {
          ...f,
          name,
          description: text(f.description),
          required: required.includes(name) || name === policy?.fields[0]?.name,
        };
        if (!reviewed) return [field];
        const effective = intersectParam(field, reviewed);
        if (!effective) incompatible = true;
        return effective ? [effective] : [];
      })
    : (policy?.fields.map((v, i) => ({ ...v, required: i === 0 })) ?? []);
  const supported =
    !!policy &&
    !incompatible &&
    fixed &&
    (!r.status || r.status === "active") &&
    (!live ||
      (r.method === policy.method &&
        !!checked &&
        fields.some((f) => f.name === policy.fields[0]?.name) &&
        required.every((k) => fields.some((f) => f.name === k)) &&
        Object.keys(input).every((k) => k === slot || (k === "bodyType" && input.bodyType === "json"))));
  const inspection = live ? inspectBilling.safeParse(r).data : undefined;
  const platformBillingConfirmed = !!inspection && fixed && !inspection.byok;
  const workspace = inspection?.byok;
  const limitations: string[] = [];
  if (workspace && supported) {
    limitations.push(
      "This workspace uses its own vendor key. The Monid price does not cap the vendor charge.",
      workspace.fallback
        ? "Monid may bill a fallback if the vendor rejects the workspace key."
        : "Paid fallback to Monid is disabled.",
    );
  } else if (!platformBillingConfirmed && supported) {
    limitations.push(
      "The listed rate covers Monid only. A workspace key may bill the upstream account separately.",
    );
  }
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
    providerName: text(r.providerDisplayName) || undefined,
    platformBillingConfirmed,
    biller: platformBillingConfirmed
      ? monidPlatformBiller
      : workspace
        ? provider + workspaceKeySuffix
        : uncertainBiller,
    method,
    priceUsd,
    unit: fixed ? "call" : rate?.type === "PER_RESULT" ? "result" : text(p.type) || "unknown",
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
// An omitted history is valid. A partial history can hide an upstream charge
// even when the last attempt clearly used Monid's key.
const vendorHistory = z
  .array(
    z.object({
      credentialSource: z.enum(["workspace", "platform"]),
      outcome: z.enum(["answered", "timed_out", "deadline", "stopped", "failed"]).optional(),
      httpStatus: z.number().int().min(100).max(599).optional(),
      code: z.string().optional(),
    }),
  )
  .max(2)
  .default([]);

function credentialEvidence(row: Record<string, unknown>) {
  const history = vendorHistory.safeParse(row.vendorCalls);
  const calls = history.data ?? [];
  const last = calls.at(-1)?.credentialSource;
  const source = row.credentialSource ?? last;
  // On a run, "platform" means a retry after using a workspace key. An
  // incomplete history cannot prove the workspace attempt was refused.
  const workspace =
    source === "workspace" ||
    source === "platform" ||
    row.vendorReportedCost != null ||
    row.byok != null ||
    calls.some((c) => c.credentialSource === "workspace") ||
    row.fallbackReason != null ||
    row.fallbackSkippedReason != null ||
    row.fallbackEstimate != null;
  const conflict =
    !history.success ||
    (calls.length === 2 && (calls[0]?.credentialSource !== "workspace" || last !== "platform")) ||
    (last != null && last !== source) ||
    (row.credentialSource !== undefined &&
      row.credentialSource !== "workspace" &&
      row.credentialSource !== "platform") ||
    (source === "platform" && (row.fallbackSkippedReason != null || row.vendorReportedCost != null));
  return { calls, source, workspace, conflict };
}

function succeeded(code: unknown) {
  return typeof code === "number" && code >= 200 && code < 300;
}

// Only these workspace refusals can explain a subsequent platform retry.
// Other answers, including server errors, may incur a separate vendor charge.
function fallbackRefusal(httpStatus: unknown, outcome?: string) {
  return (
    (outcome === undefined || outcome === "answered") &&
    typeof httpStatus === "number" &&
    [401, 402, 403, 429].includes(httpStatus)
  );
}

function workspaceMayCharge(
  row: Record<string, unknown>,
  biller: string,
  { calls, source, workspace }: ReturnType<typeof credentialEvidence>,
) {
  const attempt = calls.find((call) => call.credentialSource === "workspace");
  // After a retry the provider response describes the platform call only.
  const workspaceResponse =
    source === "workspace" || (source == null && (workspace || biller !== monidPlatformBiller));
  const provider = workspaceResponse ? record(row.providerResponse) : {};
  if (workspaceResponse && hasUsageEvidence(row)) return true;
  if (provider.httpStatus !== undefined && !fallbackRefusal(provider.httpStatus)) return true;

  // A selected key or an in-flight attempt alone can still end in a refusal.
  const status = attempt?.httpStatus ?? provider.httpStatus;
  const hasResult = status !== undefined || attempt?.outcome !== undefined || provider.error != null;
  return hasResult && !fallbackRefusal(status, attempt?.outcome);
}

// Monid applies maxCost to an estimate for usage pricing. Only a fixed
// per-call quote within the original hold guarantees the submitted ceiling.
function losesCeiling(biller: string, price: unknown, reserved: number) {
  // Workspace calls were already approved as uncapped and are accounted for separately.
  if (biller !== monidPlatformBiller) return false;
  const rate = simplePrice.safeParse(price).data;
  return rate?.type !== "PER_CALL" || micro(rate.amount.value) > reserved;
}

function pendingRun(
  row: Record<string, unknown>,
  entry: Endpoint,
  remoteId: string,
  prior: MonidEvidence & { reserved: number },
  evidence: ReturnType<typeof credentialEvidence>,
): Outcome {
  // A workspace key can invalidate the spending cap before any charge is final.
  // Omit the biller on a neutral poll so it cannot reset earlier evidence.
  const { source, workspace, conflict } = evidence;
  const charges = gatewayCharges(row, dollarValue);
  const vendor = row.vendorReportedCost === undefined ? 0 : dollarValue(row.vendorReportedCost);
  const vendorChargePossible = vendor !== 0;
  const pending: Outcome = {
    remoteId,
    status: "pending",
    actual: null,
    monidEvidence: {
      monidDispatchPossible: prior.monidDispatchPossible || hasDispatchEvidence(row, charges),
      monidCeilingLost: prior.monidCeilingLost || losesCeiling(entry.biller, row.price, prior.reserved),
      monidGatewayMax: Math.max(prior.monidGatewayMax, ...charges.map(pendingMicro)),
      monidVendorMax: Math.max(prior.monidVendorMax, pendingMicro(vendor)),
      monidWorkspaceMayCharge:
        prior.monidWorkspaceMayCharge ||
        vendorChargePossible ||
        conflict ||
        workspaceMayCharge(row, entry.biller, evidence),
    },
  };
  if (conflict || charges.includes(null)) pending.biller = uncertainBiller;
  else if (source === "workspace") pending.biller = entry.provider + workspaceKeySuffix;
  else if (workspace || vendorChargePossible) pending.biller = uncertainBiller;
  return pending;
}

function settlement(
  row: Record<string, unknown>,
  entry: Endpoint,
  prior: MonidEvidence,
  evidence: ReturnType<typeof credentialEvidence>,
  provider402 = false,
): Pick<Outcome, "actual" | "biller"> {
  const { provider } = entry;
  const charges = gatewayCharges(row);
  const gatewayCost = charges[0] ?? null;
  const { calls, source, workspace, conflict } = evidence;
  const uncertain = { actual: null, biller: uncertainBiller };
  if (conflict || charges.some((amount) => amount === null || amount !== gatewayCost)) return uncertain;
  // Never settle below an amount already reported, including implicit zeroes
  // from provider refusals and timeouts. The guardian can reconcile corrections.
  if (micro(gatewayCost ?? 0) < prior.monidGatewayMax) return uncertain;
  if (source === "workspace") {
    // The gateway can charge zero while the upstream account is charged independently.
    const vendorCost = usd(row.vendorReportedCost);
    if ((gatewayCost !== null && gatewayCost !== 0) || micro(vendorCost ?? 0) < prior.monidVendorMax)
      return uncertain;
    return { actual: vendorCost === null ? null : micro(vendorCost), biller: provider + workspaceKeySuffix };
  }
  if (prior.monidWorkspaceMayCharge) return uncertain;
  // The last key alone cannot rule out an earlier workspace charge. Require
  // the ordered refusal and retry before accepting a platform fallback.
  if (workspace || entry.biller !== monidPlatformBiller) {
    const [first, retry] = calls;
    if (
      calls.length !== 2 ||
      first?.credentialSource !== "workspace" ||
      !fallbackRefusal(first.httpStatus, first.outcome) ||
      retry?.credentialSource !== "platform"
    )
      return uncertain;
  }
  // A verified provider 402 carries no platform fee. Never infer a free workspace call.
  if (
    provider402 &&
    entry.biller === monidPlatformBiller &&
    !workspace &&
    !Object.hasOwn(row, "cost") &&
    !Object.hasOwn(row, "billing")
  )
    return { actual: 0, biller: monidPlatformBiller };
  if (gatewayCost === null) return { actual: null };
  return { actual: micro(gatewayCost), biller: workspace ? "Monid (fallback)" : monidPlatformBiller };
}

// Only these gateway errors prove that no run started. Providers can return the same
// HTTP statuses with a billable run receipt. A 409 can refer to a run in progress.
const gatewayError = z.strictObject({
  message: z.string(),
  hints: z.record(z.string(), z.unknown()).optional(),
});
const refusedBeforeRun = z.discriminatedUnion("code", [
  gatewayError.extend({
    code: z.literal(400),
    errorCode: z.enum(["MAX_COST_EXCEEDED", "VALIDATION_FAILED", "INVALID_JSON"]),
  }),
  gatewayError.extend({ code: z.literal(401), errorCode: z.literal("UNAUTHENTICATED") }),
  gatewayError.extend({ code: z.literal(402), errorCode: z.literal("WALLET_INSUFFICIENT_FUNDS") }),
  gatewayError.extend({ code: z.literal(403), errorCode: z.enum(["INSUFFICIENT_SCOPE", "FORBIDDEN"]) }),
  gatewayError.extend({ code: z.literal(404), errorCode: z.literal("NOT_FOUND") }),
  gatewayError.extend({
    code: z.literal(410),
    errorCode: z.literal("ENDPOINT_RETIRED"),
    deprecation: z.object({ target: z.string(), message: z.string() }).optional(),
  }),
  gatewayError.extend({ code: z.literal(429), errorCode: z.enum(["RATE_LIMITED", "SANDBOX_LIMIT_REACHED"]) }),
]);

// RunBlocked can identify the selected workspace credential even before vendor dispatch.
const blockedCredential = z.strictObject({
  credentialId: z.string().min(1),
  credentialVersion: z.number().int(),
});

function hasUsageEvidence(row: Record<string, unknown>) {
  return (
    row.output != null ||
    [row.billedUnits, row.resultCount, row.outputSizeBytes].some((value) => value !== undefined && value !== 0) ||
    (row.resources !== undefined && (!Array.isArray(row.resources) || row.resources.length > 0))
  );
}

// A block is free only if neither this receipt nor an earlier poll suggests
// a vendor attempt. A selected credential on its own is not an attempt.
function hasDispatchEvidence(row: Record<string, unknown>, charges = gatewayCharges(row)) {
  return (
    (row.vendorCalls !== undefined && (!Array.isArray(row.vendorCalls) || row.vendorCalls.length > 0)) ||
    row.credentialSource !== undefined ||
    (row.byok !== undefined && !blockedCredential.safeParse(row.byok).success) ||
    row.vendorReportedCost !== undefined ||
    row.fallbackReason !== undefined ||
    row.fallbackSkippedReason !== undefined ||
    row.fallbackEstimate !== undefined ||
    hasUsageEvidence(row) ||
    row.providerResponse != null ||
    charges.some((amount) => amount !== 0)
  );
}

export async function runMonid(
  e: Endpoint,
  key: string,
  input: Input,
  run: MonidEvidence & { id: string; remoteId: string | null; reserved: number },
): Promise<Outcome> {
  const { id: runId, remoteId: remote } = run;
  const path = e.nativeId.slice(e.provider.length + 1);
  // Keep the receipt and first output slice inside the HTTP and agent response limits.
  const output = query({ output: "slice", outputMaxBytes: "24576" });
  const { row, res } = remote
    ? await request("monid", "/v1/runs/" + id.parse(remote) + output, key)
    : await request(
        "monid",
        "/v1/run" + output,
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
  if (!remote && !res.ok && row.code === res.status && refusedBeforeRun.safeParse(row).success) {
    return { status: "failed", actual: 0 };
  }
  const remoteId = id.parse(row.runId);
  if (
    (remote && remote !== remoteId) ||
    (Object.hasOwn(row, "tag") && row.tag !== runId) ||
    row.provider !== e.provider ||
    row.endpoint !== path
  )
    throw new RequestError("Run identity changed.");
  const evidence = credentialEvidence(row);
  // A 202 is only an acknowledgement, even if the job already reports a terminal state.
  // Keep the reservation and retrieve the full receipt using the verified remote ID.
  if (res.status === 202) return pendingRun(row, e, remoteId, run, evidence);
  const status = typeof row.status === "string" ? row.status : "";
  if (status === "BLOCKED") {
    if (res.status !== 200 || run.monidDispatchPossible || hasDispatchEvidence(row))
      return { remoteId, status: "unknown", actual: null, biller: uncertainBiller };
    return { remoteId, status: "failed", actual: 0 };
  }
  // A timeout can still involve a paid vendor call.
  if (status === "TIMED_OUT" && (res.status === 408 || res.ok)) {
    if (gatewayCharges(row).some((v) => v !== 0))
      return { remoteId, status: "unknown", actual: null, biller: uncertainBiller };
    const timedOut = { ...row, cost: { currency: "USD", value: 0 } };
    return { remoteId, status: "failed", ...settlement(timedOut, e, run, evidence) };
  }
  // Use the same status for receipt validation and outcome classification.
  // Only the last attempt can speak for a retried call.
  const provider = record(row.providerResponse);
  const last = evidence.conflict ? undefined : evidence.calls.at(-1);
  const answered = last?.outcome == null || last.outcome === "answered";
  const resultCode = provider.httpStatus ?? (answered ? last?.httpStatus : undefined);
  // Provider 402 is relayed as 502. An unrelated gateway error cannot settle a reservation.
  const relayCode = resultCode === 402 ? 502 : resultCode;
  if (!res.ok && (status !== "COMPLETED" || relayCode !== res.status)) {
    throw new RequestError("Unverified Monid run receipt.", 502);
  }
  // A provider attempt can fail while the run is still in progress. Only
  // known terminal states carry a final charge and end polling.
  if (status !== "COMPLETED" && !["FAILED", "STOPPED", "CANCELLED", "CANCELED"].includes(status)) {
    return pendingRun(row, e, remoteId, run, evidence);
  }
  // Submission relays provider 402 as 502. Lookup returns a stored receipt under HTTP 200.
  const provider402 = status === "COMPLETED" && resultCode === 402 && res.status === (remote ? 200 : 502);
  const failed =
    status !== "COMPLETED" ||
    (resultCode != null ? !succeeded(resultCode) : provider.error != null || !answered);
  const bill = settlement(row, e, run, evidence, provider402);
  return {
    remoteId,
    status: failed ? "failed" : "ok",
    ...bill,
    ...(bill.actual === null && losesCeiling(e.biller, row.price, run.reserved)
      ? { monidEvidence: { monidCeilingLost: true } }
      : {}),
    data: row.output,
  };
}
export async function checkMonid(key: string) {
  const { row } = await request("monid", "/v1/wallet/balance", key);
  if (usd(row.balance) === null) throw new RequestError("Cannot confirm the Monid wallet.");
}
