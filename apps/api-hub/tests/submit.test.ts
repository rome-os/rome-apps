import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api";
import { setAccount } from "../src/lib/accounts";
import { search, searchSchema, upsert } from "../src/lib/catalog";
import { decisions } from "../src/lib/budget";
import { monid } from "../src/lib/monid";
import { history } from "../src/lib/runs";
import { treg } from "../src/lib/treg";
import { ApiError, refused, submitOrder } from "../src/web/submit";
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

async function api<T>(path: string, args?: unknown): Promise<T> {
  const ctx = { db: sqlite.db, runAction: vi.fn() } as unknown as RomeAppContext;
  const res = (await createApiHandler(ctx).handle({
    path: [path],
    method: "POST",
    headers: { "content-type": "application/json" },
    query: new URLSearchParams(),
    caller: { kind: "guardian", via: "cookie" },
    body: Buffer.from(JSON.stringify(args)),
  } as unknown as RomeAppApiRequest)) as Response;
  const value = await res.json();
  if (!res.ok) throw new ApiError(res.status, value.error);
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
