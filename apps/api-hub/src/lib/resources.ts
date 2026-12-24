import { record, text } from "./common.js";
import { request } from "./http.js";

// Monid publishes which endpoints work on things an account owns, such as an inbox or a machine,
// and what those things keep costing after the call.
export type Owned = { changes: boolean; ongoing: unknown[] };
export type Resources = Map<string, Owned>;

export function readResources(items: unknown): Resources {
  const found: Resources = new Map();
  for (const item of Array.isArray(items) ? items.map(record) : []) {
    const pricing = record(item.pricing);
    const costs = !!pricing.rent || (Array.isArray(pricing.rateCard) && pricing.rateCard.length > 0);
    for (const raw of Array.isArray(item.endpoints) ? item.endpoints : []) {
      const endpoint = record(raw);
      const effects = Array.isArray(endpoint.effects) ? endpoint.effects : [];
      const key = text(item.provider) + ":" + text(endpoint.endpoint);
      const owned = found.get(key) ?? { changes: false, ongoing: [] };
      if (effects.some((effect) => effect !== "read")) owned.changes = true;
      // Creating something, or starting it again, can begin charges that no call price covers.
      // An update that is named as an end only lowers them.
      const ends = /\/(?:stop|pause|suspend|cancel|close|release|delete)(?:[-/]|$)/.test(
        text(endpoint.endpoint),
      );
      if (costs && (effects.includes("create") || (effects.includes("update") && !ends)))
        owned.ongoing.push({
          resource: text(item.displayName) || text(item.resource),
          rent: pricing.rent ?? null,
          rateCard: pricing.rateCard ?? [],
        });
      found.set(key, owned);
    }
  }
  return found;
}

// Reading one of these things can be missing from the list, while its siblings are on it.
export function sharesResource(resources: Resources, nativeId: string) {
  const group = (id: string) => id.split("/").slice(0, 2).join("/");
  return [...resources.keys()].some((id) => group(id) === group(nativeId));
}

let cached: { at: number; value: Resources } | undefined;
// Undefined when the list cannot be read. Nothing may run automatically then.
// Search can use a recent copy. Anything that leads to a submission needs the current rates.
export async function monidResources(fresh: boolean): Promise<Resources | undefined> {
  if (!fresh && cached && Date.now() - cached.at < 3600000) return cached.value;
  try {
    const { row } = await request("monid", "/public/v1/resources");
    if (!Array.isArray(row.items)) return undefined;
    cached = { at: Date.now(), value: readResources(row.items) };
    return cached.value;
  } catch {
    return undefined;
  }
}
