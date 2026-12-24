import { RequestError, record } from "./common.js";

const maxBytes = 4 * 1024 * 1024;
// A finished treg task repeats its result in up to three forms.
const maxTaskBytes = 24 * 1024 * 1024;
export class TooLarge extends RequestError {
  constructor() {
    super("The response is too large to read.", 502);
  }
}

// Consume the decoded stream with a byte limit, including chunked replies.
async function readJson(
  res: Response,
  key: string | undefined,
  definitions: boolean,
  limit = maxBytes,
  keep?: (raw: string) => void,
) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder();
  let raw = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new TooLarge();
    }
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  keep?.(raw);
  const redact = (name: string, value: unknown) => {
    if (
      /^(?:authorization|proxy-authorization|cookie|set-cookie|password|secret|api[_-]?key|(?:access|refresh)?[_-]?token|sessionid)$/i.test(
        name,
      )
    )
      return definitions && value && typeof value === "object" ? value : "[redacted]";
    if (typeof value === "string") {
      return value
        .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
        .replace(
          /([?&](?:api[_-]?key|access_token|token|signature|password|sessionid)=)[^&#\s]*/gi,
          "$1[redacted]",
        );
    }
    return value;
  };
  const type = res.headers.get("Content-Type") ?? "";
  const byLine = () =>
    raw
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line): unknown => JSON.parse(line, redact));
  let data: unknown;
  // Tables and documents stay plain text. One row of NDJSON is still a list.
  if (!definitions && /^text\/(?:csv|tab-separated-values|markdown)\b/i.test(type)) data = redact("", raw);
  else if (!definitions && /^application\/(?:x-)?(?:ndjson|jsonl)\b/i.test(type)) data = byLine();
  else
    try {
      data = JSON.parse(raw, redact);
    } catch (error) {
      // Some tools stream NDJSON without saying so. Accept it only if every line is complete.
      if (definitions || raw.trim().split(/\r?\n/).length < 2) throw error;
      data = byLine();
    }
  // Check decoded keys too. Never return an echoed credential even via JSON escapes.
  if (key && JSON.stringify(data).includes(key)) throw new Error();
  return data;
}

const origins = {
  monid: "https://api.monid.ai",
  treg: "https://treg.to",
  fal: "https://api.fal.ai",
  queue: "https://queue.fal.run",
};
export class UpstreamError extends RequestError {
  constructor(
    host: string,
    readonly upstreamStatus: number,
    // The start of what it said, for refusals that mean something specific.
    readonly said = "",
  ) {
    super(host + " returned HTTP " + upstreamStatus, 502);
  }
}
// Sent exactly as it is, for a check that compares bytes.
export class RawBody {
  constructor(readonly text: string) {}
}
export async function request(
  host: keyof typeof origins,
  path: string,
  key?: string,
  body?: unknown,
  extra: Record<string, string> = {},
  method = body === undefined ? "GET" : "POST",
) {
  const pathname = path.split("?", 1)[0]!;
  const monidRun = host === "monid" && pathname === "/v1/run" && body !== undefined;
  const tregCall = host === "treg" && pathname.startsWith("/call/");
  // Catalogs describe inputs that are named like credentials. Keep those definitions.
  const definitions = /^\/(?:catalog|public|v1\/(?:inspect|models))(?:\/|$)/.test(pathname);
  // Providers can work for a while before answering a synchronous call.
  const runs = monidRun || tregCall;
  try {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (key) {
      if (host === "treg") headers["X-Treg-Token"] = key;
      else headers.Authorization = (host === "monid" ? "Bearer " : "Key ") + key;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(origins[host] + path, {
      headers,
      redirect: "error",
      method,
      body: body instanceof RawBody ? body.text : JSON.stringify(body),
      signal: AbortSignal.timeout(
        // The check of a first answer follows a slow call. Both must end before the run counts as interrupted.
        runs ? 100000 : body === undefined || body instanceof RawBody ? 10000 : 30000,
      ),
    });
    // A synchronous Monid run mirrors the provider status. Its adapter verifies the
    // returned run envelope before accepting a non-success response as a receipt.
    const tregRefusal = tregCall && res.headers.get("X-Treg-Error") === "1";
    if (!res.ok && !monidRun && !tregRefusal) {
      const said =
        host === "treg" && res.status === 409 ? (await res.text().catch(() => "")).slice(0, 2000) : "";
      if (!res.bodyUsed) await res.body?.cancel();
      if (tregCall) return { res, data: null, row: record(null), raw: undefined };
      throw new UpstreamError(host, res.status, said);
    }
    let raw: string | undefined;
    // treg bills some misses via response headers, even with a non-JSON provider body.
    const data = tregCall
      ? await readJson(res, key, false, maxBytes, (text) => (raw = text)).catch(() => null)
      : await readJson(
          res,
          key,
          definitions,
          host === "treg" && pathname.startsWith(["", "tasks", ""].join("/")) ? maxTaskBytes : maxBytes,
        );
    return { res, data, row: record(data), raw };
  } catch (e) {
    if (e instanceof RequestError) throw e;
    throw new RequestError(host + " is unavailable or returned an unreadable response.", 502);
  }
}
export function query(params: Record<string, string>) {
  return "?" + new URLSearchParams(params).toString();
}
