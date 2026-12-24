import { record, text } from "./common.js";
import { request } from "./http.js";

// Monid publishes which endpoints work on things an account owns, such as an inbox or a machine,
// and what those things keep costing after the call.
type Term = { priced: boolean; used: boolean; [term: string]: unknown };
// `ongoing` are the charges that a call can start or add to. `kept` are those of the thing itself.
export type Owned = { changes: boolean; ongoing: Term[]; kept: Term[] };
export type Resources = Map<string, Owned>;

// A call that is named as an end only lowers what a thing keeps costing.
export const endsResource = (path: string) =>
  /\/(?:stop|pause|suspend|cancel|close|release|delete)(?:[-/]|$)/.test(path);

const known: unknown[] = ["create", "read", "update", "delete"];
// Undefined if any record is incomplete. A missing price must not look like a free resource.
export function readResources(items: unknown): Resources | undefined {
  // Monid always has some. An empty answer says nothing about what a call can cost.
  if (!Array.isArray(items) || !items.length) return undefined;
  const found: Resources = new Map();
  for (const item of items.map(record)) {
    const pricing = record(item.pricing);
    if (pricing.rent === undefined || !Array.isArray(pricing.rateCard) || !Array.isArray(item.endpoints))
      return undefined;
    const metered = pricing.rateCard.length > 0;
    const priced = !!pricing.rent || metered;
    // Rates can be missing by mistake. Only the resource's own text shows that keeping it is free.
    const costs = priced || !/\bfree to hold\b|\bfree,|\bcosts nothing\b/i.test(text(item.summary));
    // Its text can also say that use is billed, so reading from it can cost something.
    const saysUsed = costs && /\b(?:billed|metered|usage)\b/i.test(text(item.summary));
    const used = metered || (saysUsed && !priced);
    // Without the call that starts them, these prices would be lost. Free resources can leave it out.
    const starts = (raw: unknown) => {
      const { effects } = record(raw);
      return Array.isArray(effects) && effects.includes("create");
    };
    if (priced && !item.endpoints.some(starts)) return undefined;
    for (const raw of item.endpoints) {
      const endpoint = record(raw);
      const { effects } = endpoint;
      if (!Array.isArray(effects) || !effects.length || !effects.every((effect) => known.includes(effect)))
        return undefined;
      const provider = text(item.provider),
        path = text(endpoint.endpoint);
      // Without both names, these rates could not be found again for the call they belong to.
      if (!provider || !path) return undefined;
      const key = provider + ":" + path;
      const owned = found.get(key) ?? { changes: false, ongoing: [], kept: [] };
      if (effects.some((effect) => effect !== "read")) owned.changes = true;
      // Creating something, or starting it again, can begin charges that no call price covers.
      // Reading from something metered can add to its usage.
      // An update that is named as an end only lowers them.
      const ends = endsResource(path);
      const term = {
        priced,
        // Its text says that use is billed, whether or not a rate is listed.
        used: metered || saysUsed,
        resource: text(item.displayName) || text(item.resource),
        // Some charges, such as inbound calls, are published only here.
        summary: text(item.summary),
        rent: pricing.rent ?? null,
        rateCard: pricing.rateCard,
        // Whether the price of the creating call already covers the first period.
        firstPeriodChargedAtCreation: pricing.firstPeriodChargedAtCreation ?? null,
      };
      if (costs && !ends) owned.kept.push(term);
      if (
        costs &&
        (effects.includes("create") ||
          (!ends && (effects.includes("update") || (used && effects.includes("read")))))
      )
        owned.ongoing.push(term);
      found.set(key, owned);
    }
  }
  return found;
}

// The list leaves out some reads of these things, and Monid never states that a read is public.
// So every endpoint of a provider that keeps something for an account counts as private.
export const ownsResources = (resources: Resources, provider: string) =>
  [...resources.keys()].some((id) => id.startsWith(provider + ":"));

// Whether one of those things has a published rent or rate.
export const metersResources = (resources: Resources, provider: string) =>
  [...resources].some(
    ([id, { ongoing }]) => id.startsWith(provider + ":") && ongoing.some((term) => term.priced),
  );

let cached: { at: number; value: Resources } | undefined;
// Undefined when the list cannot be read. Nothing may run automatically then.
// Search can use a recent copy. Anything that leads to a submission needs the current rates.
export async function monidResources(fresh: boolean): Promise<Resources | undefined> {
  if (!fresh && cached && Date.now() - cached.at < 3600000) return cached.value;
  try {
    const { row } = await request("monid", "/public/v1/resources");
    const value = readResources(row.items);
    if (value) cached = { at: Date.now(), value };
    return value;
  } catch {
    return undefined;
  }
}

const unknownCard = { open: false, about: "" };
// `open` is whether the public catalog lets anyone pay for this call without an account. Monid withholds that
// from anything tied to a workspace, so it is the one published sign that a read is public.
// `about` is what Monid says of the provider, which can include how its resources are billed.
export async function publicCard(provider: string, path: string) {
  try {
    const { row } = await request(
      "monid",
      "/public/v1/providers/" + encodeURIComponent(provider) + "/endpoints/" + encodeURIComponent(path),
    );
    if (row.provider !== provider || row.endpoint !== path) return unknownCard;
    return {
      open: Array.isArray(row.supportedX402Networks) && row.supportedX402Networks.length > 0,
      about: typeof row.providerDisplayDescription === "string" ? row.providerDisplayDescription : "",
    };
  } catch {
    return unknownCard;
  }
}
