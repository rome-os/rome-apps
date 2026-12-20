import { RequestError } from "./runtime.js";

const origin = "https://treg.to";
const maxBytes = 4 * 1024 * 1024;

// Consume the decoded stream with a byte limit, including chunked replies.
async function readJson(res: Response, key: string | undefined) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder();
  let raw = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error();
    }
    raw += decoder.decode(value, { stream: true });
  }
  const data: unknown = JSON.parse(raw + decoder.decode(), (name, value) => {
    if (
      /^(?:authorization|proxy-authorization|cookie|set-cookie|password|secret|api[_-]?key|(?:access|refresh)?[_-]?token|sessionid)$/i.test(
        name,
      )
    )
      return "[redacted]";
    if (typeof value === "string") {
      return value
        .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
        .replace(/([?&](?:api[_-]?key|access_token|token|signature|password|sessionid)=)[^&#\s]*/gi, "$1[redacted]");
    }
    return value;
  });
  // Check decoded keys too. Never return an echoed credential even via JSON escapes.
  if (key && JSON.stringify(data).includes(key)) throw new Error();
  return data;
}

export async function request(path: string, key: string | undefined, body?: unknown, extra?: Record<string, string>) {
  let res: Response;
  try {
    res = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        ...(key ? { "X-Treg-Token": key } : {}),
        ...extra,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new RequestError(
      "treg unavailable. If submitted, the outcome and cost are unknown. Check usage before retrying.",
      502,
    );
  }
  let data: unknown = null;
  try {
    data = await readJson(res, key);
  } catch {
    // Preserve response metadata when the payload is missing or unreadable.
  }
  return { res, data };
}

export function requireJson({ res, data }: Awaited<ReturnType<typeof request>>) {
  if (!res.ok || data === null)
    throw new RequestError(`treg returned HTTP ${res.status} without a usable result.`, 502);
  return data;
}

export function bounded(value: unknown, source: "agent" | "ui") {
  const limit = source === "agent" ? 30_000 : 200_000;
  const raw = JSON.stringify(value ?? null);
  return raw.length <= limit ? { data: value, truncated: false } : { data: raw.slice(0, limit), truncated: true };
}
