import { createHash } from "node:crypto";
import { z } from "@rome-os/app-runtime";
import type { Gateway } from "./types.js";

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function message(error: unknown) {
  return error instanceof RequestError
    ? error.message
    : "Unexpected error. Check call history before retrying.";
}

export function publicInput(raw: string) {
  if (
    /bearer\s+|(?:^|[?&;\s])(?:cookie|password|authorization|(?:api[_-]?key)|(?:access[_-]?)?token|session(?:id)?|signature|secret)\s*[:=]|monid_(live|test)_|treg_[a-z0-9]{12,}/i.test(
      raw,
    )
  ) {
    throw new RequestError("Credentials are not accepted in queries or parameters.");
  }
}

// Prompts and messages can mention a secret or a session. Refuse only what looks like a
// credential itself: a labelled value, long and with a digit, or a known key format.
export function callInput(raw: string) {
  const labelled =
    /(?:bearer\s+|(?:^|[?&;\s])(?:cookie|password|authorization|api[_-]?key|(?:access[_-]?)?token|session(?:id)?|signature|secret)\s*[:=]\s*)(?!https?:)(?=\S*\d)[\w.~+\/=%-]{12,}/i;
  if (labelled.test(raw) || /monid_(live|test)_|treg_[a-z0-9]{12,}/i.test(raw))
    throw new RequestError("Credentials are not accepted in queries or parameters.");
}

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
export const dollars = z
  .number()
  .min(0)
  .max(1000000)
  .refine((n) => Number(n.toFixed(6)) === n);
export function micro(usd: number) {
  if (!dollars.safeParse(usd).success)
    throw new RequestError("Invalid amount. Use USD with at most six decimals.");
  return Math.round(usd * 1e6);
}
export const money = (value: unknown) => (dollars.safeParse(value).success ? (value as number) : null);
// Quotes a rate below one microdollar for a whole block of units, and only if that is exact.
export function blockRate(usd: number, unit: string, blocks: number[]) {
  for (const block of blocks) {
    const total = usd * block;
    const amount = Number(total.toFixed(6));
    if (amount > 0 && Math.abs(total - amount) <= total * Number.EPSILON && money(amount) !== null) {
      const plural = unit.endsWith("s") ? unit : unit + "s";
      return { priceUsd: amount, unit: block.toLocaleString("en-US") + " " + plural };
    }
  }
  return { priceUsd: null, unit };
}
// Whether a rate is quoted for so many units that only its size makes it readable: "10,000 characters".
export const quotesBulk = (unit: string) => /^(?:\d[\d,]{3,}|\d+ ?[km])\s/i.test(unit);
// Verbs in a published name that say a call changes something, whatever its HTTP method.
export const namesChange = (name: string) =>
  /(?:^|[./_-])(?:create|update|upsert|delete|remove|add|send|register)(?:[./_-]|$)/i.test(name);
export const makeRoute = (gateway: Gateway, nativeId: string) => gateway + ":" + nativeId;
export const text = (val: unknown) => (typeof val === "string" ? val.trim().slice(0, 600) : "");
export const object = z.record(z.string(), z.unknown());
export function record(value: unknown) {
  return object.safeParse(value).data ?? {};
}

export function operation(path: string) {
  const parts = path
    .toLowerCase()
    .replace(/^\/?(?:api\/v\d+\/|free\/)/, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!parts.length) throw new RequestError("Invalid endpoint name.");
  if (parts[0] === "rednote") parts[0] = "xiaohongshu";
  if (parts.length === 2 && ["video", "post", "note"].includes(parts[1]!)) parts.push("detail");
  if (parts.length === 1 || !/^\p{L}/u.test(parts[0]!)) parts.unshift("api");
  return parts.join(".");
}
// Only assign a family and version when the provider actually names the model.
export function modelInfo(name: string, nativeId = "") {
  const match = (name + " " + nativeId).match(
    /\b(seedance|seedream|flux|whisper)(?:[ .-]v?(\d+(?:\.\d+)?))?\b/i,
  );
  return match ? { model: match[1]!.toLowerCase(), version: match[2], inferenceProvider: null } : {};
}
// Platforms can return the same object with its keys in another order.
export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
  return createHash("sha256").update(json).digest("hex");
}
