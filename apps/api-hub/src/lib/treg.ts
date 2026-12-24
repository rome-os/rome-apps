import { z } from "@rome-os/app-runtime";
import type { Endpoint, Field, Input, Outcome } from "./types.js";
import {
  followUpNote,
  laterNote,
  overflowNote,
  feeNote,
  includedFeeNote,
  inputNote,
  priceNote,
  routeNote,
  tableNote,
  usageNote,
} from "./types.js";
import {
  blockRate,
  dollars,
  id,
  modelInfo,
  money,
  makeRoute,
  operation,
  record,
  RequestError,
  text,
  namesChange,
} from "./common.js";
import { distinct, malformed, readField, split } from "./contract.js";
import { RawBody, request, query, TooLarge, UpstreamError } from "./http.js";

// Even a per_call listing can settle by usage. Only these exact terms count as a
// plain per-call price. Everything else is shown as an estimate.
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
function discoveryRate(cost: Record<string, unknown>): Pick<Endpoint, "priceUsd" | "unit" | "startingPrice"> {
  const unit =
    text(cost.unit) ||
    (/^per_(?:call|success)$/.test(text(cost.type)) ? "call" : text(cost.type)) ||
    "unknown";
  if (
    cost.display_usd !== undefined ||
    cost.display_unit !== undefined ||
    record(cost.display).grouped === true
  ) {
    const label = text(cost.display_unit);
    return { priceUsd: label ? money(cost.display_usd) : null, unit: label || unit };
  }
  // A price table can be multiplied by a duration or a number of steps. Keep that unit.
  const multiplied = text(cost.rate_unit);
  if (cost.fallback !== undefined && multiplied) {
    const least = money(cost.rate_usd_min);
    return { priceUsd: least, unit: multiplied === "s" ? "second" : multiplied, startingPrice: true };
  }
  if (cost.fallback !== undefined) {
    // Here usd is the most a request can cost, which is no estimate. Quote the published minimum.
    const least = money(cost.usd_min);
    return { priceUsd: least, unit, ...(least !== cost.usd ? { startingPrice: true as const } : {}) };
  }
  const { usd, per } = cost;
  // Results are billed in started blocks, so even one costs a whole block.
  if (cost.type === "per_result" && typeof usd === "number" && Number.isSafeInteger(per) && Number(per) > 1) {
    const block = blockRate(usd, unit, [Number(per)]);
    // Only a block that is billed as soon as it is started is also the least that a request costs.
    if (block.priceUsd !== null)
      return /\bstarted\b/i.test(text(cost.note)) ? { ...block, unit: "started " + block.unit } : block;
  }
  const priceUsd = money(usd);
  // Keep sub-micro rates out of the ledger. Quote a whole block only when
  // it can be represented without rounding away any part of the rate.
  if (priceUsd !== null || typeof usd !== "number" || !(usd > 0) || !text(cost.unit))
    return { priceUsd, unit };
  const blocks = cost.type === "per_result" ? [1000, 1000000, 1000000000] : [];
  if (typeof per === "number" && Number.isSafeInteger(per) && per > 1) blocks.unshift(per);
  return blockRate(usd, unit, blocks);
}

// The lowest and highest rate of a price table. A row can be multiplied by an input, such as a duration.
function tableRange(cost: Record<string, unknown>) {
  if (!Array.isArray(cost.table)) return "";
  const inUsd = cost.currency === "USD" ? 1 : Number(cost.usd) / Number(record(cost.fallback).value);
  const rates: Record<string, number[]> = {};
  for (const row of cost.table.map(record)) {
    const usd = typeof row.value === "number" ? row.value * inUsd : NaN;
    if (!Number.isFinite(usd)) return "";
    (rates[text(row.times).split(".").at(-1)!] ??= []).push(usd);
  }
  const show = (usd: number) => "$" + Number(usd.toFixed(6));
  const ranges = Object.entries(rates).map(([times, all]) => {
    const [least, most] = [show(Math.min(...all)), show(Math.max(...all))];
    return (least === most ? least : least + " – " + most) + (times ? " × " + times : "");
  });
  // One plain rate is the price that is shown anyway.
  return ranges.length > 1 || /[–×]/.test(ranges[0] ?? "") ? ranges.join(", ") : "";
}

// Some tools declare an object and, beside it, its fields as "params.size". Put them where they belong.
function nested(body: Record<string, unknown>) {
  const children = Object.keys(body).filter((name) => {
    const parent = name.split(".")[0]!;
    return name.length > parent.length + 1 && record(body[parent]).type === "object";
  });
  if (!children.length) return body;
  const out = Object.fromEntries(Object.entries(body).filter(([name]) => !children.includes(name)));
  for (const name of children) {
    const parent = name.split(".")[0]!,
      child = name.slice(parent.length + 1);
    const { properties, required, example, ...own } = record(out[parent]);
    const spec = record(body[name]);
    const needed = [...(Array.isArray(own.requiredFields) ? own.requiredFields : [])];
    if (spec.required === true) needed.push(child);
    out[parent] = {
      ...own,
      required,
      requiredFields: needed,
      properties: { ...record(properties), [child]: spec },
      example: spec.example === undefined ? example : { ...record(example), [child]: spec.example },
    };
  }
  return out;
}

function listBody(body: Record<string, unknown>, example: unknown): Field {
  // A single published list is the body itself. Otherwise the inputs describe one item.
  const [only, ...others] = Object.values(body);
  const items = { type: "object", properties: body };
  const spec = !others.length && record(only).type === "array" ? record(only) : { type: "array", items };
  const field = readField("body", { ...spec, ...(example ? { example } : {}) }, "body", true);
  // Keep the outer type even if the full shape is too long to show.
  return { ...field, type: "json", whole: true, schema: field.schema ?? { type: "array" } };
}

// Until a receipt says otherwise, either account can pay.
const upstreamBiller = "treg / upstream key";
// `routing` lists the input combinations a routed tool accepts. Only a live inspection has it.
export function treg(value: unknown, routing?: unknown): Endpoint {
  const r = record(value),
    nativeId = text(r.id),
    provider = text(r.provider);
  if (!/^[\w-]+(?:\.[\w-]+)+$/.test(nativeId) || !nativeId.startsWith(provider + "."))
    throw new RequestError("Invalid treg tool.");
  const local = nativeId.slice(provider.length + 1),
    method = text(r.method).toUpperCase(),
    kind = text(r.kind);
  const cost = record(r.cost);
  // Direct per_call listings may omit the implicit single-call unit.
  const priceBasis = callRate.safeParse({ unit: "call", per: 1, ...cost }).data;
  // Routed tools publish 0 if their providers' prices were never summarized. That is not free.
  const unstated = cost.varies === true && !cost.usd;
  // Only the start of a background job is free here. What the job itself costs is not published.
  const launch =
    cost.type === "free" &&
    /\bitself\b[^.;]*\b(?:bills?|billed|charges?|costs?)\b|\b(?:starting|launching) (?:a|the) (?:run|job)\b/i.test(
      text(cost.note),
    );
  const rate =
    unstated || launch
      ? { priceUsd: null, unit: "call" }
      : priceBasis
        ? { priceUsd: money(cost.usd), unit: priceBasis.unit }
        : discoveryRate(cost);
  const fixed = priceBasis?.type === "per_call" && !priceBasis.varies;
  // With its own account full, treg can relay a call through another service at that service's price.
  const relayed = r.overflow_price_usd;
  const overflow = typeof relayed === "number" && relayed > (rate.priceUsd ?? 0) ? relayed : undefined;
  const input = record(r.input);
  // Each slot maps a name to its definition, including whether it is required.
  const slot = (raw: unknown, where: Field["in"]) =>
    Object.entries(record(raw)).map(([name, spec]) =>
      readField(name, spec, where, record(spec).required === true),
    );
  // Some tools publish one schema for the whole body instead of a map of inputs.
  const body = record(input.body),
    single = typeof body.type === "string",
    properties = record(body.properties);
  const required = Array.isArray(body.required) ? body.required : [];
  // Some tools take a list whose items have the published inputs. Only the example or the note
  // says so. The caller supplies that list as a whole.
  const example = record(r.test_request).body;
  const listed =
    Object.keys(body).length > 0 &&
    !single &&
    (Array.isArray(example) || /\bbody is a JSON array\b/i.test(text(input.note)));
  // Some only say in the note that the body is an object of the caller's own making.
  const free =
    input.body === undefined &&
    text(input.bodyType) === "json" &&
    /\b(?:whole|entire) (?:request )?body is\b/i.test(text(input.note));
  const shape = single ? body : nested(body);
  const bodyFields = free
    ? [{ ...readField("body", { type: "object", example }, "body", true), whole: true as const }]
    : listed
      ? [listBody(shape, example)]
      : !single
        ? slot(shape, "body")
        : body.type === "object" && Object.keys(properties).length
          ? slot(properties, "body").map((f) => (required.includes(f.name) ? { ...f, required: true } : f))
          : // Without named inputs, the caller supplies the body itself.
            [
              {
                ...readField("body", body, "body", body.required === true),
                type: "json",
                whole: true as const,
              },
            ];
  const encoding = text(input.queryArrayEncoding);
  const unknownEncoding = !!encoding && encoding !== "comma" && encoding !== "json";
  // Without items, a repeated or comma-separated list would vanish from the address.
  const address = (raw: unknown, where: "path" | "query") =>
    slot(raw, where).map((f) =>
      f.type === "json" && encoding !== "json" ? { ...f, nonEmpty: true as const } : f,
    );
  const path = address(input.pathParams, "path"),
    queryFields = address(input.queryParams, "query");
  // API Hub cannot keep a large inline file. If a tool can return a link instead, always ask for it.
  const offersLink = (f: Field) =>
    /^(?:response|output)_format$/.test(f.name) &&
    f.type === "string" &&
    (f.enum ? f.enum.includes("url") : [f.default, f.example].includes("url"));
  const linked = bodyFields.some(offersLink);
  // Some page tools return the text of a page, but a PDF as an encoded file.
  const encodesPdf = [r.summary, input.note, cost.note].some((note) =>
    /\bPDFs?\b[^.;]*\breturn(?:s|ed)?\b[^.;]*\bbase64\b/i.test(text(note)),
  );
  // Only text tables and JSON can be read back. Some tools list their formats only in the note.
  const unreadableFormat = /^(?:xlsx?|xml|rss|pdf|zip|parquet|avro)$/i;
  // With a link in the answer, the file itself is never read here.
  const answersLink =
    /\b(?:link|url)s? to\b/i.test(text(r.summary)) || /\{[^{}]*\burl\b[^{}]*\}/i.test(text(input.note));
  let onlyUnreadable = false;
  const readable = (f: Field): Field => {
    if (answersLink || f.type !== "string" || !/^(?:output_?)?format$/i.test(f.key ?? f.name)) return f;
    const listed = (f.description ?? "").split("|").map((part) => part.trim().split(/\s/)[0]!);
    const offered = f.enum ?? (listed.length > 1 ? listed : []);
    const kept = offered.filter((v) => !unreadableFormat.test(String(v)));
    if (offered.length && !kept.length) onlyUnreadable = true;
    if (!kept.length || kept.length === offered.length) return f;
    // An unreadable default has to be replaced, so the caller must choose.
    return { ...f, enum: kept, required: f.required || unreadableFormat.test(String(f.default ?? "")) };
  };
  // JSONP wraps the answer in a script, which cannot be read back. Without it, the answer is JSON.
  const plain = (f: Field) => f.required || !/\bjsonp\b/i.test(f.description ?? "");
  const fields = distinct([
    ...path,
    ...queryFields.filter(plain).map(readable),
    ...bodyFields
      .filter(plain)
      .map(readable)
      .map((f) => (offersLink(f) ? { ...f, enum: ["url"], required: f.required || f.default !== "url" } : f)),
  ]);
  if (encodesPdf)
    for (const f of fields) if (/^(?:urls?|links?)$/i.test(f.key ?? f.name) || f.whole) f.noPdf = true;
  // treg reads path values from the query string, so one name cannot carry two values.
  const ambiguous = path.some((p) => queryFields.some((q) => q.name === p.name));
  const unsendable = method === "GET" && bodyFields.length > 0;
  // treg fills some path values itself. With no inputs at all, nobody says who fills them.
  const unfilled = !fields.length && /\{[^}]+\}/.test(text(r.path));
  // Inputs that only a note describes cannot be asked for. Some notes say that there are none.
  const undescribed =
    !Object.keys(input).length ||
    (!free &&
      [input.pathParams, input.queryParams, input.body].every((slot) => slot === undefined) &&
      !!text(input.note) &&
      !/\bno (?:parameters?|inputs?|fields|body)\b/i.test(text(input.note)));
  // API Hub sends no custom headers, so a tool that needs one cannot run.
  const needsHeader = Object.values(record(input.headers)).some((h) => record(h).required === true);
  const unreadable = [r.input, input.pathParams, input.queryParams, input.body, input.headers].some(
    malformed,
  );
  // Routed tools mark interchangeable ways to name the subject, sometimes with an explanation.
  const named = fields
    .filter((f) => !f.required && /^identity(?:;|$)/.test(f.description ?? ""))
    .map((f) => f.name);
  // The routing contract also says which of them only work together.
  const known = (names: unknown): names is string[] =>
    Array.isArray(names) && names.length > 0 && names.every((name) => fields.some((f) => f.name === name));
  // An account can be connected in several ways, and some inputs are only for one of them.
  const spec = (f: Field) =>
    record(
      record(f.in === "path" ? input.pathParams : f.in === "query" ? input.queryParams : input.body)[
        f.key ?? f.name
      ],
    );
  const methodsOf = (f: Field) => {
    const { authorization_methods: methods } = spec(f);
    return f.required && Array.isArray(methods) ? methods.map(text).filter(Boolean) : [];
  };
  const byMethod: Record<string, string[]> = {};
  for (const f of fields) for (const method of methodsOf(f)) (byMethod[method] ??= []).push(f.name);
  const logins = Object.values(byMethod);
  const groups =
    Array.isArray(routing) && routing.length && routing.every(known)
      ? routing
      : logins.length > 1
        ? logins
        : named.map((n) => [n]);
  if (groups === logins) for (const f of fields) if (methodsOf(f).length) f.required = false;
  // Whatever every alternative needs is simply a required input.
  const always = (groups[0] ?? []).filter((name) => groups.every((group) => group.includes(name)));
  for (const f of fields) if (always.includes(f.name)) Object.assign(f, { required: true, nonEmpty: true });
  const identity = groups.some((group) => group.every((name) => always.includes(name)))
    ? undefined
    : groups.length
      ? groups.map((group) => (group.length === 1 ? group[0]! : group))
      : undefined;
  const bodyType = text(input.bodyType);
  // How an asynchronous tool delivers its result.
  const result = record(record(r.async).result);
  const segments = text(r.path).split("/");
  const unsupportedReason =
    text(r.status) || r.superseded_by
      ? ("retired" as const)
      : // Upload addresses need the file itself, whatever the published body says.
        bodyType === "multipart" || text(r.path).split("/")[1] === "upload"
        ? ("files" as const)
        : // Only the summary or the result note says that a tool answers with a file, or with one encoded inside JSON.
          // API Hub keeps the first part of a large result, which would leave a broken file.
          /\bbinary\b/i.test(text(r.summary)) ||
            // A continuous stream never ends, so its answer is never complete.
            segments.at(-1) === "stream" ||
            (segments.at(-3) === "stream" && segments.at(-2) === "lang") ||
            // Every format it offers is one that cannot be read back.
            onlyUnreadable ||
            // The price to confirm comes in a refusal, which API Hub does not pass on.
            JSON.stringify([input]).includes("requiresConfirmation") ||
            // It answers with an image. Tools that return a link to one say so.
            /^(?:retrieve|fetch|get|read|return)s?\b(?![^.]*\b(?:urls?|links?)\b)[^.]*\b(?:jpe?g|png|webp|gif)\b/i.test(
              text(r.summary),
            ) ||
            // It downloads the file itself, not a link to it or a table of results.
            /^(?:[\w.]+ — )?downloads?\b(?![^.]*\b(?:urls?|links?)\b)[^.]*\b(?:captions?|subtitles?|media|files?|images?|videos?|audio|jpe?g|png|webp|gif|pdf|mp[34]|zip)\b/i.test(
              text(r.summary),
            ) ||
            (!linked && /\breturns?\b[^.;]*\bbase64\b/i.test(text(r.summary))) ||
            /\binline\b|\bb64|\bbase64\b/i.test(text(result.ttl_note)) ||
            // API Hub never follows a redirect, because it could carry the key to another host.
            /\banswers (?:with )?an? 30[1278]\b|\bmust follow redirects\b/i.test(text(input.note))
          ? ("output" as const)
          : !method ||
              (bodyType && bodyType !== "json") ||
              unreadable ||
              needsHeader ||
              unknownEncoding ||
              ambiguous ||
              unsendable ||
              unfilled ||
              (method !== "GET" && undescribed)
            ? ("inputs" as const)
            : undefined;
  // treg labels every tool. Actions and account changes write. Data tools read, except that
  // some create or change records in the account. Their scope or name says so, but their kind does not.
  // An agent that is given a goal can also do more than read.
  const agent = /(?:^|[._-])agent(?:[._-]|$)/.test(nativeId) || /\bbrowser agent\b/i.test(text(r.summary));
  // Nor does a tool only read if it also passes on an answer or a reply.
  const answers = fields.some((f) => /^(?:answer|reply)(?:_|$)/i.test(f.key ?? f.name));
  // Or if it can save its results in the account or send them to another address.
  // The option can be nested, or named only in the note of the input that holds it.
  const forwards =
    /web_?hook|call_?back_?ur[il]|"save_?to|"notify|"mcp_?servers?"|"host_?(?:video|media|file|image|audio)s?"|(?:post|ping)back|\bpersists?\b|\bsaves? (?:the |your )?results?\b/i.test(
      JSON.stringify([input.pathParams, input.queryParams, input.body]),
    );
  // Or if it says that it adds to something that is already there.
  const extendsList = /\bappend(?:s|ed)?\b|\badds?\b[^.;]*\bto (?:an? |the |your )?existing\b/i.test(
    [r.summary, input.note].map(text).join(". "),
  );
  const changes =
    r.scope === "own_account" || agent || answers || forwards || extendsList || namesChange(nativeId);
  const effect =
    // An account tool can delete or restart something through a GET parameter.
    (kind === "data" && method === "POST" && changes) ||
    (kind === "routed" && method === "POST" && forwards) ||
    (method === "GET" && (kind === "account" || (kind !== "action" && (forwards || namesChange(nativeId)))))
      ? "unknown"
      : (kind !== "action" && method === "GET") ||
          (method === "POST" && (kind === "data" || kind === "routed"))
        ? "read"
        : kind === "action" || method !== "POST"
          ? "write"
          : "unknown";
  // Without a suffix on its ID, a routed tool runs in this variant.
  const route = text(record(r.route_default).note) || text(record(r.route_default).variant);
  // Some prices are only a first unit or a base case. The real one is settled after the call.
  const { settle, value: base, worst_case: worst, usd } = cost;
  const above = typeof worst === "number" && typeof base === "number" && base > 0 && worst > base;
  const usage = settle === "usage" || above;
  // Only a published worst case is a limit. A fallback is not what treg holds for these inputs.
  const most = above ? ", up to $" + Number((Number(usd) * (worst / base)).toFixed(6)) : "";
  // The price is a base that some inputs add to.
  const additive =
    (above && settle !== "usage") ||
    /\ba floor\b|\beach (?:\w+ )?(?:past|beyond|after|further|additional|extra)\b|\badds? \$?\d/i.test(
      text(cost.note),
    );
  // The note can state a higher amount for some answers or inputs.
  const higher = [
    ...text(cost.note).matchAll(/\$(\d+(?:\.\d+)?)|\b(\d+(?:\.\d+)?) (?:credits?|when|for|if)\b/gi),
  ].some(([, dollars, credits]) =>
    dollars
      ? Number(dollars) > Number(usd)
      : cost.currency === "credit" && !/^[2-5]\d\d$/.test(credits!) && Number(credits) > Number(base),
  );
  // The final charge comes with the answer, the price is unknown, or the note adds something to it.
  const open =
    !!text(cost.note) &&
    (cost.type !== "free" || launch) &&
    (rate.priceUsd === null ||
      cost.reported_charge !== undefined ||
      additive ||
      higher ||
      // Different inputs have different prices.
      cost.fallback !== undefined ||
      Array.isArray(cost.table) ||
      rate.startingPrice === true ||
      cost.display_suffix === "+" ||
      record(cost.display).variable === true ||
      /\bplus\b|\bup to (?:about )?\$|\ba floor\b|\balso (?:charge|cost|pay)s?\b|\bno cap\b|\btiered by\b|\bpay-per-event\b/i.test(
        text(cost.note),
      ));
  // Charged once per call on top of the rate, in the same currency.
  const fee =
    typeof cost.call_fee === "number" && Number(base) > 0 ? cost.call_fee * (Number(usd) / Number(base)) : 0;
  // A rate per row that is shown per call is an estimate for a usual page, with the fee in it.
  // With the same unit, a display price that covers both the rate and the fee holds it too.
  const covers =
    typeof cost.display_usd === "number" && cost.display_usd + 1e-9 >= Number(usd) + fee && Number(usd) > 0;
  const total = fee > 0 && rate.unit === "call" && (text(cost.unit) !== "call" || covers);
  const adds = /\badds? \$?\d|\bmore credits?\b|\bcharges? \$?\d/i;
  // Others replace the rate, sometimes with a lower one.
  const replaces =
    /\b(?:costs?|bills?|billed) (?:more|extra|\$?\d)|\bcost extra\b|\bdoubles?\b[^.;]*\bprice\b|\bcredits?\b[^.;]*\binstead of\b|\b(?:price|cost) (?:dial|tier)\b|\braises\b[^.;]*\bcharge\b|\bresumes?\b[^.;]*\b(?:checks|budget|billing|charges?)\b|(?<!\bno )\badditional charges?\b|\badditionally charged\b|\bbilled per\b|\bbills? an? (?:extra|additional)\b/i;
  // A list body is one input here, so read the notes of what its items hold.
  // The same goes for the fields of a nested object.
  const spread = listed || shape !== body;
  const inputs = (
    spread
      ? [...fields.filter((f) => !f.whole && (f.in !== "body" || listed)), ...slot(body, "body")]
      : fields
  ).map((f) => {
    const said = (f.description ?? "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Start at the sentence about the price. A long note can say much else before it.
    const sentences = said.split(/(?<=[.!?;])\s+(?=[A-Z])/);
    const first = sentences.findIndex((part) => adds.test(part) || replaces.test(part));
    return { name: f.name, about: first < 0 ? "" : sentences.slice(first).join(" ").slice(0, 200) };
  });
  const priced = inputs.filter(({ about }) => about);
  const dearer = priced.filter(({ about }) => adds.test(about));
  // A published maximum is never the least that a call costs.
  const maximum = record(cost.display).maximum === true;
  const prices = tableRange(cost);
  const capability = text(r.capability);
  const followUp = text(result.fetch);
  // An action that is priced per unit sells that unit. The reservation or the only required number
  // says how many.
  const numbers = fields.filter((f) => f.in === "body" && f.required && /^(?:integer|number)$/.test(f.type));
  const reserved = text(record(record(cost.reserve).rows).param);
  const counted =
    fields.find((f) => f.in === "body" && reserved === "body." + (f.key ?? f.name)) ??
    (!reserved && numbers.length === 1 ? numbers[0] : undefined);
  // A maximum rate, or a charge that the answer reports, only says what is held for that number.
  const purchase =
    record(cost.display).maximum !== true &&
    cost.reported_charge === undefined &&
    kind === "action" &&
    cost.type === "per_result" &&
    typeof usd === "number" &&
    usd > 0
      ? { usd, ...(counted ? { field: counted.name } : {}) }
      : undefined;
  const resultHeader = /\bin the ([a-z][\w-]*) response header\b/i.exec(text(input.note))?.[1];
  // A schedule that this creates or resumes is billed again whenever it runs.
  // So is something that keeps running or keeps its storage.
  const later =
    effect !== "read" &&
    /\b(?:ticks?|checks|renewals?|recurring|hourly|storage|(?:per|an?|each) (?:hour|day|week|month))\b/i.test(
      text(cost.note),
    ) &&
    /\b(?:pays?|billable|billed|charged|credits?|paid|costs?)\b|\$/i.test(text(cost.note));
  return {
    ...modelInfo(text(r.name), nativeId),
    upstreamPath: text(r.path),
    gateway: "treg",
    routeId: makeRoute("treg", nativeId),
    nativeId,
    operation: operation(capability || local),
    name: text(r.name) || nativeId,
    description: text(r.summary) || text(r.capability_description) || "No summary supplied by treg.",
    provider: r.kind === "routed" ? "dynamic" : provider,
    providerName: (r.kind !== "routed" && text(r.provider_display)) || undefined,
    biller: upstreamBiller,
    ...rate,
    ...(!total &&
    !maximum &&
    (overflow !== undefined ||
      route ||
      additive ||
      dearer.length > 0 ||
      cost.display_suffix === "+" ||
      record(cost.display).variable === true)
      ? { startingPrice: true as const }
      : {}),
    priceBasis,
    method,
    ...(encoding === "comma" || encoding === "json" ? { arrayEncoding: encoding } : {}),
    fixed,
    supported: !unsupportedReason,
    unsupportedReason,
    // Only an inspection returns the input combinations of a routed tool.
    detailed: kind !== "routed",
    effect,
    fields,
    identity,
    limitations: [
      usage
        ? (usageNote + most + ". " + text(cost.note)).trim()
        : (later ? laterNote : open ? priceNote : "") + text(cost.note),
      text(input.note),
      // treg refuses these on its own key before anything is charged.
      r.platform_blocked || r.platform_eligible === false
        ? "treg needs your own key for this provider. Add it in treg first."
        : "",
      kind === "routed"
        ? "treg may try multiple providers. Result fields depend on the selected provider."
        : "",
      overflow !== undefined
        ? overflowNote + "$" + overflow + " / " + (text(r.overflow_price_unit) || "call")
        : "",
      prices ? tableNote + prices : "",
      fee > 0 ? (total ? includedFeeNote : feeNote) + "$" + Number(fee.toFixed(6)) : "",
      ...priced.map(({ name, about }) => inputNote + name + " (" + about + ")"),
      route ? routeNote + route : "",
      followUp ? followUpNote + followUp : "",
      "A team key may bill the upstream account. Fallback can charge treg. The gateway cap covers treg only.",
    ].filter(Boolean),
    outputSummary: text(r.capability_description) || undefined,
    ...(followUp ? { followUp } : {}),
    ...(resultHeader ? { resultHeader } : {}),
    ...(purchase ? { purchase } : {}),
  };
}
export async function tregPage(q: string) {
  const { row } = await request(
    "treg",
    "/catalog/search" + query(q ? { q, limit: "25" } : { sort: "newest", limit: "75" }),
  );
  return { rows: z.array(z.unknown()).parse(row.results), cursor: null };
}
// A routed tool can use any provider in its plan, up to a cap. Leave out their performance figures.
function pricingOf(endpoint: Record<string, unknown>, routing: Record<string, unknown>) {
  const { overflow_price_usd: usd, overflow_price_unit: unit, overflow_via: via } = endpoint;
  const note = record(endpoint.input).note;
  const extra = {
    ...(usd == null ? {} : { overflow: { usd, unit, via } }),
    ...(endpoint.route_default == null ? {} : { route_default: endpoint.route_default }),
    // The entry keeps only the start of a long note, and the rest can state charges.
    ...(typeof note === "string" && note !== text(note) ? { input_note: note } : {}),
  };
  const cost = Object.keys(extra).length ? { ...record(endpoint.cost), ...extra } : endpoint.cost;
  if (!Array.isArray(routing.plan)) return cost;
  const offers = routing.plan
    .map(record)
    .map(({ endpoint_id, accepts, usd, cost }) => ({ endpoint_id, accepts, usd, cost }))
    .sort((a, b) => (String(a.endpoint_id) < String(b.endpoint_id) ? -1 : 1));
  return { cost, max_cost_usd: routing.max_cost_usd, offers };
}
export async function inspectTreg(e: Endpoint) {
  const { row } = await request("treg", "/catalog/endpoints/" + e.nativeId);
  const entry = treg(row.endpoint, record(record(row.routing).contract).identity);
  if (entry.routeId !== e.routeId) throw new RequestError("treg contract changed.");
  entry.detailed = true;
  return {
    entry,
    schema: record(row.endpoint).input,
    pricing: pricingOf(record(row.endpoint), record(row.routing)),
  };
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

// A check can cost money on a team's own key, so keep to the published interval, however long.
const longest = 30 * 86400;
const delay = (seconds: unknown) =>
  typeof seconds === "number" && seconds > 0 ? Math.min(Math.ceil(seconds), longest) : 10;
function interval(header: string | null) {
  try {
    return delay(record(JSON.parse(header ?? "")).interval);
  } catch {
    return delay(undefined);
  }
}

// Any other value is no statement that a failure was free.
const unbilled = (billed: unknown) => billed == null || billed === false;

// GET /tasks/{call_id} polls once and reads the provider's answer with the task's own
// descriptor, so every asynchronous tool reports the same states.
async function checkTask(e: Endpoint, key: string, remote: string): Promise<Outcome> {
  const { row } = await request("treg", "/tasks/" + id.parse(remote), key).catch((error: unknown) => {
    // The first answer named no task, so asking again can never settle it. What was held stays counted.
    if (error instanceof UpstreamError && error.said.includes('"task_not_pollable"'))
      return { row: { call_id: remote, state: "error" } as Record<string, unknown> };
    // Nor can a result that is too large to read, and every check can cost money.
    if (error instanceof TooLarge)
      return { row: { call_id: remote, state: "error" } as Record<string, unknown> };
    throw error;
  });
  const { cost_micro: micro } = record(row.response);
  const spent = typeof micro === "number" && Number.isSafeInteger(micro) && micro > 0 ? micro : 0;
  const pollCost = spent ? { pollCost: spent } : {};
  if (row.call_id !== remote) throw new RequestError("Unexpected task identity.");
  const error = record(row.error);
  if (row.state === "pending" || error.retryable === true)
    return {
      status: "pending",
      remoteId: remote,
      actual: null,
      retryAfter: delay(row.retry_after),
      ...pollCost,
    };
  if (row.state === "succeeded") {
    const data = Object.fromEntries(
      ["result", "result_url", "fetch", "ttl_note", "response"].flatMap((name) =>
        row[name] == null ? [] : [[name, row[name]]],
      ),
    );
    return { status: "ok", remoteId: remote, actual: null, data, ...pollCost };
  }
  const failed = row.state === "failed";
  // treg refunds its own reservation if a task fails, unless it says that the failure was billed.
  // An upstream key can still have been charged.
  const refunded = failed && unbilled(row.billed) && e.biller !== upstreamBiller;
  return {
    status: failed ? "failed" : "unknown",
    remoteId: remote,
    actual: refunded ? 0 : null,
    ...pollCost,
  };
}

// An asynchronous tool can also answer at once, without starting a task. treg reads the first answer
// with the task's own descriptor, without asking the provider. If it cannot be asked, the task is
// taken as pending, and polling settles it.
async function firstAnswer(key: string, remote: string, raw: string) {
  try {
    const { row } = await request("treg", "/tasks/" + remote, key, new RawBody(raw));
    return row.call_id === remote
      ? { state: text(row.state), unbilled: unbilled(row.billed), retryAfter: row.retry_after }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function runTreg(
  e: Endpoint,
  key: string,
  input: Input,
  runId: string,
  remote?: string,
): Promise<Outcome> {
  if (remote) return checkTask(e, key, remote);
  const parts = split(e.fields, input);
  // treg fills path placeholders from the query string.
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...parts.path, ...parts.query }))
    if (Array.isArray(v) && e.arrayEncoding !== "json") {
      const items = v.map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item)));
      if (e.arrayEncoding === "comma") qs.set(k, items.join(","));
      else for (const item of items) qs.append(k, item);
    } else qs.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  const empty = e.method === "GET" || (e.method === "DELETE" && !e.fields.some((f) => f.in === "body"));
  const { res, data, row, raw } = await request(
    "treg",
    "/call/" + e.nativeId + (qs.size ? "?" + qs : ""),
    key,
    empty ? undefined : parts.body,
    {
      "Idempotency-Key": runId,
      // An estimate is no ceiling. treg caps routed calls on its own.
      ...(e.fixed ? { "X-Treg-Route-Max-Cost": String(e.priceUsd) } : {}),
    },
    e.method,
  );
  function header(name: string) {
    const h = res.headers.get("X-Treg-" + name);
    return h && !h.includes(key) ? h : null;
  }
  const cost = header("Cost-Micro"),
    served = header("Served-By");
  const remoteId = id.safeParse(header("Call-Id")).data;
  // A direct tool can answer 202 itself. Only treg's own headers, or a routed 202, name a task.
  const submitted =
    res.headers.has("X-Treg-Async") ||
    (res.status === 202 && (res.headers.has("X-Treg-Reserved-Micro") || e.provider === "dynamic"));
  const first =
    res.ok && remoteId && raw && res.headers.has("X-Treg-Async")
      ? await firstAnswer(key, remoteId, raw)
      : undefined;
  const pending = submitted && !["succeeded", "failed", "error"].includes(first?.state ?? "");
  // On a pending job both headers state the amount treg holds, not a charge.
  const reservation = header("Reserved-Micro");
  const held = pending ? Number(reservation ?? cost) : submitted ? Number(reservation ?? 0) : 0;
  const failed =
    first?.state === "failed" ||
    res.headers.has("X-Treg-Upstream-Failed") ||
    header("Result-State") === "empty" ||
    record(row._treg).incomplete === true;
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
    !(submitted && reservation) &&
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
  const directRateLimit =
    e.provider !== "dynamic" && res.status === 429 && refusal === "provider_rate_limited";
  if (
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
  // Some tools name what they created only in a header. Without it, the outcome stays unknown.
  const named = e.resultHeader && data === null ? res.headers.get(e.resultHeader) : null;
  const receipt =
    named && named.length <= 500 && !named.includes(key) ? { [e.resultHeader!]: named } : undefined;
  // treg releases what it held for a task that failed at once, unless the failure is billed.
  const released = first?.state === "failed" && first.unbilled && held > 0;
  return {
    status:
      failed || !res.ok
        ? "failed"
        : pending
          ? remoteId
            ? "pending"
            : "unknown"
          : // A 204 has no body on purpose. Any other missing body could not be read.
            first?.state === "error" ||
              (data === null && !receipt && (res.status !== 204 || res.headers.has("X-Treg-Error")))
            ? "unknown"
            : "ok",
    actual: released ? 0 : charge,
    biller: fallback ? "treg (fallback)" : charge !== null || held > 0 ? "treg" : undefined,
    remoteId,
    provider: served && /^[\w.:-]{1,160}$/.test(served) ? served : undefined,
    ...(Number.isSafeInteger(held) && held > 0 ? { reserved: held } : {}),
    ...(pending
      ? {
          // A routed answer states the delay only when its first answer is read.
          retryAfter:
            typeof first?.retryAfter === "number"
              ? delay(first.retryAfter)
              : interval(res.headers.get("X-Treg-Async")),
        }
      : {}),
    data: receipt ?? data,
  };
}
export async function checkTreg(key: string) {
  const { row } = await request("treg", "/auth/me", key);
  if (!row.org_id) throw new RequestError("No active treg team.");
}
// Free. Any member of the team can read it.
export async function tregBalance(key: string) {
  const { row: me } = await request("treg", "/auth/me", key);
  const org = z.number().int().parse(me.org_id);
  const { row } = await request("treg", "/orgs/" + org + "/balance" + query({ limit: "1" }), key);
  return z.number().int().parse(row.balance_micro);
}
