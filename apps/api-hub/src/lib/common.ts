import { z } from "@rome-os/app-runtime";
import type { Endpoint, Field, Gateway, Input } from "./types.js";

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

// Compare the set of choices without changing the display order or conflating 1 with "1".
export function canonicalEnum(values: Field["enum"]) {
  return values?.map((value) => JSON.stringify(value)).sort();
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

export function checkUrl(raw: string, domains: string[]) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RequestError("Use a public HTTPS link.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !domains.some((d) => url.hostname === d || url.hostname.endsWith("." + d))
  ) {
    throw new RequestError("Use a public HTTPS link for this platform.");
  }
  for (const [name, value] of url.searchParams) publicInput(name + "=" + value);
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
export const makeRoute = (gateway: Gateway, nativeId: string) => gateway + ":" + nativeId;
export const text = (val: unknown) => (typeof val === "string" ? val.trim().slice(0, 600) : "");
export const object = z.record(z.string(), z.unknown());
export function record(value: unknown) {
  return object.safeParse(value).data ?? {};
}

export function operation(path: string) {
  if (/^\/api\/v1\/douyin\/app\/v3\/fetch_one_video(?:_by_share_url)?$/.test(path))
    return "douyin.video.detail";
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
// Only run reviewed expressions, never patterns compiled from a live catalog.
export const inputPatterns = new Map(
  [/^[a-z]{2}$/, /^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/, /^t3_[a-z0-9]{1,20}$/].map((re) => [re.source, re]),
);
export const fieldSchema = z.object({
  type: z.enum(["integer", "number", "string", "boolean"]),
  description: z.string().max(10000).optional(),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
});
// Metadata does not constrain requests. Unknown validation keywords disable reviewed execution.
export const annotations = {
  title: z.string().optional(),
  description: z.string().optional(),
  examples: z.unknown().optional(),
  example: z.unknown().optional(),
  default: z.unknown().optional(),
  deprecated: z.boolean().optional(),
  $comment: z.string().optional(),
};
export const liveField = z.strictObject({
  ...annotations,
  ...fieldSchema.shape,
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  pattern: z
    .string()
    .refine((p) => inputPatterns.has(p))
    .optional(),
  format: z.literal("uri").optional(),
});
export function readField(name: string, parsed: z.infer<typeof liveField> | undefined) {
  if (!parsed) return;
  if (parsed.format && (parsed.type !== "string" || !["url", "share_url"].includes(name))) return;
  if (parsed.pattern && parsed.type !== "string") return;
  const field: Omit<Field, "required"> = { ...fieldSchema.parse(parsed), name };
  if (parsed.pattern) field.pattern = parsed.pattern;
  if (parsed.exclusiveMinimum != null || parsed.exclusiveMaximum != null) {
    if (field.type !== "integer") return;
    if (parsed.exclusiveMinimum != null)
      field.minimum = Math.max(field.minimum ?? -Infinity, Math.floor(parsed.exclusiveMinimum) + 1);
    if (parsed.exclusiveMaximum != null)
      field.maximum = Math.min(field.maximum ?? Infinity, Math.ceil(parsed.exclusiveMaximum) - 1);
  }
  return field;
}

// JSON Schema counts Unicode code points rather than UTF-16 code units.
export function withinLength(value: string, min = 1, max = 2048) {
  let count = 0;
  for (const _ of value) if (++count > max) return false;
  return count >= min;
}

// Intersect both contracts before exposing fields to search, approval and submission.
export function intersectParam(live: Field, reviewed: Omit<Field, "required">): Field | null {
  if (live.type !== reviewed.type) return null;
  const field = { ...live };
  if (field.type === "integer") {
    field.minimum = Math.ceil(Math.max(reviewed.minimum ?? 0, field.minimum ?? -Infinity));
    field.maximum = Math.floor(Math.min(reviewed.maximum ?? 100, field.maximum ?? Infinity));
    if (field.minimum > field.maximum) return null;
  } else if (field.type === "string") {
    field.minLength = Math.ceil(Math.max(reviewed.minLength ?? 1, field.minLength ?? 1));
    field.maxLength = Math.floor(Math.min(reviewed.maxLength ?? 2048, field.maxLength ?? 2048));
    if (field.minLength > field.maxLength) return null;
  }
  const choices = live.enum ?? reviewed.enum;
  if (choices) {
    field.enum = choices.filter((v) => {
      if (reviewed.enum && !reviewed.enum.includes(v)) return false;
      if (field.type === "integer")
        return typeof v === "number" && Number.isSafeInteger(v) && v >= field.minimum! && v <= field.maximum!;
      if (field.type === "string")
        return typeof v === "string" && withinLength(v, field.minLength, field.maxLength);
      return typeof v === field.type;
    });
    if (!field.enum.length) return null;
  }
  return field;
}

export function validate(route: Endpoint, input: Input) {
  if (!route.supported || Object.keys(input).some((k) => !route.fields.some((f) => f.name === k)))
    throw new RequestError("Use an executable route and only its listed parameters.");
  if (route.identity?.length && !route.identity.some((k) => Object.hasOwn(input, k)))
    throw new RequestError("Provide one of " + route.identity.join(", "));
  for (const f of route.fields) {
    const v = input[f.name];
    if (v === undefined && !f.required) continue;
    if (
      (f.type === "integer" ? !Number.isSafeInteger(v) : typeof v !== f.type) ||
      (f.enum && !f.enum.includes(v!)) ||
      (f.pattern && (typeof v !== "string" || !inputPatterns.get(f.pattern)?.test(v))) ||
      (typeof v === "number" && (v < (f.minimum ?? 0) || v > (f.maximum ?? 100))) ||
      (typeof v === "string" && !withinLength(v, f.minLength, f.maxLength))
    )
      throw new RequestError("Missing or invalid parameter " + f.name);
    if (typeof v !== "string") continue;
    publicInput(v);
    if (["share_url", "url"].includes(f.name) || (f.name === "video" && !/^[a-zA-Z0-9_-]+$/.test(v))) {
      const platform =
        route.gateway === "treg"
          ? route.nativeId.split(".")[1]!.split("-")[0]!
          : route.nativeId
              .split(":/")[1]!
              .replace(/^(free\/|api\/v1\/)/, "")
              .split(/[./]/)[0]!;
      const extra: Record<string, string[]> = {
        youtube: ["youtu.be"],
        bilibili: ["b23.tv"],
        xiaohongshu: ["xhslink.com"],
      };
      checkUrl(v, [platform + ".com", ...(extra[platform] ?? [])]);
    }
  }
}

// Only assign a family and version when the provider actually names the model.
export function modelInfo(name: string, nativeId = "") {
  const match = (name + " " + nativeId).match(
    /\b(seedance|seedream|flux|whisper)(?:[ .-]v?(\d+(?:\.\d+)?))?\b/i,
  );
  return match ? { model: match[1]!.toLowerCase(), version: match[2], inferenceProvider: null } : {};
}
