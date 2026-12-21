import { z } from "@rome-os/app-runtime";
import type { Endpoint, Gateway, Input } from "./types.js";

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
      (typeof v === "number" && (v < (f.minimum ?? 0) || v > (f.maximum ?? 100))) ||
      (typeof v === "string" && (v.length < (f.minLength ?? 1) || v.length > (f.maxLength ?? 2048)))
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
