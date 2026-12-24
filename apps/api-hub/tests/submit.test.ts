import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api";
import { setAccount } from "../src/lib/accounts";
import { connections, search, searchSchema, upsert } from "../src/lib/catalog";
import { budget, decisions } from "../src/lib/budget";
import { monid } from "../src/lib/monid";
import { find, history, quoteOf, unpack } from "../src/lib/runs";
import { treg } from "../src/lib/treg";
import {
  ApiError,
  keepOrder,
  previewOrder,
  refused,
  settleOrder,
  submitOrder,
  unresolvedOrder,
} from "../src/web/submit";
import { keepInput, sameInput } from "../src/web/result";
import type { Field } from "../src/lib/types";
import { testDb } from "./sqlite";

vi.mock("../src/lib/secrets", async (orig) => ({
  ...(await orig<typeof import("../src/lib/secrets")>()),
  masterKey: () => Buffer.alloc(32, 1),
}));
let sqlite: ReturnType<typeof testDb>;
let usd = 0.002;
// Billable requests that reached the platform.
let sent = 0;
let onInspect: (() => Promise<void> | void) | undefined;
const tool = () => ({
  id: "treg.douyin.video.detail",
  provider: "treg",
  method: "POST",
  kind: "routed",
  path: "/douyin.video.detail",
  cost: { type: "per_success", unit: "call", per: 1, currency: "USD", usd, varies: true },
  input: { bodyType: "json", body: { video_id: { type: "string", required: false } } },
});
const routeId = treg(tool()).routeId;
const db = () => sqlite.db.connection;

let signedIn = true;
async function api<T>(path: string, args?: unknown): Promise<T> {
  const ctx = { db: sqlite.db, runAction: vi.fn() } as unknown as RomeAppContext;
  const res = (await createApiHandler(ctx).handle({
    path: [path],
    method: "POST",
    headers: { "content-type": "application/json" },
    query: new URLSearchParams(),
    caller: signedIn ? { kind: "guardian", via: "cookie" } : undefined,
    body: Buffer.from(JSON.stringify(args)),
  } as unknown as RomeAppApiRequest)) as Response;
  const value = await res.json();
  if (!res.ok) throw new ApiError(res.status, value.error, value.unsent === true);
  return value as T;
}
const input = { video_id: "7448118827402972455" };
async function order() {
  const { quote } = await api<{ quote: string }>("inspect", { routeId });
  return { routeId, requestId: "order-1", input, quote, approvalOnly: true };
}
beforeEach(() => {
  sqlite = testDb();
  usd = 0.002;
  signedIn = true;
  sent = 0;
  onInspect = undefined;
  setAccount(db(), "treg", "mock-provider-test-only", true);
  upsert(db(), [treg(tool())]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/call/")) {
        sent++;
        return Response.json(
          { title: "Hello" },
          { headers: { "X-Treg-Call-Id": "c" + sent, "X-Treg-Cost-Micro": String(usd * 1e6) } },
        );
      }
      const endpoint = tool();
      await onInspect?.();
      return Response.json({ endpoint });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

test("the quote on screen is submitted once", async () => {
  const placed = await order();
  expect(await submitOrder(api, placed)).toMatchObject({ status: "ok", actualUsd: 0.002 });
  // Checking the same request again never sends another.
  expect(await submitOrder(api, placed)).toMatchObject({ status: "ok" });
  expect(sent).toBe(1);
});

test("a price that was never on screen is refused before anything is stored", async () => {
  const placed = await order();
  usd = 0.5;
  const error = await submitOrder(api, placed).catch((e: unknown) => e);
  expect(refused(error)).toBe(true);
  expect(error).toMatchObject({ status: 409 });
  expect(sent).toBe(0);
  expect(history(db()).recent).toEqual([]);
});

test("replacing the key needs a new look at the terms", async () => {
  const placed = await order();
  setAccount(db(), "treg", "another-provider-test-only", true);
  const error = await submitOrder(api, placed).catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 409 });
  expect(refused(error)).toBe(true);
  expect(sent).toBe(0);
  expect(await submitOrder(api, { ...(await order()), requestId: "order-2" })).toMatchObject({
    status: "ok",
  });
  // A stored run is still found after the key changed.
  const stored = { ...(await order()), requestId: "order-2" };
  setAccount(db(), "treg", "third-provider-test-only", true);
  expect(await submitOrder(api, { ...stored })).toMatchObject({ status: "ok" });
  expect(sent).toBe(1);
});

test("a route that can no longer run needs a new look at the terms", async () => {
  const { quote } = await order();
  const status = "retired";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ endpoint: { ...tool(), status, platform_blocked: true } })),
  );
  const preview = { routeId, input, dryRun: true, quote };
  await expect(api("call", preview)).rejects.toMatchObject({ status: 409 });
});

test("a preview reports changed terms before it checks the inputs", async () => {
  const { quote } = await order();
  usd = 0.5;
  const preview = { routeId, input: { unknown: "x" }, dryRun: true };
  await expect(api("call", { ...preview, quote })).rejects.toMatchObject({ status: 409 });
  await expect(api("call", preview)).rejects.toMatchObject({ status: 400 });
});

test("a preview that returns to a closed dialog goes no further", async () => {
  const { quote } = await order();
  let open = true;
  let proceed = () => {};
  const held = new Promise<void>((resolve) => (proceed = resolve));
  onInspect = () => held;
  const preview = previewOrder(api, { routeId, input, quote }, () => open);
  open = false;
  proceed();
  expect(await preview).toBeUndefined();
  open = true;
  expect(await previewOrder(api, { routeId, input, quote }, () => open)).toMatchObject({ status: "preview" });
  expect(history(db()).recent).toEqual([]);
});

test("an unconfirmed order outlives the dialog until an open one settles it", () => {
  const first = { routeId: "treg:a.b", requestId: "one" };
  const fields = [{ name: "video_id", in: "body", type: "string", required: true }] as Field[];
  keepOrder(first, fields);
  expect(unresolvedOrder("treg:a.b")).toEqual({ order: first, fields });
  expect(unresolvedOrder("treg:a.c")).toBeUndefined();
  // A late answer to an older order leaves the current one alone.
  settleOrder({ ...first, requestId: "older" }, true);
  // So does an answer that reaches a dialog closed in the meantime.
  settleOrder(first, false);
  expect(unresolvedOrder("treg:a.b")?.order).toBe(first);
  settleOrder(first, true);
  expect(unresolvedOrder("treg:a.b")).toBeUndefined();
});

test("a price that rises between submission and approval is refused and withdrawn", async () => {
  const placed = await order();
  const raise = async <T>(path: string, args?: unknown) => {
    const result = await api<T>(path, args);
    if (path === "call") usd = 0.5;
    return result;
  };
  await expect(submitOrder(raise, placed)).rejects.toMatchObject({ status: 409 });
  expect(sent).toBe(0);
  expect(history(db())).toMatchObject({ pendingCount: 0, recent: [{ status: "rejected" }] });
});

test("retrying after a lost request keeps the price that was on screen", async () => {
  const placed = await order();
  const offline = async () => Promise.reject(new TypeError("Failed to fetch"));
  const error = await submitOrder(offline, placed).catch((e: unknown) => e);
  expect(refused(error)).toBe(false);
  usd = 0.5;
  await expect(submitOrder(api, placed)).rejects.toMatchObject({ status: 409 });
  expect(sent).toBe(0);
});

test("a retry that loses to its first attempt reports that attempt", async () => {
  const placed = await order();
  let first: Promise<unknown> | undefined;
  const overlapping = async <T>(path: string, args?: unknown) => {
    if (path === "resolve" && !first) {
      // The first approval finishes while the second one is still being checked.
      onInspect = async () => {
        onInspect = undefined;
        await (first = api("resolve", args));
      };
    }
    return api<T>(path, args);
  };
  expect(await submitOrder(overlapping, placed)).toMatchObject({ status: "ok", actualUsd: 0.002 });
  expect(sent).toBe(1);
});

test("a retry waits for a first attempt that is still being checked", async () => {
  const placed = await order();
  let proceed = () => {};
  const held = new Promise<void>((resolve) => (proceed = resolve));
  // The first attempt has read the old price but has not stored anything.
  onInspect = async () => {
    onInspect = undefined;
    await held;
  };
  const first = api<{ runId: string }>("call", { ...placed, dryRun: false });
  await vi.waitFor(() => expect(onInspect).toBeUndefined());
  const retry = submitOrder(api, placed);
  usd = 0.5;
  proceed();
  // The reply of the first attempt carries the old price, so it is stored. The retry finds it.
  const [stored] = await Promise.all([first, retry.catch(() => undefined)]);
  expect(find(db(), stored.runId)).toMatchObject({ requestId: "order-1" });
  expect(history(db()).recent).toHaveLength(1);
});

test("a retry can only be refused after its first attempt was refused too", async () => {
  const placed = await order();
  let proceed = () => {};
  const held = new Promise<void>((resolve) => (proceed = resolve));
  onInspect = async () => {
    onInspect = undefined;
    await held;
  };
  usd = 0.5;
  const outcomes: string[] = [];
  const track = (name: string, attempt: Promise<unknown>) =>
    attempt.catch((e: ApiError) => outcomes.push(name + " " + e.status));
  const first = track("first", api("call", { ...placed, dryRun: false }));
  await vi.waitFor(() => expect(onInspect).toBeUndefined());
  const retry = track("retry", submitOrder(api, placed));
  await new Promise((done) => setTimeout(done, 20));
  expect(outcomes).toEqual([]);
  proceed();
  await Promise.all([first, retry]);
  expect(outcomes).toEqual(["first 409", "retry 409"]);
  expect(sent).toBe(0);
});

test("an approval stored by 0.1.0 still matches unchanged terms", async () => {
  const { runId } = await api<{ runId: string }>("call", { ...(await order()), dryRun: false });
  const e = treg(tool());
  const stored = [
    e.routeId,
    e.operation,
    e.model,
    e.version,
    e.provider,
    e.biller,
    e.method,
    e.priceUsd,
    e.unit,
    ...(e.priceBasis ? [e.priceBasis] : []),
    e.fields,
    e.identity,
    e.fixed,
    e.platformBillingConfirmed,
    e.limitations,
    budget(db()).policy,
  ];
  const hash = createHash("sha256").update(JSON.stringify(stored)).digest("hex");
  expect(unpack(find(db(), runId)).quote).toBe(hash);
  expect(quoteOf(e)).not.toBe(hash);
});

test("an unconfirmed order keeps the price it was approved at", async () => {
  const placed = await order();
  const approved = treg(tool());
  keepOrder(placed, approved.fields, approved);
  const restored = unresolvedOrder<typeof placed>(routeId)!;
  expect(restored.approved?.priceUsd).toBe(0.002);
  // The price is for display only. What is sent stays the same.
  expect(restored.order).toEqual(placed);
  settleOrder(placed, true);
  expect(unresolvedOrder(routeId)).toBeUndefined();
});

test("a reopened dialog joins a submission that has not arrived yet", async () => {
  const placed = await order();
  let deliver = () => {};
  const held = new Promise<void>((resolve) => (deliver = resolve));
  let calls = 0;
  // The first call is still on its way when the dialog is opened again.
  const slow = async <T>(path: string, args?: unknown) => {
    if (path === "call" && ++calls === 1) await held;
    return api<T>(path, args);
  };
  const first = submitOrder(slow, placed);
  const check = submitOrder(slow, placed);
  deliver();
  const results = await Promise.all([first, check]);
  expect(results.map((r) => r.status)).toEqual(["ok", "ok"]);
  expect(calls).toBe(1);
  expect(sent).toBe(1);
  // A finished attempt no longer blocks a later check of the same request.
  expect(await submitOrder(slow, placed)).toMatchObject({ status: "ok" });
  expect(sent).toBe(1);
});

test("a retry refused before the lookup keeps the request open", async () => {
  const placed = await order();
  // The charge went through, but its response was lost.
  await submitOrder(api, placed);
  signedIn = false;
  const error = await submitOrder(api, placed).catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 403 });
  expect(refused(error)).toBe(false);
  signedIn = true;
  expect(await submitOrder(api, placed)).toMatchObject({ status: "ok", actualUsd: 0.002 });
  const reused = await submitOrder(api, { ...placed, input: { video_id: "1" } }).catch((e: unknown) => e);
  expect(refused(reused)).toBe(false);
  expect(sent).toBe(1);
});

test("a failed price check is known not to have sent anything", async () => {
  const placed = await order();
  onInspect = () => Promise.reject(new TypeError("offline"));
  const error = await submitOrder(api, placed).catch((e: unknown) => e);
  expect(error).toMatchObject({ status: 502 });
  expect(refused(error)).toBe(true);
});

test("inspection reports the current availability", async () => {
  const availability = async () => (await api<{ availability: string }>("inspect", { routeId })).availability;
  upsert(db(), [{ ...treg(tool()), supported: false }]);
  expect(await availability()).toBe("callable");
  setAccount(db(), "treg", null, true);
  expect(await availability()).toBe("connect");
});

test("an unreadable status after a conflict stays unknown", async () => {
  const conflict = async <T>(path: string) => {
    if (path === "call") return { runId: "r", status: "approval" } as T;
    if (path === "resolve") throw new ApiError(409, "Already processed.");
    throw new ApiError(400, "Connection disabled.");
  };
  const error = await submitOrder(conflict, await order()).catch((e: unknown) => e);
  expect(refused(error)).toBe(false);
});

test("buttons beside a result cannot submit the form around them", () => {
  const source = readFileSync(new URL("../src/web/ResultView.tsx", import.meta.url), "utf8");
  for (const [tag] of source.matchAll(/<Button\b[^>]*/g)) expect(tag).toContain('type="button"');
});

const route = (path: string, description: string) =>
  monid({ provider: "acme", endpoint: path, description, price: {}, input: {} });
test("a synonym hit does not replace a lookup of the words typed", async () => {
  upsert(db(), [route("/youtube/subtitles", "Subtitles of a video")]);
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return Response.json({ items: [], results: [], models: [] });
    }),
  );
  const find = (query: string) => search(db(), searchSchema.parse({ query }), decisions(db()));
  await find("youtube transcript");
  expect(urls.some((url) => url.includes("monid"))).toBe(true);
  urls.length = 0;
  await find("youtube subtitles");
  expect(urls.some((url) => url.includes("monid"))).toBe(false);
});

test("an unchanged listing is indexed again when the stored terms are out of date", () => {
  const entry = route("/forecast", "天气 forecast");
  upsert(db(), [entry]);
  sqlite.sqlite.exec("update api_hub__search set terms='天气 forecast' where terms like '%weather%'");
  upsert(db(), [entry]);
  const rows = sqlite.sqlite.prepare("select terms from api_hub__search where terms like '%weather%'").all();
  expect(rows).toHaveLength(1);
});

test("a known lookup word is never corrected to a cached one", async () => {
  upsert(db(), [route("/flex", "Flex")]);
  const fetched = vi.fn(async () => Response.json({ items: [], results: [], models: [] }));
  vi.stubGlobal("fetch", fetched);
  const result = await search(db(), searchSchema.parse({ query: "FLUX" }), decisions(db()));
  expect(result.corrected).toBeUndefined();
  expect(fetched).toHaveBeenCalled();
});

test("the words typed rank above their synonyms in descriptions", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [], results: [], models: [] })),
  );
  upsert(db(), [route("/youtube/a", "subtitles"), route("/youtube/z", "transcript")]);
  const find = (query: string) => search(db(), searchSchema.parse({ query }), decisions(db()));
  expect((await find("youtube transcript")).results.map((r) => r.description)).toEqual([
    "transcript",
    "subtitles",
  ]);
  expect((await find("youtube subtitles")).results[0]?.description).toBe("subtitles");
});

test("synonyms never crowd out the words typed", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [], results: [], models: [] })),
  );
  const many = (make: (i: number) => string) => Array.from({ length: 500 }, (_, i) => route(make(i), "x"));
  upsert(db(), [...many((i) => "/profile/aa/bb/cc/r" + i), ...many((i) => "/users/accounts/creator/r" + i)]);
  const query = searchSchema.parse({ query: "profile", limit: 15 });
  const { results, limited } = await search(db(), query, decisions(db()));
  expect(results.every((r) => r.operation.includes("profile"))).toBe(true);
  expect(limited).toBe(true);
});

test("both pages use the correction that new listings allow", async () => {
  const listings = [
    { provider: "acme", endpoint: "/youtube/a", description: "Channel", price: {}, input: {} },
    { provider: "acme", endpoint: "/youtube/b", description: "Subtitles", price: {}, input: {} },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json({ items: String(url).includes("monid") ? listings : [], results: [], models: [] }),
    ),
  );
  const page = (offset: number) =>
    search(
      db(),
      searchSchema.parse({ query: "youtube subtitels", limit: 1, offset, filters: { gateway: "monid" } }),
      decisions(db()),
    );
  const pages = [await page(0), await page(1)];
  expect(pages.map((p) => p.corrected)).toEqual(["youtube subtitles", "youtube subtitles"]);
  expect(pages.map((p) => p.results[0]?.name)).toEqual(["/youtube/b", "/youtube/a"]);
});

test("the whole vocabulary is read only for a word nothing starts with", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [], results: [], models: [] })),
  );
  upsert(db(), [route("/Users/swan38/projects/c18c4b5b-weather/today", "Forecast")]);
  const all = vi.spyOn(db(), "all");
  const scans = async (query: string) => {
    all.mockClear();
    await search(db(), searchSchema.parse({ query, offset: 1 }), decisions(db()));
    return all.mock.calls.filter(([q]) => JSON.stringify(q).includes("select terms from")).length;
  };
  expect(await scans("douyin video detail")).toBe(0);
  expect(await scans("weath")).toBe(0);
  expect(await scans("waether")).toBe(1);
});

test("a changed input definition drops the value typed for the old one", () => {
  const field = (name: string, type: string, extra = {}) =>
    ({ name, in: "body", type, required: true, ...extra }) as Field;
  const before = [field("payload", "string"), field("title", "string"), field("cursor", "string")];
  const after = [field("payload", "integer"), field("title", "string", { description: "New text" })];
  const values = { payload: "hidden", title: "kept", cursor: "x" };
  expect(keepInput(values, before, after)).toEqual({ title: "kept" });
  expect(keepInput(values, before, before)).toEqual(values);
  const choice = [field("title", "string", { enum: ["a", "b"] })];
  expect(keepInput(values, before, choice)).toEqual({});
});

test("a corrected query finds the same routes as the correct one", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [], results: [], models: [] })),
  );
  upsert(db(), [route("/douyin/a", "subtitles"), route("/youtube/b", "subtitles")]);
  const find = (query: string) => search(db(), searchSchema.parse({ query }), decisions(db()));
  const typo = await find("yt subtitels");
  expect(typo.corrected).toBe("youtube subtitles");
  expect(typo.results.map((r) => r.name)).toEqual(["/youtube/b"]);
  expect((await find("yt subtitles")).results.map((r) => r.name)).toEqual(["/youtube/b"]);
});

test("a connection shows whether its key changed, but not for a toggle", () => {
  const revision = () => connections(db()).find((c) => c.gateway === "treg")?.revision;
  const first = revision();
  setAccount(db(), "treg", undefined, false);
  expect(revision()).toBe(first);
  setAccount(db(), "treg", "another-provider-test-only", true);
  expect(revision()).not.toBe(first);
});

test("inputs are the same in any order", () => {
  expect(sameInput({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true);
  expect(sameInput({ a: 1 }, { a: 2 })).toBe(false);
  expect(sameInput({ a: 1 }, {})).toBe(false);
});

test("a request that was reported as unsent is refused if it arrives later", async () => {
  const delayed = await order();
  // The first delivery is stuck. The check is refused because the platform cannot be read.
  onInspect = () => {
    throw new Error("offline");
  };
  expect(refused(await submitOrder(api, delayed).catch((e: unknown) => e))).toBe(true);
  onInspect = undefined;
  expect(await submitOrder(api, { ...delayed, requestId: "order-2" })).toMatchObject({ status: "ok" });
  const late = await api("call", { ...delayed, dryRun: false }).catch((e: unknown) => e);
  expect(late).toMatchObject({ status: 409, unsent: true });
  expect(sent).toBe(1);
  expect(history(db()).recent).toHaveLength(1);
});
