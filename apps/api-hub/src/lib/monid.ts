import { z } from "@rome-os/app-runtime";
import type { Endpoint, Input, MonidEvidence, Outcome } from "./types.js";
import {
  dollars,
  id,
  modelInfo,
  money,
  makeRoute,
  micro,
  operation,
  record,
  RequestError,
  text,
  namesChange,
} from "./common.js";
import { distinct, malformed, objectFields, split } from "./contract.js";
import { request, query } from "./http.js";
import { endsResource, metersResources, monidResources, ownsResources, publicCard } from "./resources.js";
import { ongoingNote, paymentNote, unreadNote } from "./types.js";

export const monidPlatformBiller = "Monid";
export const workspaceKeySuffix = " (workspace key)";
const uncertainBiller = "Monid / workspace key";
// Usage pricing has no ceiling, so an amount above the estimate is not an overcharge.
export const monidMeteredBiller = "Monid (metered)";
export const platformKey = (biller: string) =>
  biller === monidPlatformBiller || biller === monidMeteredBiller;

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
// Ignores amounts beyond the largest one API Hub accepts anywhere. They cannot be real charges.
const highestReadable = (prior: number, amounts: (number | null)[]) =>
  Math.max(prior, ...amounts.map(pendingMicro).filter((amount) => amount <= 1000000000000));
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
// Only a plain per-call amount can cap spending. Extra pricing rules make any
// other quote an estimate, whatever its type says.
const simplePrice = z.strictObject({
  type: z.literal("PER_CALL"),
  amount: z.strictObject({
    currency: z.literal("USD"),
    value: dollars,
    unit: z.literal("DOLLAR").optional(),
  }),
  currency: z.literal("USD").optional(),
  notes: z.array(z.string()).optional(),
});
// Show the published rate for every other price type. A flat fee, tier or variant
// can add to it, so the result is never treated as fixed.
function quote(raw: unknown, depth = 0): { priceUsd: number | null; unit: string } {
  const p = record(raw);
  const amount = p.amount;
  const priceUsd = typeof amount === "number" ? (p.currency === "USD" ? money(amount) : null) : usd(amount);
  const kind = text(p.type);
  // A flat fee is charged on top. Showing the rate alone would understate the price.
  if (p.flatFee !== undefined) return { priceUsd: null, unit: "call" };
  if (kind === "PER_CALL") return { priceUsd, unit: "call" };
  if (kind === "PER_RESULT") return { priceUsd, unit: "result" };
  const every = record(p.per);
  if (typeof p.per === "number" && p.per > 0 && text(p.unit)) {
    const name = text(p.unit);
    return { priceUsd, unit: p.per === 1 ? name : p.per.toLocaleString("en-US") + " " + name + "s" };
  }
  if (typeof every.count === "number" && text(every.unit)) {
    const name = text(every.unit).toLowerCase();
    return { priceUsd, unit: every.count === 1 ? name : every.count + " " + name + "s" };
  }
  // Variants and tiers often differ from the default. Quote one rate only if they all agree.
  // Tiers without a default can add up, so they have no single rate at all.
  const list = (raw: unknown) => (Array.isArray(raw) ? raw.map((v) => record(v).price) : []);
  if (depth < 2 && (p.default !== undefined || !Array.isArray(p.tiers))) {
    const rates = [...(p.default === undefined ? [] : [p.default]), ...list(p.variants), ...list(p.tiers)];
    const [first, ...others] = rates.map((rate) => quote(rate, depth + 1));
    if (first && others.every((q) => q.priceUsd === first.priceUsd && q.unit === first.unit)) return first;
  }
  // An amount without a known unit is not the price of a call.
  return { priceUsd: null, unit: "call" };
}
export function monid(value: unknown, live = false): Endpoint {
  const r = record(value),
    provider = text(r.provider),
    path = text(r.endpoint);
  if (!/^[\w.-]+$/.test(provider) || !/^\/[^\s?#]+$/.test(path))
    throw new RequestError("Invalid Monid endpoint.");
  const nativeId = provider + ":" + path,
    p = record(r.price);
  // Some public listings use a scalar. Authenticated inspection must supply the full amount.
  const full =
    !live && typeof p.amount === "number" ? { ...p, amount: { currency: p.currency, value: p.amount } } : p;
  const fixed = simplePrice.safeParse(full).success;
  const rate = quote(full);
  const method = text(r.method).toUpperCase();
  const input = record(r.input);
  // Each slot is a JSON Schema object. Public listings omit them until inspection.
  const slots = [
    objectFields(input.pathParams, "path"),
    objectFields(input.queryParams, "query"),
    objectFields(input.body, "body"),
  ];
  const fields = live ? distinct(slots.flatMap((slot) => slot ?? [])) : [];
  const retired = !!text(r.status) && r.status !== "active";
  const unsupportedReason = retired
    ? ("retired" as const)
    : live && text(input.bodyType) === "multipart"
      ? ("files" as const)
      : // API Hub keeps only the first part of a large result, which would leave a broken file.
        /\b(?:returns?|outputs?)\b[^.;]*base64|\bas base64\b|\bbase64 output\b|\b(?:mp3|wav|png|jpe?g|pdf|mp4),? base64\b/i.test(
            [r.summary, r.displayDescription, r.description].map(text).join(". "),
          )
        ? ("output" as const)
        : live && (!method || malformed(r.input) || slots.includes(null))
          ? ("inputs" as const)
          : undefined;
  const inspection = live ? inspectBilling.safeParse(r).data : undefined;
  const platformBillingConfirmed = !!inspection && fixed && !inspection.byok;
  const workspace = inspection?.byok;
  const limitations: string[] = [];
  if (workspace) {
    limitations.push(
      "This workspace uses its own vendor key. The Monid price does not cap the vendor charge.",
      workspace.fallback
        ? "Monid may bill a fallback if the vendor rejects the workspace key."
        : "Paid fallback to Monid is disabled.",
    );
  } else if (!platformBillingConfirmed) {
    limitations.push(
      "The listed rate covers Monid only. A workspace key may bill the upstream account separately.",
    );
  }
  const deprecation = text(record(r.deprecation).message);
  if (deprecation) limitations.push(deprecation);
  return {
    ...modelInfo(text(r.displayName), path),
    upstreamPath: path,
    routeId: makeRoute("monid", nativeId),
    gateway: "monid",
    nativeId,
    operation: operation(path),
    name: text(r.displayName) || path,
    description:
      text(r.displayDescription) || text(r.description) || text(r.summary) || "No summary supplied by Monid.",
    provider,
    providerName: text(r.providerDisplayName) || text(r.providerName) || undefined,
    platformBillingConfirmed,
    biller: platformBillingConfirmed
      ? monidPlatformBiller
      : workspace
        ? provider + workspaceKeySuffix
        : inspection && !fixed
          ? monidMeteredBiller
          : uncertainBiller,
    method,
    ...rate,
    fixed,
    fields,
    detailed: live,
    // Monid publishes the HTTP method but not whether a POST changes anything.
    effect:
      method === "GET"
        ? namesChange(path)
          ? "unknown"
          : "read"
        : ["PUT", "PATCH", "DELETE"].includes(method)
          ? "write"
          : "unknown",
    supported: !unsupportedReason,
    unsupportedReason,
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
const unprovenNote = "Monid does not show that this is public, so it may read from your own account.";
const privateNote = "This works on data or resources in your own account.";
// A price that comes back every month or day, or something that renews by itself.
const recurring =
  /\$[\d.]+(?: ?\/ ?| (?:per|an?|each|every) )(?:\d+ )?(?:second|minute|hour|day|week|month|year)s?\b|\brenews\b|\brenewal bills\b/i;
export async function inspectMonid(e: Endpoint, key: string, fresh = true) {
  const { row } = await request("monid", "/v1/inspect", key, {
    provider: e.provider,
    endpoint: e.nativeId.slice(e.provider.length + 1),
  });
  const entry = monid(row, true);
  if (entry.routeId !== e.routeId) throw new RequestError("Monid contract changed.");
  const [resources, { open, about }] = await Promise.all([
    monidResources(fresh),
    publicCard(entry.provider, entry.nativeId.slice(entry.provider.length + 1)),
  ]);
  const owned = resources?.get(entry.nativeId);
  // Some reads are missing from Monid's resource list, but their texts say whose data it is.
  const texts = [entry.description, text(row.description), text(row.summary)].join(" ");
  if (
    !resources ||
    ownsResources(resources, entry.provider) ||
    /\b(?:you own|your|workspace)\b/i.test(texts)
  ) {
    entry.private = true;
    entry.limitations.push(privateNote);
  } else if (!open) {
    entry.private = true;
    entry.limitations.push(unprovenNote);
  }
  if (owned?.changes) entry.effect = "write";
  // Changing a setting can switch on paid use, such as inbound calls, even where Monid calls it a read.
  // Any other call that is no plain lookup can add to use that is billed, even if its rate is missing.
  const method = entry.method ?? "";
  const ongoing = !owned
    ? []
    : ["PUT", "PATCH"].includes(method)
      ? owned.kept
      : method === "POST"
        ? [...new Set([...owned.ongoing, ...owned.kept.filter((term) => term.used)])]
        : owned.ongoing;
  // Without the list, nothing rules out charges beyond the call price. Reads can be metered too.
  const unread = !resources;
  // Cancelling a booking or paying for one moves money that Monid does not charge itself.
  const pays =
    !open &&
    entry.effect !== "read" &&
    !/(?:preview|quote|status)$/.test(entry.nativeId) &&
    /\b(?:fees?|refund(?:s|ed)?|pay(?:s|ments?)?|paid|penalty|purchase|buy|tip|reimburse|escrows?|checkout|book(?:ed)?)\b/i.test(
      [entry.name, texts].join(" "),
    );
  // The list can miss a call that starts such charges again. Anything open to anyone cannot.
  // If the whole provider is missing, its description can still say that what it keeps is metered.
  const unlisted =
    !!resources &&
    !owned &&
    !open &&
    !endsResource(entry.nativeId) &&
    (metersResources(resources, entry.provider) ||
      /\bmetered usage\b|\bbilled for storage\b|\bbilled per (?:second|minute|hour) of\b|\brent a\b|\brenews monthly\b/i.test(
        about,
      ) ||
      recurring.test(about) ||
      // Whatever it makes can keep costing money, unless the call says that it does not.
      (/(?:^|[/_-])(?:create|provision|clone|register)(?:[/_-]|$)/i.test(entry.upstreamPath ?? "") &&
        !/\bfree to hold\b|\bno (?:rent|ongoing|recurring|further) (?:charges?|costs?|fees?)\b/i.test(
          texts,
        )));
  // Or miss the whole resource, or its rates. The call's own texts can still say that it keeps costing.
  // A plain lookup only mentions such charges.
  const metered =
    !open &&
    entry.method !== "GET" &&
    !endsResource(entry.nativeId) &&
    [row.summary, row.description, row.displayDescription].some(
      (said) =>
        typeof said === "string" &&
        (recurring.test(said) ||
          /\b(?:stateful|workspace|owned) resource\b|\bmeters? itself\b|\bbilled (?:by the \w+ resource|per (?:started )?(?:second|minute|hour|day|month))\b|\b(?:per|an?) (?:second|minute|hour|day|month)\b[^.]*\b(?:lifetime|alive|idle|renews?)\b|\brent a\b|\bbilled for storage\b|\bper GB per month\b|\busage is billed\b|\bkeep running between calls\b/i.test(
            said,
          )),
    );
  if (!ongoing.length && !unread && !pays && !unlisted && !metered)
    return { entry, schema: row.input, pricing: row.price };
  // The call price says nothing about what the resource costs afterwards.
  Object.assign(entry, {
    fixed: false,
    startingPrice: true,
    platformBillingConfirmed: false,
    biller: entry.biller === monidPlatformBiller ? monidMeteredBiller : entry.biller,
  });
  if (unread) entry.limitations.push(unreadNote);
  else if (ongoing.length || unlisted || metered) entry.limitations.push(ongoingNote);
  if (pays) entry.limitations.push(paymentNote);
  return { entry, schema: row.input, pricing: { price: row.price, ongoing: owned ? ongoing : null } };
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
  const workspaceResponse = source === "workspace" || (source == null && (workspace || !platformKey(biller)));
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
  return !rate || micro(rate.amount.value) > reserved;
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
      monidReportedMax: highestReadable(prior.monidReportedMax, [...charges, vendor]),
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
  if (workspace || !platformKey(entry.biller)) {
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
    platformKey(entry.biller) &&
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
    [row.billedUnits, row.resultCount, row.outputSizeBytes].some(
      (value) => value !== undefined && value !== 0,
    ) ||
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

function runInput(e: Endpoint, input: Input) {
  const { path, query: queryParams, body } = split(e.fields, input);
  const has = (slot: "path" | "query" | "body") => e.fields.some((f) => f.in === slot);
  return {
    ...(has("path") ? { pathParams: path } : {}),
    ...(has("query") ? { queryParams } : {}),
    ...(has("body") ? { body } : {}),
  };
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
          input: runInput(e, input),
          // Monid compares maxCost with its own estimate, which only a fixed price matches.
          ...(e.fixed ? { maxCost: e.priceUsd } : {}),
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
  // Without an accepted total, keep what this receipt reported, just as a pending one would.
  const reported = () => finalEvidence(row, e, run);
  if (status === "BLOCKED") {
    if (res.status !== 200 || run.monidDispatchPossible || hasDispatchEvidence(row))
      return {
        remoteId,
        status: "unknown",
        actual: null,
        biller: uncertainBiller,
        monidEvidence: reported(),
      };
    return { remoteId, status: "failed", actual: 0 };
  }
  // A timeout can still involve a paid vendor call.
  if (status === "TIMED_OUT" && (res.status === 408 || res.ok)) {
    if (gatewayCharges(row).some((v) => v !== 0))
      return {
        remoteId,
        status: "unknown",
        actual: null,
        biller: uncertainBiller,
        monidEvidence: reported(),
      };
    const timedOut = { ...row, cost: { currency: "USD", value: 0 } };
    const bill = settlement(timedOut, e, run, evidence);
    return {
      remoteId,
      status: "failed",
      ...bill,
      ...(bill.actual === null ? { monidEvidence: reported() } : {}),
    };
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
    ...(bill.actual === null ? { monidEvidence: reported() } : {}),
    data: withResources(row),
  };
}
// What the call started or ended. Its identifier is what later calls take, for example to stop a
// browser that is billed by the minute. The output can hide it, because it may be called sessionId.
const receiptResources = z
  .array(
    z.object({
      action: z.enum(["PROVISIONED", "PROVISION_FAILED", "RELEASED", "RELEASE_FAILED"]),
      resourceType: z.string().max(100),
      resourceId: z.string().min(1).max(300),
      identifier: z.string().min(1).max(300),
    }),
  )
  .min(1);
function withResources(row: Record<string, unknown>) {
  const resources = receiptResources.safeParse(row.resources).data;
  // First, so that a long output cannot cut it off.
  return resources ? { resources, output: row.output } : row.output;
}
function finalEvidence(row: Record<string, unknown>, e: Endpoint, run: MonidEvidence & { reserved: number }) {
  const vendor = row.vendorReportedCost === undefined ? 0 : dollarValue(row.vendorReportedCost);
  return {
    ...(losesCeiling(e.biller, row.price, run.reserved) ? { monidCeilingLost: true } : {}),
    monidGatewayMax: Math.max(run.monidGatewayMax, ...gatewayCharges(row, dollarValue).map(pendingMicro)),
    monidVendorMax: Math.max(run.monidVendorMax, pendingMicro(vendor)),
    monidReportedMax: highestReadable(run.monidReportedMax, [...gatewayCharges(row, dollarValue), vendor]),
  };
}
export async function checkMonid(key: string) {
  const { row } = await request("monid", "/v1/wallet/balance", key);
  if (usd(row.balance) === null) throw new RequestError("Cannot confirm the Monid wallet.");
}
// Free. This is what can still be spent, without the part held for running calls.
export async function monidBalance(key: string) {
  const { row } = await request("monid", "/v1/wallet/balance", key);
  const { currency, value } = record(row.balance);
  if (currency !== "USD" || typeof value !== "number")
    throw new RequestError("Cannot read the Monid wallet.");
  return Math.round(value * 1e6);
}
