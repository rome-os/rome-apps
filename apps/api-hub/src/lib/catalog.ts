import { z, type DrizzleDb } from "@rome-os/app-runtime";
import { and, eq, lt, sql } from "drizzle-orm";
import { endpoints, sync } from "../db/schema.js";
import { account, credential } from "./accounts.js";
import { RequestError, message, publicInput } from "./common.js";
import { fal, falPage, falPrices, inspectFal } from "./fal.js";
import { monid, monidPage, inspectMonid } from "./monid.js";
import { treg, tregPage, inspectTreg } from "./treg.js";
import { gateways, type Gateway, type Endpoint } from "./types.js";
import { UpstreamError } from "./http.js";
import { isTask, words, related } from "./terms.js";
import { alternatives, correct, correctable } from "./expand.js";

const day = 86400000;
const adapters = {
  fal: { page: falPage, normalize: fal },
  treg: { page: tregPage, normalize: treg },
  monid: { page: monidPage, normalize: monid },
};
function primary(e: Endpoint) {
  return words([e.operation, e.model, e.version, e.nativeId, e.name, e.gateway, e.provider].join(" "));
}
export function upsert(db: DrizzleDb, entries: Endpoint[], now = Date.now()) {
  db.transaction(
    (tx) => {
      for (const entry of entries) {
        const { routeId, gateway } = entry;
        const old = tx.select().from(endpoints).where(eq(endpoints.routeId, routeId)).get();
        const same = old && JSON.stringify(old.entry) === JSON.stringify(entry);
        const { rowid } = tx
          .insert(endpoints)
          .values({ routeId, gateway, entry, updated: now })
          .onConflictDoUpdate({
            target: endpoints.routeId,
            set: same ? { updated: now } : { entry, updated: now },
          })
          .returning({ rowid: endpoints.rowid })
          .get();
        const terms = [...primary(entry), ...words(entry.description)].join(" ");
        // Compare what is stored. An update to this app can index the same listing differently.
        const indexed = tx.get<{ terms: string }>(
          sql`select terms from api_hub__search where rowid=${rowid}`,
        );
        if (indexed?.terms === terms) continue;
        tx.run(sql`delete from api_hub__search where rowid=${rowid}`);
        tx.run(sql`insert into api_hub__search(rowid,terms) values(${rowid},${terms})`);
      }
    },
    { behavior: "immediate" },
  );
}
export function current(db: DrizzleDb, routeId: string) {
  const entry = db.select().from(endpoints).where(eq(endpoints.routeId, routeId)).get()?.entry;
  if (!entry) throw new RequestError("Unknown route. Search the catalog first.", 404);
  if (account(db, entry.gateway)?.enabled === false) throw new RequestError("Connection disabled.");
  return entry;
}
export async function inspect(db: DrizzleDb, routeId: string, fresh = true) {
  const e = current(db, routeId);
  if (e.gateway === "treg") return inspectTreg(e);
  const key = credential(db, e.gateway);
  if (e.gateway === "fal") return inspectFal(e, key);
  if (!key) return { entry: e, schema: null, pricing: null };
  return inspectMonid(e, key, fresh);
}

async function load(db: DrizzleDb, gateway: Gateway, q = "", cursor?: string) {
  const { page, normalize } = adapters[gateway];
  const batch = await page(q, cursor);
  const entries: Endpoint[] = [];
  for (const row of batch.rows) {
    try {
      entries.push(normalize(row));
    } catch {
      /* Ignore malformed individual listings. */
    }
  }
  if (batch.rows.length && !entries.length) throw new RequestError("Unrecognized " + gateway + " catalog.");
  upsert(db, entries);
  return batch.cursor;
}
export function connections(db: DrizzleDb) {
  return gateways.map((gateway) => {
    const a = account(db, gateway);
    const meta = db.select().from(sync).where(eq(sync.gateway, gateway)).get();
    const count = db
      .select({ n: sql<number>`count(*)` })
      .from(endpoints)
      .where(eq(endpoints.gateway, gateway))
      .get()!.n;
    return {
      gateway,
      configured: !!a?.encrypted,
      enabled: a?.enabled ?? true,
      // Changes with every new or removed key. It says nothing about the key itself.
      revision: a?.revision,
      change: a?.change ?? null,
      updated: meta?.updated,
      error: meta?.error,
      count,
      busy: (meta?.lease ?? 0) > Date.now(),
    };
  });
}
// treg exposes a newest-first window without a paging cursor. Revisit old IDs in small batches.
async function revisitTreg(db: DrizzleDb, now: number) {
  const stale = db
    .select()
    .from(endpoints)
    .where(and(eq(endpoints.gateway, "treg"), lt(endpoints.updated, now - 7 * day)))
    .orderBy(endpoints.updated)
    .limit(5)
    .all();
  for (const { entry } of stale) {
    if (account(db, "treg")?.enabled === false) return;
    try {
      upsert(db, [(await inspectTreg(entry)).entry]);
    } catch (e) {
      // Skip invalid or renamed entries, but preserve the previous snapshot on outages.
      const unavailable =
        e instanceof UpstreamError
          ? [400, 404, 410, 422].includes(e.upstreamStatus)
          : e instanceof RequestError && e.status === 400;
      if (!unavailable) throw e;
      const warning = "Listing unavailable at last check.";
      upsert(db, [
        {
          ...entry,
          supported: false,
          unsupportedReason: "retired",
          limitations: [...new Set([...entry.limitations, warning])],
        },
      ]);
    }
  }
}
async function refresh(db: DrizzleDb, gateway: Gateway, force: boolean) {
  const now = Date.now(),
    key = eq(sync.gateway, gateway);
  if (account(db, gateway)?.enabled === false) return;
  db.insert(sync).values({ gateway }).onConflictDoNothing().run();
  const state = db
    .update(sync)
    .set({ lease: now + 300000 })
    .where(and(key, lt(sync.lease, now)))
    .returning()
    .get();
  if (!state) return;
  try {
    if (!force && state.updated && now - state.updated < 20 * 3600000) return;
    const weekly = !state.checkpoint || now - state.checkpoint >= 7 * day;
    let cursor = state.cursor ?? undefined;
    // Head first for recent additions. Resume the rotating scan independently.
    let head = cursor ? await load(db, gateway) : null;
    const start = Date.now();
    for (let i = 0; i < (gateway === "monid" ? 16 : gateway === "fal" ? 3 : 1); i++) {
      if (account(db, gateway)?.enabled === false) return;
      let next: string | null;
      try {
        next = await load(db, gateway, "", cursor);
      } catch (error) {
        // The same listing without the cursor just succeeded. Reset only on a
        // rejected page token, never on rate limits, outages or malformed JSON.
        if (!cursor || !(error instanceof UpstreamError) || ![400, 410, 422].includes(error.upstreamStatus))
          throw error;
        next = head;
        head = null;
      }
      db.update(sync)
        .set({ cursor: next === cursor ? null : next })
        .where(key)
        .run();
      if (!next || next === cursor || Date.now() - start > 22000) break;
      cursor = next;
    }
    if (gateway === "treg") await revisitTreg(db, now);
    if (weekly || force) {
      const queries =
        gateway === "treg"
          ? ["douyin video", "xiaohongshu", "youtube", "instagram", "reddit", "tiktok video"]
          : gateway === "monid"
            ? ["douyin video", "xiaohongshu", "reddit search"]
            : ["flux schnell", "seedance"];
      for (const q of queries) {
        if (account(db, gateway)?.enabled === false) return;
        await load(db, gateway, q);
      }
    }
    db.update(sync)
      .set({ updated: Date.now(), error: null, ...(weekly ? { checkpoint: now } : {}) })
      .where(key)
      .run();
  } catch (e) {
    db.update(sync)
      .set({ error: message(e) })
      .where(key)
      .run();
  } finally {
    db.update(sync).set({ lease: 0 }).where(key).run();
  }
}
export async function synchronize(db: DrizzleDb, only?: Gateway, force = false) {
  await Promise.all((only ? [only] : gateways).map((g) => refresh(db, g, force)));
  return connections(db);
}
export const searchSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .max(140)
    .describe(
      "Public task keywords, e.g. douyin.video.detail, XHS, FLUX. No private prompts or URLs. Leave empty to browse everything.",
    ),
  filters: z
    .strictObject({
      gateway: z.enum(gateways).optional(),
      provider: z.string().optional(),
      biller: z.string().optional(),
      model: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
  sort: z.enum(["default", "cheapest"]).default("default"),
  limit: z.number().int().min(1).max(15).default(5),
  offset: z.number().int().min(0).max(10000).default(0),
  details: z.boolean().default(true).describe("Read live inputs for connected platforms on this page."),
});
type Search = z.infer<typeof searchSchema>;
export type Candidate = Endpoint & {
  uses: number;
  exact: boolean;
  matches: number;
  // Words found as typed, not through a synonym.
  directHits: number;
  primaryHits: number;
  relatedPlatform?: string;
  availability: string;
  decisionHint: string;
  approvalReason?: string;
  reason: string;
};
function relevance(a: Candidate, b: Candidate) {
  return (
    Number(!!a.relatedPlatform) - Number(!!b.relatedPlatform) ||
    b.matches - a.matches ||
    Number(b.exact) - Number(a.exact) ||
    b.directHits - a.directHits ||
    b.primaryHits - a.primaryHits
  );
}
const ready = (a: Candidate) => (a.availability === "callable" ? 2 : a.supported ? 1 : 0);
const auto = (a: Candidate) => Number(a.decisionHint === "auto");
const compare = (a: Candidate, b: Candidate) => relevance(a, b) || ready(b) - ready(a);
const tie = (a: Candidate, b: Candidate) => auto(b) - auto(a) || b.uses - a.uses;
const cost = (a: Candidate, b: Candidate) => (a.priceUsd ?? Infinity) - (b.priceUsd ?? Infinity);
const stable = (a: Candidate, b: Candidate) => a.routeId.localeCompare(b.routeId);
// Sort equivalent offers in their own slots, preserving every other route's position.
// Including compare in the per-contract sort prevents a swap across relevance or availability.
function arrange(rows: Candidate[], sort: Search["sort"], found = rows) {
  const ranked = [...rows];
  // One gateway lists a path more than once when its inputs select different operations.
  const listing = (e: Candidate) => JSON.stringify([e.gateway, e.provider, e.method, e.upstreamPath]);
  const listings = new Map<string, Set<string>>();
  for (const e of found) listings.set(listing(e), (listings.get(listing(e)) ?? new Set()).add(e.nativeId));
  const slots = new Map<string, number[]>();
  ranked.forEach((row, index) => {
    // Several gateways can resell one provider's endpoint. The provider and its
    // own path identify it without comparing the gateways' descriptions.
    // Reading and deleting one resource share a path, so the method must be known too.
    if (!row.supported || row.priceUsd === null || row.startingPrice || !row.upstreamPath || !row.method)
      return;
    if (["dynamic", "unknown"].includes(row.provider)) return;
    if ((listings.get(listing(row))?.size ?? 0) > 1) return;
    // So does an input that allows a single value.
    const pinned = row.fields
      .filter((f) => f.required && f.enum?.length === 1)
      .map((f) => JSON.stringify([f.key ?? f.name, f.enum]))
      .sort();
    const contract = JSON.stringify([
      row.provider.toLowerCase(),
      row.method,
      row.upstreamPath,
      row.unit,
      pinned,
    ]);
    const indices = slots.get(contract) ?? [];
    indices.push(index);
    slots.set(contract, indices);
  });
  for (const indices of slots.values()) {
    if (indices.length < 2) continue;
    const offers = indices
      .map((i) => ranked[i]!)
      .sort(
        (a, b) =>
          compare(a, b) ||
          (sort === "cheapest" ? cost(a, b) || tie(a, b) : tie(a, b) || cost(a, b)) ||
          stable(a, b),
      );
    indices.forEach((slot, i) => {
      ranked[slot] = offers[i]!;
    });
  }
  return ranked;
}
// Candidates for that comparison, before their HTTP methods are known.
const resold = (e: Candidate) =>
  e.supported && e.upstreamPath && !["dynamic", "unknown"].includes(e.provider)
    ? JSON.stringify([e.provider.toLowerCase(), e.upstreamPath])
    : undefined;
export function rank(rows: Candidate[], sort: Search["sort"]) {
  // Interleave model variants only when the entire ranking priority ties.
  const priority = (a: Candidate, b: Candidate) => compare(a, b) || tie(a, b);
  const seen = new Map<string, number>();
  const sorted = [...rows].sort((a, b) => priority(a, b) || stable(a, b));
  const ranked = sorted
    .map((entry, i) => {
      if (i && priority(sorted[i - 1]!, entry)) seen.clear();
      const key = entry.model ? JSON.stringify([entry.model, entry.version, entry.gateway]) : entry.routeId;
      const position = seen.get(key) ?? 0;
      seen.set(key, position + 1);
      return { entry, position };
    })
    .sort((a, b) => priority(a.entry, b.entry) || a.position - b.position)
    .map((item) => item.entry);
  return arrange(ranked, sort);
}

const subjectNames = [
  "douyin",
  "tiktok",
  "instagram",
  "xiaohongshu",
  "youtube",
  "bilibili",
  "reddit",
  "twitter",
  "kuaishou",
  "seedance",
  "seedream",
];
// The catalog itself is the dictionary, so new services need no maintenance here.
function vocabulary(db: DrizzleDb) {
  const counts = new Map(subjectNames.map((name) => [name, 1]));
  for (const { terms } of db.all<{ terms: string }>(sql`select terms from api_hub__search`))
    for (const word of terms.split(" ")) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}
function filtered(f: Search["filters"]) {
  const conditions = Object.entries(f ?? {}).map(([k, v]) => {
    if (v === undefined) return sql.raw("");
    // The gateway is always a biller, even if a listing also names the caller's own key.
    if (k === "biller")
      return sql` and lower(${v}) in (lower(json_extract(e.entry,'$.biller')),lower(e.gateway))`;
    const match = sql`lower(json_extract(e.entry,${"$." + k}))=lower(${v})`;
    return sql` and ${match}`;
  });
  return sql`e.gateway not in (select gateway from api_hub__accounts where enabled=0) ${sql.join(conditions, sql.raw(""))}`;
}
const recentUses = () => sql`(select count(*) from api_hub__runs r where r.route_id=e.route_id
 and r.status='ok' and r.completed>=${Date.now() - 30 * day})`;
// Without search words, list the whole catalog: connected platforms first, then what is used most.
// Platforms take turns, so that one large catalog does not hide the others.
function browse(db: DrizzleDb, args: Search) {
  const where = filtered(args.filters);
  const total = db.get<{ n: number }>(sql`select count(*) as n from api_hub__endpoints e where ${where}`)!.n;
  const rows = db.all<{ entry: string; uses: number }>(sql`select e.entry,${recentUses()} as uses,
 exists(select 1 from api_hub__accounts a where a.gateway=e.gateway and a.encrypted is not null) as connected,
 json_extract(e.entry,'$.supported') as supported,
 row_number() over (partition by e.gateway,json_extract(e.entry,'$.supported') order by e.rowid) as turn
 from api_hub__endpoints e where ${where}
 order by supported desc,connected desc,uses desc,turn,e.route_id limit ${args.limit} offset ${args.offset}`);
  return { total, rows: rows.map(({ entry, uses }) => ({ entry: JSON.parse(entry) as Endpoint, uses })) };
}
function local(db: DrizzleDb, tokens: string[], args: Search) {
  const alternate = related(tokens);
  const literal = tokens.map((t) => '"' + t + '"*').join(" OR ");
  const wider = [
    ...(alternate ? ['"' + alternate + '"*'] : []),
    ...tokens.flatMap(alternatives).map((t) => '"' + t + '"'),
  ].join(" OR ");
  const lookup = (needle: string, limit: number, offset: number) =>
    db.all<{ entry: string; uses: number; updated: number }>(sql`select e.entry,e.updated,
 ${recentUses()} as uses
 from api_hub__search join api_hub__endpoints e on e.rowid=api_hub__search.rowid
 where api_hub__search match ${needle} and ${filtered(args.filters)}
 order by rank,e.route_id limit ${limit} offset ${offset}`);
  // A named platform limits the candidates before they are counted. Otherwise a large catalog
  // fills every place with other platforms, and all of them are dropped below.
  const subjects = tokens.filter((t) => subjectNames.includes(t));
  // The platform that was asked for fills the places first, and a related one only what is left.
  const asked = subjects.map((t) => '"' + t + '"').join(" OR ");
  // The index also holds descriptions, but only a route's own names say which platform it is for.
  type Scope = { needle: string; fits: (core: string[]) => boolean };
  const isAsked = (core: string[]) => subjects.some((t) => core.includes(t));
  const scopes: Scope[] = !subjects.length
    ? [{ needle: "", fits: () => true }]
    : [
        { needle: `(${asked})`, fits: isAsked },
        ...(alternate
          ? [
              {
                needle: `"${alternate}"`,
                fits: (core: string[]) => core.includes(alternate) && !isAsked(core),
              },
            ]
          : []),
      ];
  const typed = tokens.map((t) => '"' + t + '"*').join(" AND ");
  const every = tokens
    .map((t) => {
      const others = [...alternatives(t), ...(alternate && subjects.includes(t) ? [alternate] : [])];
      return "(" + ['"' + t + '"*', ...others.map((o) => '"' + o + '"')].join(" OR ") + ")";
    })
    .join(" AND ");
  // Beside a platform, the other words say what is wanted. The platform alone matches all its routes.
  const wanted = subjects.length ? tokens.filter((t) => !subjects.includes(t)) : [];
  const wantedTyped = wanted.map((t) => '"' + t + '"*').join(" OR ");
  const wantedAny = [
    ...wanted.map((t) => '"' + t + '"*'),
    ...wanted.flatMap(alternatives).map((t) => '"' + t + '"'),
  ].join(" OR ");
  // Each step only fills the places that the better ones leave free: every word as typed, every
  // word or a synonym, some of the words, and then only synonyms or a platform.
  const rows: { e: Endpoint; core: string[]; uses: number; updated: number }[] = [];
  const size = 501;
  for (const { needle: scope, fits } of scopes) {
    const better: string[] = [];
    for (const step of [typed, every, wantedTyped, wantedAny, literal, wider]) {
      if (!step || rows.length >= size) continue;
      const within = scope ? `(${step}) AND ${scope}` : step;
      const needle = better.length ? `(${within}) NOT (${better.map((b) => `(${b})`).join(" OR ")})` : within;
      better.push(step);
      // Routes that do not fit take no place, so read on until there are enough or no more.
      for (let offset = 0; rows.length < size; offset += size) {
        const batch = lookup(needle, size, offset);
        for (const { entry, uses, updated } of batch) {
          const e: Endpoint = JSON.parse(entry);
          const core = primary(e);
          if (rows.length < size && fits(core)) rows.push({ e, core, uses, updated });
        }
        if (batch.length < size) break;
      }
    }
  }
  const limited = rows.length > 500;
  const items = rows.slice(0, 500).map(({ e, core, uses, updated }) => {
    const all = [...core, ...words(e.description)];
    const direct = (set: string[], t: string) => set.some((w) => w.startsWith(t));
    // A synonym finds a route. The words actually typed still rank it first.
    const matches = tokens.filter(
      (t) => direct(all, t) || alternatives(t).some((other) => all.includes(other)),
    ).length;
    const directHits = tokens.filter((t) => direct(all, t)).length;
    const primaryHits = tokens.filter((t) => direct(core, t)).length;
    const relatedPlatform =
      alternate && core.includes(alternate) && !core.includes(alternate === "tiktok" ? "douyin" : "tiktok")
        ? alternate
        : undefined;
    return { entry: e, uses, updated, primaryHits, matches, directHits, relatedPlatform };
  });
  return { items, limited };
}
// Public words that may be sent to a catalog. They are known, so they are never treated as typos.
const lookupWord =
  /^(douyin|tiktok|xiaohongshu|bilibili|youtube|twitter|reddit|instagram|google|kuaishou|flux|schnell|seedance|seedream|music|whisper|image|video|text|audio|transcription|search|profile|posts|comments|detail|note|transcript|stats|[0-9]{1,2})$/;
const synonymLookups = new WeakMap<DrizzleDb, Map<string, number>>();
function askedBefore(db: DrizzleDb) {
  const asked = synonymLookups.get(db) ?? new Map<string, number>();
  synonymLookups.set(db, asked);
  return asked;
}
export type Decision = (e: Endpoint) => Pick<Candidate, "availability" | "decisionHint" | "approvalReason">;
export async function search(db: DrizzleDb, args: Search, decision: Decision) {
  publicInput(args.query);
  if (/https?:\/\/|@/i.test(args.query))
    throw new RequestError("Search by topic, without private links or addresses.");
  const typed = words(args.query).slice(0, 12);
  const browsing = !args.query;
  if (!typed.length && !browsing) throw new RequestError("Enter search terms.");
  function effective() {
    // Reading every indexed word is slow, so do it only for a word that nothing starts with.
    const unknown = (word: string) =>
      correctable(word) &&
      !lookupWord.test(word) &&
      !isTask(word) &&
      !db.get(sql`select 1 from api_hub__search where api_hub__search match ${'"' + word + '"*'} limit 1`);
    let dictionary: Map<string, number> | undefined;
    const fixed = typed.map((word) =>
      unknown(word) ? correct(word, (dictionary ??= vocabulary(db))) : word,
    );
    // A corrected word can show that the word before it abbreviates a platform.
    return fixed.join(" ") === typed.join(" ") ? typed : words(fixed.join(" "));
  }
  let tokens = effective();
  let rows = browsing ? { items: [], limited: false } : local(db, tokens, args);
  const issues: string[] = [];
  // Only known public subject names can leave the instance, never raw user text.
  const known = tokens.filter((t) => lookupWord.test(t));
  // If nothing recent from a platform matches, a word that is not one of them is looked up there through
  // a synonym that is.
  const lookups = (g: Gateway) => {
    const fresh = (r: { matches: number; updated: number }) =>
      r.matches === tokens.length && Date.now() - r.updated < day;
    if (rows.items.some((r) => r.entry.gateway === g && fresh(r))) return known;
    const synonym = (t: string) => alternatives(t).find((s) => lookupWord.test(s)) ?? [];
    return [...new Set(tokens.flatMap((t) => (lookupWord.test(t) ? t : synonym(t))))];
  };
  let loaded = false;
  if (!args.offset) {
    await Promise.all(
      gateways.map(async (g) => {
        const subjects = lookups(g);
        if (!subjects.length) return;
        if (
          g === "fal" &&
          subjects.some((t) =>
            /^(douyin|tiktok|xiaohongshu|instagram|youtube|bilibili|reddit|twitter|kuaishou)$/.test(t),
          )
        )
          return;
        if ((args.filters?.gateway && g !== args.filters.gateway) || account(db, g)?.enabled === false)
          return;
        if (
          // A synonym hit does not show that the words typed were ever looked up.
          rows.items.some(
            (r) => r.entry.gateway === g && r.directHits === tokens.length && Date.now() - r.updated < day,
          )
        )
          return;
        const family = subjects.find((s) => /^(seedance|seedream|whisper)$/.test(s));
        const q = family ?? subjects.slice(0, 3).join(" ");
        const viaSynonym = subjects.length > known.length;
        // A synonym that found nothing would be looked up on every search. A failed lookup is not
        // remembered, so a platform is asked again as soon as it recovers.
        const asked = askedBefore(db);
        const ask = async (q: string) => {
          if (viaSynonym && Date.now() - (asked.get(g + ":" + q) ?? 0) < day) return;
          await load(db, g, q);
          loaded = true;
          if (viaSynonym) asked.set(g + ":" + q, Date.now());
        };
        try {
          await ask(q);
          // The synonym can also narrow the lookup too far. Then ask with the known words alone.
          if (viaSynonym && known.length && !family) {
            const found = local(db, tokens, args).items.some(
              (r) => r.entry.gateway === g && r.matches === tokens.length,
            );
            if (!found) await ask(known.slice(0, 3).join(" "));
          }
        } catch {
          issues.push(g);
        }
      }),
    );
  }
  if (loaded) {
    // New listings can add words. Later pages read them too, so this page must agree.
    tokens = effective();
    rows = local(db, tokens, args);
  }
  const corrected = tokens.join(" ") !== typed.join(" ") ? tokens.join(" ") : undefined;
  function candidate(
    r: Pick<Candidate, "matches" | "directHits" | "primaryHits" | "uses" | "relatedPlatform">,
    e: Endpoint,
  ): Candidate {
    const hint = decision(e);
    return {
      ...e,
      ...hint,
      exact: [e.operation, ...(e.model ? [[e.model, e.version].filter(Boolean).join(" ")] : [])].some(
        (label) => words(label).join(" ") === tokens.join(" "),
      ),
      matches: r.matches,
      directHits: r.directHits,
      primaryHits: r.primaryHits,
      uses: r.uses,
      relatedPlatform: r.relatedPlatform,
      reason: [
        r.matches + "/" + tokens.length + " keywords",
        hint.availability,
        r.uses + " successful calls in 30 days",
        r.relatedPlatform ? "Related platform" : "",
      ]
        .filter(Boolean)
        .join(" · "),
    };
  }
  const items = rows.items.map((r) => candidate(r, r.entry)).sort(relevance);
  // Rank on the catalog alone, so page size cannot change the order.
  const all = browsing ? browse(db, args) : undefined;
  let results = all
    ? all.rows.map(({ entry, uses }) => candidate({ matches: 0, directHits: 0, primaryHits: 0, uses }, entry))
    : rank(items, args.sort).slice(args.offset, args.offset + args.limit);
  const offers = results.map(resold);
  // Read the live contract and account price of the visible page only.
  async function enrich(e: Candidate) {
    const key = account(db, e.gateway)?.encrypted;
    // A treg listing leaves out terms that only its own page has, such as an overflow price.
    if ((e.detailed && !(e.gateway === "treg" && args.details)) || !e.supported || !key) return e;
    // Public Monid listings never confirm who bills. Under a budget limit they all look
    // blocked, so check those even when the caller skips details.
    // Nor do they name the HTTP method, which a price comparison on this page needs.
    const offer = args.sort === "cheapest" ? resold(e) : undefined;
    const compared = !!offer && offers.indexOf(offer) !== offers.lastIndexOf(offer);
    if (!args.details && !(e.gateway === "monid" && (compared || e.availability === "blocked"))) return e;
    try {
      // fal rates for the page are fetched together below.
      const live = (
        e.gateway === "fal"
          ? await inspectFal(e, credential(db, "fal"), false)
          : await inspect(db, e.routeId, false)
      ).entry;
      return { ...candidate(e, live), exact: e.exact };
    } catch {
      issues.push(e.gateway + " detail");
      return e;
    }
  }
  for (let i = 0; i < results.length; i += 5)
    results.splice(i, 5, ...(await Promise.all(results.slice(i, i + 5).map(enrich))));
  if (args.sort === "cheapest") results = arrange(results, args.sort, browsing ? results : items);
  // Account rates affect neither eligibility nor rank. Quote just the
  // visible page in one request, without storing account prices in the index.
  const models = results.filter((e) => e.gateway === "fal" && e.priceUsd === null);
  if (models.length) {
    try {
      const key = credential(db, "fal");
      if (key) {
        const prices = await falPrices(
          models.map((e) => e.nativeId),
          key,
        );
        for (const e of models) Object.assign(e, prices.get(e.nativeId)?.quote);
      }
    } catch {
      issues.push("fal pricing");
    }
  }
  const total = all?.total ?? items.length,
    next = args.offset + args.limit;
  return {
    // Nested shapes can be large. Inspect returns them in full.
    results: results.map((e) => ({ ...e, fields: e.fields.map(({ schema: _schema, ...f }) => f) })),
    corrected,
    total,
    nextOffset: total > next ? next : null,
    issues: [...new Set(issues)],
    limited: rows.limited,
  };
}
