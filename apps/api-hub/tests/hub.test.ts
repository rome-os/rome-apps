import { approveCallAction, syncApprovalsAction } from "../src/lib/actions";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  setCurrentActionContextResolver,
  type RomeAppContext,
  type RomeAppApiRequest,
} from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api";
import { createAction } from "../src/actions/call";
import { createAction as createGetRun } from "../src/actions/get-run";
import { createAction as createSearch } from "../src/actions/search";
import { createHook } from "../src/hooks/app-started";
import { applyMigration, testDb } from "./sqlite";
import { monid } from "../src/lib/monid";
import { treg } from "../src/lib/treg";
import { fal } from "../src/lib/fal";
import { account, credential, setAccount } from "../src/lib/accounts";
import { upsert, search, searchSchema, connections, synchronize } from "../src/lib/catalog";
import { budget, periods, policy, decisions } from "../src/lib/budget";
import { call, callSchema, resolveApproval, find, getRun, history } from "../src/lib/runs";
import { accounts, settings, runs, sync, endpoints } from "../src/db/schema";
import { words } from "../src/lib/terms";
import { checkUrl, operation } from "../src/lib/common";
import type { Gateway } from "../src/lib/types";

vi.mock("../src/lib/secrets", async (orig) => ({
  ...(await orig<typeof import("../src/lib/secrets")>()),
  masterKey: () => Buffer.alloc(32, 1),
}));
let sqlite: ReturnType<typeof testDb>;
const db = () => sqlite.db.connection;
const ctx = () =>
  ({ db: sqlite.db, runAction: vi.fn().mockResolvedValue({ status: "ok" }) }) as unknown as RomeAppContext;
const fetcher = vi.fn();
const key = "mock-provider-test-only";
const price = (value: number) => ({ type: "PER_CALL", amount: { value, currency: "USD" } });
// Authenticated InspectResponse omits byok for Monid's own key. credentialSource is a run field.
const contract = {
  tags: ["no-markup"],
  categories: ["douyin", "everyinfra"],
  provider: "everyinfra",
  endpoint: "/douyin/video",
  description: "Single public video",
  price: price(0.004),
  method: "POST",
  input: {
    bodyType: "json",
    body: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
};
const workspace = { ...contract, byok: { enabled: true, fallback: false } };
const item = monid(contract);
const input = { url: "https://www.douyin.com/video/7448118827402972455" };
const args = { routeId: item.routeId, requestId: "test-1", input, dryRun: false };
const done = {
  provider: contract.provider,
  endpoint: contract.endpoint,
  runId: "upstream",
  status: "COMPLETED",
  billing: { actualCost: price(0.003).amount },
  output: { title: "Hello" },
};
const routed = {
  id: "treg.douyin.video.detail",
  provider: "treg",
  method: "POST",
  kind: "routed",
  path: "/douyin.video.detail",
  cost: { type: "per_success", unit: "call", per: 1, currency: "USD", usd: 0.002, varies: true },
  input: {
    bodyType: "json",
    body: { video_id: { type: "string", required: false }, url: { type: "string", required: false } },
  },
};
const model = {
  endpoint_id: "fal-ai/flux/schnell",
  metadata: { display_name: "FLUX.1 Schnell", category: "text-to-image", status: "active" },
  openapi: {
    paths: {
      "/fal-ai/flux/schnell": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/FluxSchnellInput" } } },
          },
        },
      },
    },
    components: {
      schemas: {
        FluxSchnellInput: {
          required: ["prompt"],
          properties: { prompt: { type: "string" }, image_size: {}, num_images: {} },
        },
      },
    },
  },
};
const reply = (v: unknown, headers?: Record<string, string>) =>
  fetcher.mockImplementationOnce(async () => Response.json(v, { headers }));
function api(path: string, body?: unknown, via = "cookie") {
  return createApiHandler(ctx()).handle({
    path: [path.split("?")[0]],
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    query: new URLSearchParams(path.split("?")[1]),
    caller: { kind: "guardian", via },
    body: body ? Buffer.from(JSON.stringify(body)) : undefined,
  } as RomeAppApiRequest);
}
function setup(gateway: Gateway = "monid") {
  setAccount(db(), gateway, key, true);
  upsert(db(), [item, treg(routed), fal(model)]);
}
function configure(values: Partial<ReturnType<typeof policy>> = {}) {
  const p = { ...policy(db()), autoBelowUsd: 0.005, allowReads: true, ...values };
  db()
    .insert(settings)
    .values({ id: 1, policy: p })
    .onConflictDoUpdate({ target: settings.id, set: { policy: p } })
    .run();
}
beforeEach(() => {
  sqlite = testDb();
  vi.stubGlobal("fetch", fetcher);
  fetcher.mockReset().mockRejectedValue(new Error("Unexpected request"));
});
afterEach(() => {
  setCurrentActionContextResolver(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sqlite.close();
});

test("dotted English operations and native IDs remain separate", () => {
  expect(item.operation).toBe("douyin.video.detail");
  expect(treg(routed).operation).toBe(item.operation);
  expect(treg(routed).provider).toBe("dynamic");
  expect(fal(model).operation).toBe("image.generate.text");
  expect(operation("/douyin/video_stats")).toBe("douyin.video.stats");
  expect(operation("/rednote.note_comments")).toBe("xiaohongshu.note.comments");
  expect(item.nativeId).toBe("everyinfra:/douyin/video");
});
test.each([
  "小红书",
  "小紅書",
  "xhs",
  "RedNote",
  "RedBook",
  "Xiao Hong Shu",
])("indexes %s as a platform alias", (alias) => {
  expect(words(alias + "笔记评论")).toEqual(["xiaohongshu", "note", "comments"]);
});
test("SQLite search keeps direct matches above popular related tools, ignores output names and updates the index", async () => {
  const related = monid({ ...contract, endpoint: "/tiktok/video" });
  const wrong = monid({ ...contract, endpoint: "/douyin/video_list", description: "unrelated" });
  upsert(db(), [item, wrong, related, item]);
  const lookup = () =>
    search(
      db(),
      searchSchema.parse({ query: "抖音视频详情", filters: { gateway: "monid" } }),
      decisions(db()),
    );
  let first = await lookup();
  expect(first.results[0]?.operation).toBe(item.operation);
  expect(first.results.at(-1)?.relatedPlatform).toBe("tiktok");
  expect(first.results).toHaveLength(3);
  upsert(db(), [{ ...item, outputSummary: "totallyprivatefield", description: "newword" }]);
  expect((await lookup()).results.map((r) => r.routeId)).toEqual(first.results.map((r) => r.routeId));
  expect(
    (await search(db(), searchSchema.parse({ query: "totallyprivatefield" }), decisions(db()))).results,
  ).toEqual([]);
  expect(
    (await search(db(), searchSchema.parse({ query: "newword" }), decisions(db()))).results,
  ).toHaveLength(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(searchSchema.safeParse({ query: "example", mustReturn: ["field"] }).success).toBe(false);
});
test("catalog-only exact match survives limit=1 when a cheaper route has a different task", async () => {
  upsert(db(), [
    monid({ ...contract, provider: "another", endpoint: "/instagram/comments" }),
    monid({ ...contract, provider: "litescrape", endpoint: "/instagram/post", price: price(0) }),
  ]);
  const r = await search(
    db(),
    searchSchema.parse({ query: "Instagram comments", limit: 1, filters: { gateway: "monid" } }),
    decisions(db()),
  );
  expect(r.results[0]?.operation).toBe("instagram.comments");
});
test("account secret is encrypted and no management route trusts loopback or visitors", async () => {
  setup();
  expect(JSON.stringify(db().select().from(accounts).all())).not.toContain(key);
  for (const path of ["state", "connection", "policy", "resolve"])
    expect((await api(path, {}, "loopback")).status).toBe(403);
  const response = await api("state");
  expect(response.ok).toBe(true);
  expect(await response.text()).not.toContain(key);
  expect((await api("connection", { gateway: "monid", enabled: true, key: null })).ok).toBe(true);
  expect(connections(db()).find((c) => c.gateway === "monid")?.configured).toBe(false);
});
function setupSharedAccount() {
  const file = "file:account-race?mode=memory&cache=shared";
  sqlite.close();
  sqlite = testDb(file);
  setup();
  return file;
}
// Interleave a second SQLite writer at an exact statement boundary, without timers.
function interleaveAccountWrite(
  file: string,
  statement: RegExp,
  change: (other: typeof sqlite.db.connection) => void,
) {
  const prepare = sqlite.sqlite.prepare.bind(sqlite.sqlite);
  const hook = vi.spyOn(sqlite.sqlite, "prepare").mockImplementation((sql) => {
    if (statement.test(sql)) {
      hook.mockRestore();
      const other = testDb(file, false);
      try {
        change(other.db.connection);
      } finally {
        other.close();
      }
    }
    return prepare(sql);
  });
}
test.each([null, "replacement-key"])("a toggle preserves a concurrent key change (%s)", async (next) => {
  const file = setupSharedAccount();
  let changed: ReturnType<typeof account>;
  interleaveAccountWrite(file, /insert into "api_hub__accounts"/i, (other) => {
    setAccount(other, "monid", next, false);
    changed = account(other, "monid");
  });
  const initial = account(db(), "monid");
  expect((await api("connection", { gateway: "monid", enabled: true })).ok).toBe(true);
  expect(changed).toBeDefined();
  expect(account(db(), "monid")).toEqual({ ...changed, enabled: true, change: expect.any(String) });
  expect(account(db(), "monid")!.revision).not.toBe(initial!.revision);
  expect(credential(db(), "monid")).toBe(next ?? undefined);
});
test("a key or toggle that arrives late cannot undo a newer change", async () => {
  setup();
  const last = () => connections(db()).find((c) => c.gateway === "monid")!;
  const change = async (body: object) =>
    (await api("connection", { gateway: "monid", enabled: true, ...body })).status;
  const first = last().change;
  expect(await change({ key: "newer-test-key", after: first })).toBe(200);
  expect(await change({ key: "delayed-test-key", after: first })).toBe(409);
  expect(credential(db(), "monid")).toBe("newer-test-key");
  // The same enabled state and key can come back. A late toggle still belongs to the earlier one.
  const { revision } = last();
  expect(await change({ enabled: false, after: last().change })).toBe(200);
  const disabled = last().change;
  expect(await change({ after: disabled })).toBe(200);
  expect(await change({ enabled: false, after: last().change })).toBe(200);
  expect(await change({ after: disabled })).toBe(409);
  expect(last()).toMatchObject({ enabled: false, revision });
  // A platform that was never connected has no change yet.
  const connect = () => api("connection", { gateway: "fal", key: "fal-test-key", enabled: true, after: null });
  expect((await connect()).ok).toBe(true);
  expect((await connect()).status).toBe(409);
});
test("a synonym that may leave the instance is looked up when nothing local matches", async () => {
  fetcher.mockImplementation(async (url: string) =>
    Response.json(String(url).includes("monid") ? { items: [], cursor: null } : { results: [], models: [] }),
  );
  await search(db(), searchSchema.parse({ query: "subtitles myprivateword" }), decisions(db()));
  const asked = fetcher.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("q=transcript"));
  expect(asked.length).toBeGreaterThan(0);
  for (const word of ["subtitles", "myprivateword"])
    expect(fetcher.mock.calls.some(([url]) => String(url).includes(word))).toBe(false);
});
test("a platform that was down is asked again for a synonym once it recovers", async () => {
  let down = true;
  const listing = { ...contract, provider: "acme", endpoint: "/video/transcript", description: "Transcript" };
  fetcher.mockImplementation(async (url: string) => {
    if (String(url).includes("monid"))
      return down ? new Response("", { status: 503 }) : Response.json({ items: [listing], cursor: null });
    const tool = { ...routed, id: "acme.video.transcript", provider: "acme", kind: "data" };
    return Response.json({ results: [tool], models: [] });
  });
  const find = () => search(db(), searchSchema.parse({ query: "subtitles" }), decisions(db()));
  const platforms = (page: Awaited<ReturnType<typeof find>>) => page.results.map((r) => r.gateway).sort();
  expect(platforms(await find())).toEqual(["treg"]);
  down = false;
  expect(platforms(await find())).toEqual(["monid", "treg"]);
  // Nothing is left to look up, so another search asks nobody.
  const before = fetcher.mock.calls.length;
  expect(platforms(await find())).toEqual(["monid", "treg"]);
  expect(fetcher.mock.calls.length).toBe(before);
});
test("a synonym that narrows a lookup too far falls back to the known words", async () => {
  const listing = { ...contract, endpoint: "/youtube-subtitles", description: "YouTube subtitles" };
  // This catalog wants every word to match.
  fetcher.mockImplementation(async (url: string) => {
    const q = new URL(url).searchParams.get("q");
    return Response.json({ items: q === "youtube" ? [listing] : [], cursor: null, results: [], models: [] });
  });
  const query = searchSchema.parse({ query: "youtube subtitles", filters: { gateway: "monid" } });
  expect((await search(db(), query, decisions(db()))).results).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect((await search(db(), query, decisions(db()))).results).toHaveLength(1);
});
test("a remembered synonym lookup does not skip a fallback that never ran", async () => {
  const listing = { ...contract, endpoint: "/profile-replies", description: "Profile replies" };
  fetcher.mockImplementation(async (url: string) => {
    const q = new URL(url).searchParams.get("q");
    return Response.json({ items: q === "profile" ? [listing] : [], cursor: null, results: [], models: [] });
  });
  const find = async (query: string) =>
    (await search(db(), searchSchema.parse({ query, filters: { gateway: "monid" } }), decisions(db()))).results;
  // Both searches expand to "profile comments", but only the second one knows "profile" itself.
  expect(await find("account comments")).toEqual([]);
  expect(await find("profile replies")).toHaveLength(1);
});
test("an old synonym match does not stop a new lookup", async () => {
  const listing = (name: string) =>
    monid({ ...contract, endpoint: "/" + name, displayName: name, description: "Transcript" });
  const fresh = { ...contract, endpoint: "/transcript-new", description: "Transcript" };
  fetcher.mockImplementation(async (url: string) =>
    Response.json(String(url).includes("monid") ? { items: [fresh], cursor: null } : { results: [], models: [] }),
  );
  upsert(db(), [listing("transcript-old")], Date.now() - 2 * 86400000);
  const page = await search(db(), searchSchema.parse({ query: "subtitles" }), decisions(db()));
  expect(page.results).toHaveLength(2);
});
test("a large catalog of other platforms does not hide the one that was asked for", async () => {
  fetcher.mockImplementation(async () => Response.json({ items: [], results: [], models: [], cursor: null }));
  const listing = (name: string) => monid({ ...contract, endpoint: "/" + name, displayName: name, description: name });
  const others = Array.from({ length: 501 }, (_, i) => listing("video-other-" + i));
  const wanted = listing("tiktok-web-fetch_one_video");
  upsert(db(), [...others, wanted]);
  const find = async (query: string) =>
    (await search(db(), searchSchema.parse({ query }), decisions(db()))).results.map((r) => r.routeId);
  expect(await find("douyin video")).toEqual([wanted.routeId]);
  expect(await find("tiktok video")).toEqual([wanted.routeId]);
});
test("a route that matches every word through a synonym is not cut off by partial matches", async () => {
  fetcher.mockImplementation(async () => Response.json({ items: [], results: [], models: [], cursor: null }));
  const listing = (name: string) => monid({ ...contract, endpoint: "/" + name, displayName: name, description: name });
  const others = Array.from({ length: 501 }, (_, i) => listing("youtube-other-" + i));
  const wanted = listing("youtube-web-fetch_transcript");
  upsert(db(), [...others, wanted]);
  // No route matches "download", so the last one only matches in part.
  for (const query of ["youtube subtitles", "youtube transcript", "youtube subtitles download"]) {
    const page = await search(db(), searchSchema.parse({ query }), decisions(db()));
    expect(page.results[0]?.routeId).toBe(wanted.routeId);
  }
});
test("a related platform does not cut off the one that was asked for", async () => {
  fetcher.mockImplementation(async () => Response.json({ items: [], results: [], models: [], cursor: null }));
  const listing = (name: string) => monid({ ...contract, endpoint: "/" + name, displayName: name, description: name });
  const others = Array.from({ length: 501 }, (_, i) => listing("tiktok-video-detail-" + i));
  const wanted = listing("douyin-video-comments");
  upsert(db(), [...others, wanted]);
  const page = await search(db(), searchSchema.parse({ query: "douyin video detail" }), decisions(db()));
  expect(page.results[0]?.routeId).toBe(wanted.routeId);
  expect(page.results.length).toBeGreaterThan(1);
});
test("a platform that is only named in descriptions takes no places", async () => {
  fetcher.mockImplementation(async () => Response.json({ items: [], results: [], models: [], cursor: null }));
  const listing = (name: string, description: string) =>
    monid({ ...contract, endpoint: "/" + name, displayName: name, description });
  const others = Array.from({ length: 1100 }, (_, i) => listing("other-" + i, "Export a YouTube video transcript"));
  const wanted = listing("youtube-video", "YouTube video");
  upsert(db(), [...others, wanted]);
  const page = await search(db(), searchSchema.parse({ query: "youtube video subtitles" }), decisions(db()));
  expect(page.results.map((r) => r.routeId)).toEqual([wanted.routeId]);
});
test.each(["ig直播", "ig live"])("a known task word is not corrected to another word (%s)", async (query) => {
  fetcher.mockImplementation(async () => Response.json({ items: [], results: [], models: [], cursor: null }));
  const listing = (name: string) =>
    monid({ ...contract, endpoint: "/instagram-" + name, displayName: "Instagram " + name, description: name });
  upsert(db(), [listing("like"), listing("user")]);
  const page = await search(db(), searchSchema.parse({ query }), decisions(db()));
  expect(page.corrected ?? "").not.toContain("like");
  expect(page.results.map((r) => r.directHits)).toEqual([1, 1]);
});
test("private guardian only, default call previews without making a reservation", async () => {
  setup();
  const action = createAction({ name: "call" } as never, { appContext: ctx() } as never);
  for (const actor of [
    undefined,
    { actorKind: "visitor" },
    { actorKind: "guardian", channelContext: { threadType: "group" } },
  ]) {
    setCurrentActionContextResolver(() => actor as never);
    expect((await action.execute(args)).status).toBe("error");
  }
  expect(fetcher).not.toHaveBeenCalled();
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  reply(contract);
  expect(await action.execute({ routeId: args.routeId, input })).toMatchObject({
    status: "ok",
    data: { status: "preview" },
  });
  expect(history(db()).recent).toHaveLength(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("approve an exact request once, recheck quote and reject stale or replayed approval", async () => {
  setup();
  configure({ autoBelowUsd: 0.004 });
  reply(contract);
  const r = await call(db(), args, "agent");
  expect(r.status).toBe("approval");
  expect(budget(db()).daily.heldUsd).toBe(0);
  const pending = history(db()).pending[0]!;
  expect(pending.call.input).toEqual(input);
  expect(JSON.stringify(db().select().from(runs).all())).not.toContain(input.url);
  reply({ ...contract, price: price(0.005) });
  await expect(resolveApproval(db(), pending.runId, true)).rejects.toThrow(/quote changed/);
  reply(contract);
  reply(done);
  expect(await resolveApproval(db(), pending.runId, true)).toMatchObject({ status: "ok", data: done.output });
  await expect(resolveApproval(db(), pending.runId, true)).rejects.toThrow();
  expect(await call(db(), args, "ui")).toMatchObject({ status: "ok" });
  await expect(call(db(), { ...args, input: { url: input.url + "0" } }, "ui")).rejects.toThrow(/request ID/);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(budget(db()).daily.spentUsd).toBe(0.003);
});
test("rotation invalidates an approval, and rejection never submits", async () => {
  setup();
  reply(contract);
  await call(db(), args, "ui");
  const [{ runId }] = history(db()).pending;
  setAccount(db(), "monid", "new-test-credential", true);
  reply(contract);
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/changed/);
  expect(await resolveApproval(db(), runId, false)).toMatchObject({ status: "rejected" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test.each([
  "dailyUsd",
  "weeklyUsd",
])("atomic %s reservation prevents simultaneous overcommit", async (limit) => {
  setup();
  configure({ [limit]: 0.004 });
  reply(contract);
  reply(contract);
  reply({ ...done, status: "RUNNING" });
  const results = await Promise.allSettled([
    call(db(), args, "ui"),
    call(db(), { ...args, requestId: "second" }, "agent"),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(budget(db()).daily.heldUsd).toBe(0.004);
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  reply(done);
  const runId = history(db()).recent[0]!.runId;
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    actualUsd: 0.003,
    data: { title: "Hello" },
  });
  expect(budget(db()).weekly.heldUsd).toBe(0);
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok" });
  expect(fetcher).toHaveBeenCalledTimes(4);
});
test("unknown submission holds the entire ceiling and retries reuse the run", async () => {
  setup();
  configure();
  reply(contract);
  expect(await call(db(), args, "ui")).toMatchObject({ status: "unknown" });
  expect(await call(db(), args, "ui")).toMatchObject({ status: "unknown" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).weekly.heldUsd).toBe(0.004);
  expect(budget(db()).monidReceiptPending).toBe(true);
});
test.each(["automatic", "approved"])("a lost %s Monid response gates reads until reconciliation", async (mode) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setup();
  configure();
  const request = { ...args, approvalOnly: mode === "approved" };
  reply(contract);
  if (request.approvalOnly) {
    expect(await call(db(), request, "agent")).toMatchObject({ status: "approval" });
    reply(contract);
  }
  const lost = new ReadableStream({
    start(controller) {
      controller.error(new Error("Lost response body"));
    },
  });
  fetcher.mockResolvedValueOnce(new Response(lost));
  const first = request.approvalOnly
    ? await resolveApproval(db(), history(db()).pending[0]!.runId, true)
    : await call(db(), request, "agent");
  expect(first).toMatchObject({ status: "unknown", actualUsd: null, canSettle: true });
  expect(await call(db(), request, "agent")).toMatchObject({ runId: first.runId, status: "unknown" });
  expect(budget(db())).toMatchObject({ monidReceiptPending: true, daily: { heldUsd: 0.004 } });
  vi.setSystemTime(Date.now() + 8 * 86400000);
  reply(contract);
  expect(await call(db(), { ...args, requestId: "next" }, "agent")).toMatchObject({
    status: "approval",
    approvalReason: "An earlier Monid charge is unverified",
  });
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  expect((await api("settle", { runId: first.runId, actualUsd: 0.003 })).status).toBe(200);
  expect(budget(db()).monidReceiptPending).toBe(false);
  reply(contract);
  reply(done);
  expect(await call(db(), { ...args, requestId: "after" }, "agent")).toMatchObject({ status: "ok" });
});
test("rejects unreviewed parameters, changed required inputs and over-ceiling prices", async () => {
  setup();
  configure();
  reply(contract);
  await expect(call(db(), { ...args, input: { ...input, cookie: "bad" } }, "agent")).rejects.toThrow(
    /listed/,
  );
  reply({ ...contract, input: { body: { ...contract.input.body, required: ["url", "other"] } } });
  await expect(call(db(), args, "agent")).rejects.toThrow();
  reply(contract);
  await expect(call(db(), { ...args, maxCostUsd: 0.002 }, "agent")).rejects.toThrow(/ceiling/);
  expect(() => checkUrl("https://douyin.com.evil.test/", ["douyin.com"])).toThrow();
  expect(history(db()).recent).toHaveLength(0);
});
test("treg uses gateway-only token, approval and response headers for charges", async () => {
  setup("treg");
  const request = { ...args, routeId: treg(routed).routeId, input: { video_id: "1234" } };
  reply({ endpoint: routed });
  configure({ dailyUsd: 2 });
  await expect(call(db(), request, "ui")).rejects.toThrow(/ceiling/);
  configure({ dailyUsd: null });
  reply({ endpoint: routed });
  await call(db(), request, "agent");
  reply({ endpoint: routed });
  reply({ cost: 90 }, { "X-Treg-Cost-Micro": "1300", "X-Treg-Served-By": "tikhub" });
  expect(await resolveApproval(db(), history(db()).pending[0]!.runId, true)).toMatchObject({
    actualUsd: 0.0013,
    provider: "tikhub",
  });
  const headers = fetcher.mock.calls.at(-1)?.[1].headers;
  expect(headers["X-Treg-Token"]).toBe(key);
  expect(headers.Authorization).toBeUndefined();
});
test("fal uses one approved queue submission, then fetches status and result on fixed origins", async () => {
  setup("fal");
  const request = { ...args, routeId: fal(model).routeId, input: { prompt: "red boat" } };
  for (let i = 0; i < 2; i++) {
    reply({ models: [model] });
    reply({
      prices: [{ endpoint_id: model.endpoint_id, unit_price: 0.003, unit: "megapixels", currency: "USD" }],
    });
  }
  reply({ request_id: "remote-1", status_url: "https://other.test/" });
  await call(db(), request, "ui");
  const runId = history(db()).pending[0]!.runId;
  expect(await resolveApproval(db(), runId, true)).toMatchObject({ status: "pending" });
  reply({ request_id: "remote-1", status: "COMPLETED" });
  reply({ images: ["test"] });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    actualUsd: null,
    data: { images: ["test"] },
  });
  expect(fetcher.mock.calls.filter(([, v]) => v.method === "POST")).toHaveLength(1);
  expect(fetcher.mock.calls.every(([u]) => /^https:\/\/(api.fal.ai|queue.fal.run)\//.test(u))).toBe(true);
});
test("the daily routine is idempotent, keyless and independent of model invocations", async () => {
  const context = ctx(),
    listRoutines = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ actionName: "api-hub:sync" }]);
  const hook = createHook({ appContext: { ...context, listRoutines } } as never);
  fetcher.mockImplementation(async (url: string) =>
    Response.json(
      url.includes("monid")
        ? { items: [contract] }
        : url.includes("fal.ai")
          ? { models: [model] }
          : { results: [routed] },
    ),
  );
  await hook.onAppStarted({} as never);
  await hook.onAppStarted({} as never);
  expect(context.runAction).toHaveBeenCalledTimes(1);
  expect(context.runAction).toHaveBeenCalledWith(
    "system:create_routine",
    expect.objectContaining({ actionName: "api-hub:sync" }),
  );
  expect(connections(db()).map((c) => c.count)).toEqual([1, 1, 1]);
  expect(
    fetcher.mock.calls.every(
      ([url, o]) =>
        o.method === "GET" &&
        !o.headers.Authorization &&
        !o.headers["X-Treg-Token"] &&
        !url.includes("queue."),
    ),
  ).toBe(true);
  fetcher.mockRejectedValue(new Error());
  await synchronize(db(), "monid", true);
  expect(connections(db())[1]).toMatchObject({ count: 1, error: expect.any(String) });
});
test("billing boundaries follow local Monday and DST", () => {
  const d = periods(Date.parse("2026-03-09T03:59Z"), "America/New_York");
  expect(new Date(d.daily).toISOString()).toBe("2026-03-08T05:00:00.000Z");
  expect(new Date(d.weekly).toISOString()).toBe("2026-03-02T05:00:00.000Z");
});

test("a model family and version are independent from the platform and the operator", () => {
  const f = fal({
    endpoint_id: "bytedance/seedance-2.5/text-to-video",
    metadata: { category: "text-to-video", display_name: "Seedance 2.5" },
  });
  const m = monid({
    ...contract,
    provider: "bytedance",
    endpoint: "/v1/video/seedance-2.5",
    displayName: "Seedance 2.5 Video",
  });
  const t = treg({
    ...routed,
    id: "openrouter.video-gen.seedance-2-5",
    provider: "openrouter",
    name: "ByteDance: Seedance 2.5",
    kind: "model",
  });
  for (const route of [f, m, t]) expect(route).toMatchObject({ model: "seedance", version: "2.5" });
  expect(f.provider).toBe("unknown");
  expect(t).toMatchObject({ provider: "openrouter", inferenceProvider: null });
  expect(new Set([f, m, t].map((r) => r.routeId)).size).toBe(3);
});
test("frequency counts only successful local runs completed within 30 days", async () => {
  setup();
  configure();
  reply(contract);
  reply(done);
  await call(db(), args, "ui");
  const row = db().select().from(runs).get()!;
  db()
    .insert(runs)
    .values([
      { ...row, id: "old", requestId: "old", completed: Date.now() - 31 * 86400000 },
      { ...row, id: "failed", requestId: "failed", status: "failed" },
    ])
    .run();
  reply(contract);
  const results = await search(
    db(),
    searchSchema.parse({ query: "douyin.video.detail", filters: { gateway: "monid" } }),
    decisions(db()),
  );
  expect(results.results[0]).toMatchObject({
    uses: 1,
    operation: "douyin.video.detail",
    decisionHint: "auto",
  });
});
test("price mode overrides frequency only for equivalent routes, never for a different operation", async () => {
  const m = monid({
    ...contract,
    provider: "tikhub",
    endpoint: "/api/v1/douyin/app/v3/fetch_one_video",
    method: "GET",
  });
  const direct = treg({
    provider: "tikhub",
    id: "tikhub.douyin-app-v3-fetch-one-video",
    capability: "douyin.video.detail",
    path: m.upstreamPath,
    kind: "data",
    method: "GET",
    cost: { currency: "USD", type: "per_call", unit: "call", usd: 0.001 },
    input: { queryParams: { aweme_id: { type: "string", required: true } } },
  });
  expect(direct.supported && m.supported).toBe(true);
  const { rank } = await import("../src/lib/catalog");
  const meta = {
    availability: "callable",
    decisionHint: "approval",
    exact: true,
    primaryHits: 3,
    matches: 3,
    reason: "",
  };
  const rows = [
    { ...m, ...meta, uses: 5 },
    { ...direct, ...meta, uses: 1 },
  ];
  const field = rows[0]!.fields[0]!;
  const constrained = (index: number, changes: object) => ({
    ...rows[index]!,
    fields: [{ ...field, ...changes }],
  });
  for (const [left, right] of [
    [{ minLength: 15 }, { maxLength: 10 }],
    [{ pattern: "digits" }, { pattern: "url" }],
    [{ enum: ["a", "b"] }, { enum: ["c"] }],
    [{ minimum: 1 }, { maximum: 0 }],
  ])
    expect(rank([constrained(0, left), constrained(1, right)], "cheapest")[0]?.routeId).toBe(m.routeId);
  expect(
    rank([constrained(0, { enum: ["a", "b"] }), constrained(1, { enum: ["b", "a"] })], "cheapest")[0]
      ?.routeId,
  ).toBe(direct.routeId);
  const weaker = {
    ...rows[0]!,
    routeId: "related",
    relatedPlatform: "tiktok",
    supported: false,
    availability: "catalog_only",
    uses: 1000,
  };
  const unavailable = { ...weaker, routeId: "listing", relatedPlatform: undefined };
  const all = [weaker, ...rows, unavailable];
  expect(rank(all, "cheapest").map((e) => e.routeId)).toEqual([
    direct.routeId,
    m.routeId,
    "listing",
    "related",
  ]);
  expect(rank(all, "default").map((e) => e.routeId)).toEqual([
    m.routeId,
    direct.routeId,
    "listing",
    "related",
  ]);
  expect(rank(rows, "default")[0]?.routeId).toBe(m.routeId);
  expect(rank(rows, "cheapest")[0]?.routeId).toBe(direct.routeId);
  expect(rank([{ ...rows[1]!, primaryHits: 1, uses: 100 }, rows[0]!], "cheapest")[0]?.routeId).toBe(
    m.routeId,
  );
});
test("an overage pauses automatic submissions and the result redacts echoed credentials", async () => {
  setup();
  configure();
  reply(contract);
  reply({ ...done, billing: { actualCost: price(0.006).amount }, output: { token: key } });
  const r = await call(db(), args, "agent");
  expect(JSON.stringify(r)).not.toContain(key);
  expect(policy(db()).paused).toBe(true);
  reply(contract);
  await expect(call(db(), { ...args, requestId: "other" }, "agent")).rejects.toThrow(/paused/);
});
test("pending requests expire, with no remaining approval payload", async () => {
  setup();
  reply(contract);
  await call(db(), args, "agent");
  const row = history(db()).pending[0]!;
  vi.useFakeTimers();
  vi.setSystemTime(row.created + 16 * 60000);
  await expect(resolveApproval(db(), row.runId, true)).rejects.toThrow(/expired/);
  expect(history(db()).recent[0]?.status).toBe("expired");
  expect(db().select().from(runs).get()?.approval).toBeNull();
});
test("preserves known constraints on a new route, including typed operation inputs", async () => {
  upsert(db(), [item]);
  const result = await api("search", { query: "抖音视频详情", filters: { gateway: "monid" } });
  expect((await result.json()).results[0]).toMatchObject({
    operation: "douyin.video.detail",
    priceUsd: 0.004,
    fields: [{ name: "url", type: "string", required: true }],
  });
  expect(fetcher).not.toHaveBeenCalled();
});

test("a preview enforces the request ceiling without submitting", async () => {
  setup();
  configure();
  reply(contract);
  expect(await call(db(), { ...args, dryRun: true, maxCostUsd: 0.002 }, "ui")).toMatchObject({
    status: "preview",
    decision: { allowed: false, auto: false },
  });
  expect(history(db()).recent).toHaveLength(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("changing spending policy invalidates an outstanding approval", async () => {
  setup();
  reply(contract);
  await call(db(), args, "agent");
  const [{ runId }] = history(db()).pending;
  configure({ weeklyUsd: 1 });
  reply(contract);
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/policy/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test("a resumed scan keeps the previous index after an outage and retries the interrupted page", async () => {
  reply({ items: [contract], cursor: "page2" });
  await synchronize(db(), "monid");
  expect(connections(db())[1]).toMatchObject({ count: 1, error: expect.any(String) });
  reply({ items: [contract] });
  reply({ items: [{ ...contract, endpoint: "/douyin/video_stats" }] });
  fetcher.mockImplementation(async () => Response.json({ items: [] }));
  await synchronize(db(), "monid");
  expect(fetcher.mock.calls[3]![0]).toContain("cursor=page2");
  expect(connections(db())[1]).toMatchObject({ count: 2, error: null });
});
test("explicitly removed treg listings stay discoverable but cannot be submitted", async () => {
  upsert(db(), [treg(routed)], Date.now() - 8 * 86400000);
  fetcher.mockImplementation(async (url: string) =>
    url.includes("/endpoints/") ? new Response(null, { status: 410 }) : Response.json({ results: [] }),
  );
  await synchronize(db(), "treg");
  const r = await search(
    db(),
    searchSchema.parse({ query: "douyin.video.detail", filters: { gateway: "treg" } }),
    decisions(db()),
  );
  expect(r.results[0]).toMatchObject({ availability: "catalog_only", supported: false });
  expect(r.results[0]?.limitations).toContain("Listing unavailable at last check.");
});
test("only public subject tokens leave the instance during a miss", async () => {
  await search(db(), searchSchema.parse({ query: "seedance my-private-project" }), decisions(db()));
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const [url, options] of fetcher.mock.calls) {
    expect(url).toContain("seedance");
    expect(url).not.toMatch(/private|project/);
    expect(options.method).toBe("GET");
  }
});

const seedance = {
  endpoint_id: "bytedance/seedance-2.5/text-to-video",
  metadata: { display_name: "Seedance 2.5", category: "text-to-video", status: "active" },
};
const seedanceRate = { endpoint_id: seedance.endpoint_id, currency: "USD", unit_price: 0.05, unit: "second" };
const falQuery = { query: "Seedance 2.5", filters: { gateway: "fal" } };

test("fal account rates agree across agent search and inspect without enabling catalog-only calls", async () => {
  setup("fal");
  const { routeId } = fal(seedance);
  upsert(db(), [fal(seedance)]);
  reply({ prices: [seedanceRate] });
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  const action = createSearch({ name: "search" } as never, { appContext: ctx() } as never);
  const expected = { routeId, priceUsd: 0.05, unit: "second", supported: false, fixed: false };
  expect(await action.execute(falQuery)).toMatchObject({
    status: "ok",
    data: { results: [{ ...expected, availability: "catalog_only" }], issues: [] },
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, options] = fetcher.mock.calls[0]!;
  expect(new URL(url).pathname).toBe("/v1/models/pricing");
  expect(options.headers.Authorization).toBe("Key " + key);
  for (let i = 0; i < 2; i++) {
    reply({ models: [seedance] });
    reply({ prices: [seedanceRate] });
  }
  expect(await (await api("inspect", { routeId })).json()).toMatchObject({ entry: expected });
  await expect(call(db(), { ...args, routeId, input: {} }, "agent")).rejects.toThrow(/executable/);
  expect(fetcher.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  expect(history(db()).recent).toHaveLength(0);
});

test("fal catalog prices cannot overwrite the inspected FLUX rate or change execution rights", async () => {
  setup("fal");
  upsert(db(), [fal(seedance)]);
  falInspection();
  reply({ prices: [seedanceRate, { ...seedanceRate, endpoint_id: model.endpoint_id }] });
  const page = await search(db(), searchSchema.parse({ query: "fal" }), decisions(db()));
  expect(page.results).toMatchObject([
    { nativeId: model.endpoint_id, supported: true, priceUsd: 0.003, unit: "megapixels", decisionHint: "approval" },
    { nativeId: seedance.endpoint_id, supported: false, priceUsd: 0.05, unit: "second" },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(new URL(fetcher.mock.calls[2]![0]).searchParams.getAll("endpoint_id")).toEqual([seedance.endpoint_id]);
});

test("fal prices only the visible page by endpoint ID without caching account rates", async () => {
  const variants = Array.from({ length: 20 }, (_, i) =>
    fal({ ...seedance, endpoint_id: seedance.endpoint_id + "/v" + i }),
  );
  upsert(db(), variants);
  const page = () =>
    search(db(), searchSchema.parse({ ...falQuery, limit: 8, offset: 3 }), decisions(db()));
  const before = await page();
  const ids = before.results.map((e) => e.nativeId);
  expect(ids).toHaveLength(8);
  expect(fetcher).not.toHaveBeenCalled();
  setAccount(db(), "fal", key, true);
  reply({
    prices: [
      { ...seedanceRate, endpoint_id: ids[7], unit_price: 0.09 },
      { ...seedanceRate, endpoint_id: ids[2], currency: "EUR" },
      { ...seedanceRate, endpoint_id: ids[1], unit_price: "invalid" },
      { ...seedanceRate, endpoint_id: ids[0], unit_price: 0 },
      seedanceRate,
    ],
  });
  const priced = await page();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(new URL(fetcher.mock.calls[0]![0]).searchParams.getAll("endpoint_id")).toEqual(ids);
  expect(priced.results.map((e) => e.nativeId)).toEqual(ids);
  expect(priced.results.map((e) => e.priceUsd)).toEqual([0, null, null, null, null, null, null, 0.09]);
  expect(priced.nextOffset).toBe(11);
  setAccount(db(), "fal", undefined, false);
  expect((await page()).results).toEqual([]);
  setAccount(db(), "fal", null, true);
  expect(await page()).toEqual(before);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("a fal pricing outage keeps catalog-only search results available", async () => {
  setup("fal");
  upsert(db(), [fal(seedance)]);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const page = await api("search", falQuery);
  expect(await page.json()).toMatchObject({
    results: [{ priceUsd: null, unit: "unknown", availability: "catalog_only", supported: false }],
    issues: ["fal pricing"],
  });
});

test("model variants with identical scores give each gateway a place on the first page", async () => {
  const metadata = { display_name: "Seedance 2.5", category: "text-to-video" };
  const variants = ["flash", "standard", "us", "draft"].map((mode) =>
    fal({ metadata, endpoint_id: "bytedance/seedance-2.5/" + mode + "/text-to-video" }),
  );
  const alternate = monid({
    ...contract,
    provider: "bytedance",
    endpoint: "/v1/video/seedance-2.5",
    displayName: "Seedance 2.5",
  });
  const routedModel = treg({
    ...routed,
    id: "openrouter.video-gen.seedance-2-5",
    provider: "openrouter",
    name: "ByteDance: Seedance 2.5",
    kind: "model",
  });
  upsert(db(), [...variants, alternate, routedModel]);
  const first = await search(db(), searchSchema.parse({ query: "Seedance 2.5", limit: 3 }), decisions(db()));
  expect(first.results.map((r) => r.gateway)).toEqual(["fal", "monid", "treg"]);
  expect(first.nextOffset).toBe(3);
  expect(first.total).toBe(variants.length + 2);
  expect(fetcher).not.toHaveBeenCalled();
  const next = await search(
    db(),
    searchSchema.parse({ query: "Seedance 2.5", limit: 3, offset: 3 }),
    decisions(db()),
  );
  expect(new Set([...first.results, ...next.results].map((r) => r.routeId)).size).toBe(6);
});
test("English speech tasks share a search entry with the Chinese alias", () => {
  expect(words("语音转文字")).toEqual(words("speech-to-text"));
  expect(words("Whisper 语音转文字")).toEqual(["whisper", "transcription"]);
  expect(words("x.com posts")).not.toContain("twitter");
});

test("a zero treg gateway receipt leaves possible upstream charges unconfirmed", async () => {
  setup("treg");
  reply({ endpoint: routed });
  await call(db(), { ...args, routeId: treg(routed).routeId, input: { video_id: "1212" } }, "agent");
  reply({ endpoint: routed });
  reply({ video: {} }, { "X-Treg-Cost-Micro": "0" });
  expect(await resolveApproval(db(), history(db()).pending[0]!.runId, true)).toMatchObject({
    status: "ok",
    actualUsd: null,
  });
  expect(budget(db()).daily.unconfirmed).toBe(1);
});
test("an interrupted submission cannot be replayed after recovery", async () => {
  // Keep the interrupted submission and its recovery in the same budget day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
  setup();
  configure({ timeZone: "UTC" });
  reply(contract);
  await call(db(), args, "ui");
  db()
    .update(runs)
    .set({ status: "submitting", submitted: Date.now() - 3 * 60000 })
    .run();
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1 });
});

test.each([
  "offline",
  "changed",
])("live details on page one cannot move routes across offsets (%s)", async (issue) => {
  setup();
  const second = monid({
    ...contract,
    provider: "tikhub",
    endpoint: "/api/v1/douyin/app/v3/fetch_one_video",
    method: "GET",
  });
  expect(second.supported).toBe(true);
  upsert(db(), [second]);
  fetcher.mockImplementation(async (_url, request) => {
    if (JSON.parse(request.body).provider === contract.provider) {
      if (issue === "offline") throw new Error("Offline");
      return Response.json({ ...contract, status: "disabled" });
    }
    return Response.json({
      ...contract,
      provider: second.provider,
      endpoint: second.upstreamPath,
      method: "GET",
      input: {
        queryParams: { type: "object", properties: { aweme_id: { type: "string" } }, required: ["aweme_id"] },
      },
    });
  });
  const page = (offset: number) =>
    search(
      db(),
      searchSchema.parse({ query: "douyin.video.detail", limit: 1, offset, filters: { gateway: "monid" } }),
      decisions(db()),
    );
  const first = await page(0);
  expect(first.nextOffset).toBe(1);
  const next = await page(first.nextOffset!);
  expect(first.results[0]?.availability).toBe("callable");
  expect([first.results[0]?.routeId, next.results[0]?.routeId]).toEqual([second.routeId, item.routeId]);
  expect(next.results[0]?.availability).toBe("catalog_only");
  if (issue === "offline") expect(first.issues).toContain("monid detail");
  expect(next.nextOffset).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(4);
});

test("only an authenticated platform inspection permits auto-approval under all three limits", async () => {
  setup();
  configure({ dailyUsd: 0.004, weeklyUsd: 0.004 });
  expect(decisions(db())(item).availability).toBe("blocked");
  const capped = { ...args, maxCostUsd: 0.004 };
  reply(contract);
  expect(await call(db(), { ...capped, dryRun: true }, "agent")).toMatchObject({
    decision: { auto: true, bounded: true, allowed: true },
    entry: { biller: "Monid" },
  });
  reply(contract);
  reply({ ...done, cost: price(0.004).amount, billing: undefined });
  expect(await call(db(), capped, "agent")).toMatchObject({ status: "ok", actualUsd: 0.004 });
  const submissions = fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run");
  expect(submissions).toHaveLength(1);
  expect(JSON.parse(submissions[0]![1].body)).toMatchObject({ maxCost: 0.004 });
  expect(budget(db()).daily.remainingUsd).toBe(0);
  expect(budget(db()).weekly.remainingUsd).toBe(0);
  reply(contract);
  await expect(call(db(), { ...args, requestId: "over-budget" }, "agent")).rejects.toThrow(
    /remaining budget/,
  );
});

test.each([
  { byok: { enabled: true, fallback: false } },
  { byok: { enabled: true, fallback: true } },
  { byok: null },
  { byok: { enabled: false } },
  { credentialSource: "workspace" },
  { tags: undefined },
])("Monid workspace or ambiguous inspection %j cannot authorize automatic or capped calls", async (inspection) => {
  setup();
  configure();
  const unverified = { ...contract, ...inspection };
  expect(decisions(db())(item).decisionHint).toBe("approval");
  reply(unverified);
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({
    decision: { auto: false, bounded: false },
  });
  reply(unverified);
  await expect(call(db(), { ...args, maxCostUsd: 1 }, "agent")).rejects.toThrow(/ceiling/);
  configure({ dailyUsd: 1 });
  reply(unverified);
  await expect(call(db(), args, "agent")).rejects.toThrow(/ceiling/);
  configure({ dailyUsd: null, weeklyUsd: 1 });
  reply(unverified);
  await expect(call(db(), args, "agent")).rejects.toThrow(/ceiling/);
  configure({ weeklyUsd: null });
  reply(unverified);
  expect(await call(db(), args, "agent")).toMatchObject({ status: "approval" });
  expect(fetcher.mock.calls.every(([url]) => url.endsWith("/inspect"))).toBe(true);
});

test("unconfirmed workspace charges survive a zero Monid receipt and later budget changes", async () => {
  setup();
  configure();
  reply(workspace);
  await call(db(), args, "agent");
  const [{ runId }] = history(db()).pending;
  reply(workspace);
  reply({ ...done, credentialSource: "workspace", cost: price(0).amount, billing: undefined });
  expect(await resolveApproval(db(), runId, true)).toMatchObject({
    status: "ok",
    actualUsd: null,
    biller: expect.stringContaining("workspace"),
  });
  configure({ weeklyUsd: 1 });
  expect(budget(db()).weekly).toMatchObject({ unconfirmed: 1, remainingUsd: 0, heldUsd: 0.004 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "second" }, "agent")).rejects.toThrow(/unconfirmed|unknown/);
});

test("an unexpected workspace receipt cannot settle a verified charge as free", async () => {
  setup();
  configure();
  reply(contract);
  reply({
    ...done,
    credentialSource: "workspace",
    vendorReportedCost: price(0.009).amount,
    cost: price(0).amount,
    billing: undefined,
  });
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "ok", actualUsd: 0.009, biller: expect.stringContaining("workspace") });
  expect(budget(db()).daily.spentUsd).toBe(0.009);
  expect(policy(db()).paused).toBe(true);
});

test("an explicitly billed platform fallback retains the gateway charge", async () => {
  setup();
  configure();
  reply(contract);
  reply({
    ...done,
    credentialSource: "platform",
    byok: { credentialVersion: 1 },
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, { credentialSource: "platform" }],
    cost: price(0.003).amount,
    billing: undefined,
  });
  expect(await call(db(), args, "agent")).toMatchObject({
    status: "ok",
    actualUsd: 0.003,
    biller: "Monid (fallback)",
  });
});

test.each([
  [400, 400],
  [401, 401],
  [403, 403],
  [404, 404],
  [402, 502],
  [408, 408],
  [410, 410],
  [429, 429],
])("Monid provider HTTP %i retains the verified run and settles the charge", async (code, status) => {
  setup();
  configure();
  reply(contract);
  const receipt = {
    ...done,
    providerResponse: { httpStatus: code },
    cost: price(0.002).amount,
    billing: undefined,
  };
  fetcher.mockResolvedValueOnce(Response.json(receipt, { status }));
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ remoteId: done.runId, status: "failed", actualUsd: 0.002 });
  expect(budget(db()).weekly).toMatchObject({ spentUsd: 0.002, heldUsd: 0 });
  expect(await getRun(db(), history(db()).recent[0]!.runId)).toMatchObject({
    status: "failed",
    actualUsd: 0.002,
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test.each([
  {},
  { provider: "other" },
  { status: "RUNNING" },
  { providerResponse: { httpStatus: 500 } },
])("unverified non-2xx responses retain the reservation (%j)", async (change) => {
  setup();
  configure();
  reply(contract);
  const payload = Object.keys(change).length
    ? { ...done, providerResponse: { httpStatus: 404 }, ...change }
    : { message: "not found" };
  fetcher.mockResolvedValueOnce(Response.json(payload, { status: 404 }));
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});

test.each([
  [contract, workspace],
  [workspace, contract],
  [workspace, { ...workspace, byok: { enabled: true, fallback: true } }],
])("a source or fallback change invalidates a same-price approval (case %#)", async (before, after) => {
  setup();
  reply(before);
  await call(db(), args, "agent");
  reply(after);
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(/quote changed/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test.each([
  { byok: { credentialVersion: 1 } },
  { vendorCalls: [{ credentialSource: "workspace" }] },
  { vendorReportedCost: price(0.001).amount },
  { fallbackSkippedReason: "max_cost" },
  { fallbackEstimate: price(0.003).amount },
])("incomplete BYOK metadata is never a free platform receipt (%j)", async (evidence) => {
  setup();
  configure();
  reply({ ...contract, ...evidence });
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({
    decision: { auto: false, bounded: false },
  });
  reply(contract);
  reply({ ...done, ...evidence, cost: price(0).amount, billing: undefined });
  expect(await call(db(), args, "agent")).toMatchObject({ actualUsd: null });
  expect(budget(db()).daily.unconfirmed).toBe(1);
  expect(policy(db()).paused).toBe(true);
});
test("a verified zero-charge provider failure releases the reservation", async () => {
  setup();
  configure();
  reply(contract);
  fetcher.mockResolvedValueOnce(
    Response.json(
      { ...done, providerResponse: { httpStatus: 404 }, cost: price(0).amount, billing: undefined },
      { status: 404 },
    ),
  );
  expect(await call(db(), args, "ui")).toMatchObject({ status: "failed", actualUsd: 0 });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0, unconfirmed: 0 });
});

test("polling an upstream job with a zero gateway cost cannot turn it into a free run", async () => {
  setup();
  reply(workspace);
  await call(db(), args, "agent");
  const [{ runId }] = history(db()).pending;
  reply(workspace);
  reply({ ...done, status: "RUNNING", credentialSource: "workspace", billing: undefined });
  expect(await resolveApproval(db(), runId, true)).toMatchObject({ status: "pending" });
  reply({ ...done, cost: price(0).amount, billing: undefined });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: null });
  expect(budget(db()).daily.unconfirmed).toBe(1);
});

const inFlight = {
  runId: done.runId,
  provider: done.provider,
  endpoint: done.endpoint,
  status: "RUNNING",
  price: contract.price,
};
const platformAttempt = { credentialSource: "platform", httpStatus: 200 };
const usageQuote = { ...contract.price, type: "PER_RESULT" };
const refusedAttempt = { credentialSource: "workspace", outcome: "answered", httpStatus: 401 };
const failedAttempt = { credentialSource: "workspace", outcome: "answered", httpStatus: 503 };
test.each([
  [503, [failedAttempt]],
  [502, [{ ...failedAttempt, httpStatus: 402 }]],
  [429, [refusedAttempt, { ...platformAttempt, httpStatus: 429 }]],
] as const)("Monid verifies synchronous HTTP %i against the final vendor attempt", async (status, calls) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const workspace = calls.length === 1;
  const receipt = {
    ...done,
    output: undefined,
    billing: undefined,
    providerResponse: { error: "Unavailable" },
    vendorCalls: calls,
    cost: price(workspace ? 0 : 0.002).amount,
    vendorReportedCost: workspace ? price(0.002).amount : undefined,
  };
  fetcher.mockResolvedValueOnce(Response.json(receipt, { status }));
  const result = await call(db(), args, "agent");
  const expected = { status: "failed", remoteId: done.runId, actualUsd: 0.002, canSettle: false };
  expect(result).toMatchObject(expected);
  expect(await getRun(db(), result.runId)).toMatchObject(expected);
  expect(await call(db(), args, "agent")).toMatchObject(expected);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.002, remainingUsd: 0.006 });
});

test.each([
  { providerResponse: { httpStatus: 500 } },
  { vendorCalls: [{ ...failedAttempt, httpStatus: 500 }] },
  { vendorCalls: [{ ...failedAttempt, httpStatus: "503" }] },
  { vendorCalls: [{ ...failedAttempt, outcome: "timed_out" }] },
  { vendorCalls: [failedAttempt, platformAttempt], vendorReportedCost: undefined },
  { credentialSource: "platform" },
  { status: "RUNNING" },
  { provider: "other" },
])("Monid rejects conflicting synchronous vendor evidence (case %#)", async (change) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const receipt = {
    ...done,
    billing: undefined,
    vendorCalls: [failedAttempt],
    vendorReportedCost: price(0.002).amount,
    ...change,
  };
  fetcher.mockResolvedValueOnce(Response.json(receipt, { status: 503 }));
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, spentUsd: 0, remainingUsd: 0 });
});

test.each([
  [[failedAttempt], { error: "Unavailable" }, "failed"],
  [[failedAttempt], {}, "failed"],
  [[failedAttempt], { httpStatus: 200 }, "ok"],
  [[refusedAttempt, platformAttempt], {}, "ok"],
  [[refusedAttempt, platformAttempt], { httpStatus: 503 }, "failed"],
  [[refusedAttempt, { ...platformAttempt, httpStatus: 503 }], {}, "failed"],
  [[refusedAttempt, { credentialSource: "platform" }], {}, "ok"],
  [[{ credentialSource: "workspace" }], { error: "Unavailable" }, "failed"],
  [[{ ...failedAttempt, httpStatus: 402 }], {}, "failed"],
  [[{ credentialSource: "workspace", outcome: "timed_out" }], {}, "failed"],
] as const)("Monid classifies the final vendor attempt without changing its bill (case %#)", async (
  vendorCalls,
  providerResponse,
  status,
) => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const vendor = vendorCalls.length === 1;
  reply({
    ...done,
    vendorCalls,
    providerResponse,
    output: undefined,
    billing: undefined,
    cost: price(vendor ? 0 : 0.003).amount,
    vendorReportedCost: vendor ? price(0.002).amount : undefined,
  });
  expect(await getRun(db(), runId)).toMatchObject({ status, actualUsd: vendor ? 0.002 : 0.003 });
  expect(budget(db()).daily.heldUsd).toBe(0);
  reply(contract);
  const page = await search(
    db(),
    searchSchema.parse({ query: item.operation, filters: { gateway: "monid" } }),
    decisions(db()),
  );
  expect(page.results[0]?.uses).toBe(status === "ok" ? 1 : 0);
});

test("upgrading retains ambiguous Monid submissions only", async () => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const row = find(db(), runId);
  const lost = { ...row, status: "unknown" as const, remoteId: null };
  db().insert(runs).values([
    { ...lost, id: "lost", requestId: "lost" },
    { ...lost, id: "paid", requestId: "paid", actual: 3000 },
    { ...lost, id: "other", requestId: "other", gateway: "fal" },
  ]).run();
  applyMigration(sqlite.sqlite, "0009_monid_unverified_receipts");
  const rows = db().select().from(runs).all();
  expect(rows.filter((r) => r.monidPollState).map((r) => r.id)).toEqual(["lost"]);
  expect(budget(db()).monidReceiptPending).toBe(true);
  expect((await api("settle", { runId: "lost", actualUsd: 0 })).status).toBe(200);
  expect(budget(db()).monidReceiptPending).toBe(false);
});

const workspaceBackfills = ["0009_monid_unverified_receipts", "0010_monid_workspace_failures"];
test.each(workspaceBackfills)("%s protects pending workspace attempts from contradictory fallbacks", async (migration) => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const attempted = { ...find(db(), runId), biller: "everyinfra (workspace key)", monidDispatchPossible: true };
  db().insert(runs).values([
    { ...attempted, id: "attempt", requestId: "attempt" },
    { ...attempted, id: "selected", requestId: "selected", monidDispatchPossible: false },
    { ...attempted, id: "settled", requestId: "settled", status: "failed", actual: 2000 },
    { ...attempted, id: "platform", requestId: "platform", biller: "Monid" },
    { ...attempted, id: "treg", requestId: "treg", gateway: "treg" },
  ]).run();
  applyMigration(sqlite.sqlite, migration);
  const rows = db().select().from(runs).all();
  expect(rows.filter((r) => r.monidWorkspaceMayCharge).map((r) => r.id)).toEqual(["attempt"]);
  reply({
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, platformAttempt],
  });
  expect(await getRun(db(), "attempt")).toMatchObject({ actualUsd: null, canSettle: true });
});

test("upgrading pending Monid jobs blocks further capped calls until settlement", async () => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.012 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const row = db().select().from(runs).get()!;
  db()
    .insert(runs)
    .values([
      { ...row, id: "paid", requestId: "paid", status: "ok", actual: 0 },
      { ...row, id: "other", requestId: "other", gateway: "fal", submitted: 0 },
    ])
    .run();
  expect(budget(db()).daily.remainingUsd).toBe(0.004);
  applyMigration(sqlite.sqlite, "0006_backfill_monid_ceiling");
  const migrated = db().select().from(runs).all();
  expect(migrated.filter((r) => r.monidCeilingLost).map((r) => r.id)).toEqual([runId]);
  for (const period of [budget(db()).daily, budget(db()).weekly])
    expect(period).toMatchObject({ unconfirmed: 1, remainingUsd: 0, heldUsd: 0.004 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/unknown/);
  reply(inFlight);
  await getRun(db(), runId);
  expect(budget(db()).daily.unconfirmed).toBe(1);
  reply(done);
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: 0.003 });
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 0, remainingUsd: 0.005, heldUsd: 0 });
});

const failPause = `CREATE TRIGGER fail_pause BEFORE UPDATE ON api_hub__settings
  BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`;
test.each(["pending", "final"])("a recovered %s receipt pauses even with available funds", async (stage) => {
  setup();
  configure({ dailyUsd: stage === "final" ? 0.02 : null });
  const before = budget(db());
  sqlite.sqlite.exec(failPause);
  reply(contract);
  if (stage === "pending")
    fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, price: usageQuote }, { status: 202 }));
  else reply({ ...done, billing: { actualCost: price(0.009).amount } });
  const { runId } = await call(db(), args, "agent");
  const recovered = budget(db());
  expect(recovered.policy.paused).toBe(true);
  expect(recovered.policyRevision).toBeGreaterThan(before.policyRevision);
  expect(recovered.daily.remainingUsd).toBe(stage === "final" ? 0.011 : null);
  expect(recovered.daily.spentUsd).toBe(stage === "final" ? 0.009 : 0);
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/paused/);
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  if (stage === "pending") {
    reply(done);
    expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003 });
  }
  const resume = { ...recovered.policy, paused: false, revision: recovered.policyRevision };
  expect((await api("policy", resume)).status).toBe(500);
  expect(policy(db()).paused).toBe(true);
  sqlite.sqlite.exec("DROP TRIGGER fail_pause");
  expect((await api("policy", { ...before.policy, revision: before.policyRevision })).status).toBe(409);
  expect(budget(db(), Date.now() + 8 * 86400000).policy.paused).toBe(true);
  expect((await api("policy", resume)).status).toBe(200);
  expect(policy(db()).paused).toBe(false);
  expect((await api("policy", resume)).status).toBe(409);
  reply(contract);
  reply({ ...done, runId: "next" });
  expect(await call(db(), { ...args, requestId: "next" }, "agent")).toMatchObject({ status: "ok" });
});

test("a second recovered pause invalidates a resume form opened after the first", async () => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  sqlite.sqlite.exec(failPause);
  reply({ ...inFlight, price: usageQuote });
  await getRun(db(), runId);
  const first = budget(db());
  reply({ ...done, billing: { actualCost: price(0.009).amount } });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: 0.009 });
  sqlite.sqlite.exec("DROP TRIGGER fail_pause");
  const second = budget(db());
  expect(second.policy.paused).toBe(true);
  expect(second.policyRevision).toBeGreaterThan(first.policyRevision);
  const stale = { ...first.policy, paused: false, revision: first.policyRevision };
  expect((await api("policy", stale)).status).toBe(409);
  expect(policy(db()).paused).toBe(true);
});

test("a recovered pause works before the first Budget save and survives another connection", async () => {
  const file = setupSharedAccount();
  reply(contract);
  const { runId } = await call(db(), args, "agent");
  sqlite.sqlite.exec(`CREATE TRIGGER fail_initial_pause BEFORE INSERT ON api_hub__settings
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  reply(contract);
  reply({ ...done, billing: { actualCost: price(0.009).amount } });
  expect(await resolveApproval(db(), runId, true)).toMatchObject({ actualUsd: 0.009 });
  const other = testDb(file, false);
  try {
    const current = budget(other.db.connection);
    expect(current.policy.paused).toBe(true);
    expect(current.policyRevision).toBeGreaterThan(0);
    sqlite.sqlite.exec("DROP TRIGGER fail_initial_pause");
    const resume = { ...current.policy, paused: false, revision: current.policyRevision };
    expect((await api("policy", { ...resume, revision: 0 })).status).toBe(409);
    expect((await api("policy", resume)).status).toBe(200);
    expect(policy(other.db.connection).paused).toBe(false);
  } finally {
    other.close();
  }
});

test("a capped call can use the remaining funds once a fixed acceptance is durable", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const accepted = Promise.withResolvers<Response>();
  const dispatched = Promise.withResolvers<void>();
  fetcher.mockImplementationOnce(() => {
    dispatched.resolve();
    return accepted.promise;
  });
  const first = call(db(), args, "agent");
  await dispatched.promise;
  expect(budget(db()).daily).toMatchObject({ remainingUsd: 0, unconfirmed: 1 });
  const next = { ...args, requestId: "next" };
  reply(contract);
  await expect(call(db(), next, "agent")).rejects.toThrow(/unknown/);
  accepted.resolve(Response.json(inFlight, { status: 202 }));
  expect(await first).toMatchObject({ status: "pending" });
  expect(budget(db()).daily).toMatchObject({ remainingUsd: 0.004, unconfirmed: 0 });
  reply(contract);
  reply({ ...done, runId: "other" });
  expect(await call(db(), next, "agent")).toMatchObject({ status: "ok", actualUsd: 0.003 });
});

test.each([
  { price: usageQuote },
  { cost: price(0.009).amount },
  { credentialSource: "workspace", vendorReportedCost: price(0.009).amount },
])("a failed pause on acceptance preserves the remote job and billing evidence (%j)", async (change) => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.012 });
  sqlite.sqlite.exec(failPause);
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, ...change }, { status: 202 }));
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "pending", remoteId: done.runId, actualUsd: null });
  expect(await call(db(), args, "agent")).toMatchObject({ runId: run.runId, status: "pending" });
  for (const period of [budget(db()).daily, budget(db()).weekly])
    expect(period).toMatchObject({ unconfirmed: 1, remainingUsd: 0, heldUsd: 0.004 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/unknown|paused/);
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run")).toHaveLength(1);
  sqlite.sqlite.exec("DROP TRIGGER fail_pause");
  reply({ ...done, cost: price(0).amount, billing: undefined });
  const result = await getRun(db(), run.runId);
  if ("price" in change) {
    expect(result).toMatchObject({ status: "ok", actualUsd: 0 });
  } else {
    expect(result).toMatchObject({ status: "ok", actualUsd: null, canSettle: true });
    expect((await api("settle", { runId: run.runId, actualUsd: 0.009 })).status).toBe(200);
  }
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 0, heldUsd: 0 });
});

test("a failed receipt and recovery write cannot leave a reusable Monid allowance", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  sqlite.sqlite.exec(`CREATE TRIGGER fail_run BEFORE UPDATE ON api_hub__runs
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, price: usageQuote }, { status: 202 }));
  await expect(call(db(), args, "agent")).rejects.toThrow();
  sqlite.sqlite.exec("DROP TRIGGER fail_run");
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 1, remainingUsd: 0, heldUsd: 0.004 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/unknown/);
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run")).toHaveLength(1);
});

test("uncapped automatic reads wait for an interrupted Monid submission to be reconciled", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setup();
  configure();
  sqlite.sqlite.exec(`CREATE TRIGGER fail_run BEFORE UPDATE ON api_hub__runs
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  reply(contract);
  reply({ ...done, billing: { actualCost: price(0.009).amount } });
  await expect(call(db(), args, "agent")).rejects.toThrow();
  sqlite.sqlite.exec("DROP TRIGGER fail_run");
  expect(budget(db()).monidReceiptPending).toBe(true);
  vi.setSystemTime(Date.now() + 180000);
  const { runId } = history(db()).recent[0]!;
  reply(contract);
  expect(await call(db(), { ...args, requestId: "next" }, "agent")).toMatchObject({ status: "approval" });
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run")).toHaveLength(1);
  expect((await api("settle", { runId, actualUsd: 0.009 })).status).toBe(200);
  expect(budget(db())).toMatchObject({ monidReceiptPending: false, policy: { paused: true } });
});

test.each([
  usageQuote,
  { ...contract.price, type: "METERED" },
  { ...contract.price, selectors: [] },
  { ...contract.price, amount: 0.004 },
  { ...contract.price, amount: { currency: "EUR", value: 0.004 } },
  price(0.004001),
  null,
  undefined,
])("an unbounded Monid acceptance freezes spending without changing the biller (%j)", async (quote) => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.02 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, price: quote }, { status: 202 }));
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({
    status: "pending",
    actualUsd: null,
    biller: "Monid",
    estimateUsd: 0.004,
    canSettle: false,
  });
  const paused = budget(db());
  expect(paused.policy.paused).toBe(true);
  for (const period of [paused.daily, paused.weekly]) {
    expect(period).toMatchObject({ heldUsd: 0.004, spentUsd: 0, remainingUsd: 0, unconfirmed: 1 });
  }
  reply(contract);
  await expect(call(db(), { ...args, requestId: "paused" }, "agent")).rejects.toThrow(/paused/);
  reply(inFlight);
  await getRun(db(), run.runId);
  expect(budget(db()).daily.unconfirmed).toBe(1);
  configure({ paused: false });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "limited" }, "agent")).rejects.toThrow(/unknown/);
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run")).toHaveLength(1);
  reply({ ...done, price: usageQuote, cost: price(0.012).amount, billing: undefined });
  expect(await getRun(db(), run.runId)).toMatchObject({ status: "ok", biller: "Monid", actualUsd: 0.012 });
  expect(budget(db()).weekly).toMatchObject({ heldUsd: 0, spentUsd: 0.012, remainingUsd: 0.008, unconfirmed: 0 });
});

test.each([
  [usageQuote, 0.004, true],
  [price(0.005), 0.01, true],
  [price(0.004), 0.001, false],
  [price(0.003), 0.001, false],
] as const)("Monid checks the poll price against the original hold (case %#)", async (quote, catalogRate, pause) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(inFlight, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  expect(policy(db()).paused).toBe(false);
  upsert(db(), [monid({ ...contract, price: price(catalogRate) })]);
  reply({ ...inFlight, price: quote });
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending", actualUsd: null });
  expect(policy(db()).paused).toBe(pause);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: pause ? 0 : 0.004 });
  reply({ ...done, billing: undefined, price: contract.price });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily.unconfirmed).toBe(pause ? 1 : 0);
});
test.each([
  { cost: price(0.009).amount },
  { billing: { actualCost: price(0.009).amount } },
  { billing: { reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 9000 } } },
  { cost: price(0).amount, billing: { actualCost: price(0.009).amount } },
])("a pending Monid overage pauses spending before settlement (%j)", async (charges) => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.012 });
  const before = budget(db());
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(inFlight, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  reply({ ...inFlight, ...charges });
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending", actualUsd: null, canSettle: false });
  const paused = budget(db());
  expect(paused.policy.paused).toBe(true);
  expect(paused.policyRevision).toBeGreaterThan(before.policyRevision);
  for (const period of [paused.daily, paused.weekly]) {
    expect(period).toMatchObject({ spentUsd: 0, heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
  }
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/paused/);
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  reply(inFlight);
  await getRun(db(), runId);
  expect(budget(db()).daily.remainingUsd).toBe(0);
  reply({ ...done, billing: undefined, cost: price(0.009).amount });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.009 });
  expect(budget(db()).weekly).toMatchObject({ spentUsd: 0.009, heldUsd: 0, remainingUsd: 0.003 });
});

test("a usage quote on a completed but unpriced run also keeps the original hold unconfirmed", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...done, billing: undefined, price: usageQuote });
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "ok", actualUsd: null, canSettle: true, biller: "Monid" });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 1, heldUsd: 0.004, remainingUsd: 0 });
  expect((await api("settle", { runId: run.runId, actualUsd: 0.002 })).status).toBe(200);
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 0, heldUsd: 0, remainingUsd: 0.006 });
});

test.each([0.004, 0.004001])("Monid compares a 202 charge of %s with the original reservation", async (cost) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, cost: price(cost).amount }, { status: 202 }));
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "pending", actualUsd: null, biller: "Monid" });
  expect(policy(db()).paused).toBe(cost > 0.004);
  expect(budget(db()).daily.remainingUsd).toBe(cost > 0.004 ? 0 : 0.004);
  reply({ ...done, billing: undefined, cost: price(0).amount });
  expect(await getRun(db(), run.runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});

test.each([{ cost: price(0.009).amount }, { price: usageQuote }])(
  "a failed pause during polling retains evidence even if the next quote looks safe (%j)",
  async (change) => {
    setup();
    configure({ dailyUsd: 0.008 });
    reply(contract);
    reply(inFlight);
    const { runId } = await call(db(), args, "agent");
    sqlite.sqlite.exec(failPause);
    reply({ ...inFlight, ...change });
    expect(await getRun(db(), runId)).toMatchObject({ status: "pending", actualUsd: null });
    expect(policy(db()).paused).toBe(true);
    expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
    sqlite.sqlite.exec("DROP TRIGGER fail_pause");
    reply(inFlight);
    expect(await getRun(db(), runId)).toMatchObject({ status: "pending", actualUsd: null });
    expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
  },
);
test.each([
  { vendorCalls: null },
  { vendorCalls: {} },
  { vendorCalls: "platform" },
  { vendorCalls: [null] },
  { vendorCalls: [{ httpStatus: 200 }, platformAttempt] },
  { vendorCalls: [{ credentialSource: "unknown" }, platformAttempt] },
  { vendorCalls: [platformAttempt, { httpStatus: 200 }] },
  { vendorCalls: [platformAttempt, { credentialSource: "other" }, platformAttempt] },
  { vendorCalls: [{ ...platformAttempt, httpStatus: "200" }] },
  { vendorCalls: [{ ...platformAttempt, outcome: "unrecognized" }] },
])("invalid Monid attempt history keeps both pending and final charges uncertain (%j)", async (history) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const evidence = { ...history, credentialSource: "platform", cost: price(0).amount };
  reply({ ...inFlight, ...evidence });
  const pending = await call(db(), args, "agent");
  expect(pending).toMatchObject({ status: "pending", actualUsd: null, biller: "Monid / workspace key" });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
  reply({ ...done, billing: undefined, cost: price(0).amount });
  expect(await getRun(db(), pending.runId)).toMatchObject({ status: "ok", actualUsd: null, canSettle: true });
  expect((await api("settle", { runId: pending.runId, actualUsd: 0 })).status).toBe(200);
  configure({ paused: false });
  reply(contract);
  reply({ ...done, billing: undefined, ...evidence });
  const final = await call(db(), { ...args, requestId: "next" }, "agent");
  expect(final).toMatchObject({
    status: "ok",
    actualUsd: null,
    canSettle: true,
    biller: "Monid / workspace key",
  });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "blocked" }, "agent")).rejects.toThrow(/paused/);
});
test.each([{}, { vendorCalls: [] }])("an ordinary Monid run can settle at zero (%j)", async (history) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...done, ...history, billing: undefined, cost: price(0).amount });
  expect(await call(db(), args, "agent")).toMatchObject({ actualUsd: 0, biller: "Monid" });
  expect(policy(db()).paused).toBe(false);
  expect(budget(db()).daily.remainingUsd).toBe(0.008);
});
test.each([
  { credentialSource: "platform" },
  { credentialSource: "platform", vendorCalls: [] },
  { credentialSource: "platform", vendorCalls: [platformAttempt] },
  { vendorCalls: [platformAttempt] },
])("the first Monid platform signal requires evidence of a refused workspace attempt (%j)", async (signal) => {
  setup();
  configure({ dailyUsd: 0.008 });
  const receipt = { ...done, ...signal, cost: price(0).amount, billing: undefined };
  reply(contract);
  reply({ ...inFlight, ...signal });
  const { runId } = await call(db(), args, "agent");
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ remainingUsd: 0, unconfirmed: 1 });
  reply(receipt);
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
  expect((await api("settle", { runId, actualUsd: 0 })).status).toBe(200);
  configure({ paused: false });
  reply(contract);
  reply(receipt);
  expect(await call(db(), { ...args, requestId: "direct" }, "agent")).toMatchObject({
    actualUsd: null,
    canSettle: true,
  });
  expect(policy(db()).paused).toBe(true);
});
test("a Monid poll revealing a workspace key pauses spending before the next automatic call", async () => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.012 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(inFlight, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  expect(budget(db()).daily.remainingUsd).toBe(0.004);
  reply({ ...inFlight, credentialSource: "workspace", vendorReportedCost: price(0.01).amount });
  const pending = await getRun(db(), runId);
  expect(pending).toMatchObject({
    status: "pending",
    biller: "everyinfra (workspace key)",
    actualUsd: null,
    remoteId: done.runId,
  });
  expect(policy(db()).paused).toBe(true);
  for (const period of [budget(db()).daily, budget(db()).weekly]) {
    expect(period).toMatchObject({ heldUsd: 0.004, spentUsd: 0, unconfirmed: 1, remainingUsd: 0 });
  }
  reply(contract);
  await expect(call(db(), { ...args, requestId: "second" }, "agent")).rejects.toThrow(/paused/);
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === "/v1/run")).toHaveLength(1);
  reply({ ...inFlight, status: "STOPPING", cost: price(0).amount });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "pending",
    biller: pending.biller,
    actualUsd: null,
  });
  reply({ ...done, billing: undefined, cost: price(0).amount });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: null, canSettle: true });
  configure({ paused: false });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "third" }, "agent")).rejects.toThrow(/unknown/);
  expect((await api("settle", { runId, actualUsd: 0.006 })).status).toBe(200);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.006, remainingUsd: 0.002 });
});

test.each([
  { byok: { credentialVersion: 1 } },
  { vendorCalls: [{ credentialSource: "workspace" }] },
  { vendorReportedCost: price(0.003).amount },
  { fallbackReason: "invalid_key" },
  { fallbackSkippedReason: "max_cost" },
  { fallbackEstimate: price(0.005).amount },
  { credentialSource: "platform", vendorCalls: [{ credentialSource: "workspace" }] },
])("in-flight workspace evidence %j cannot be cleared by a bare Monid receipt", async (evidence) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...inFlight, ...evidence, providerResponse: { httpStatus: 503 } });
  const pending = await call(db(), args, "agent");
  expect(pending).toMatchObject({
    status: "pending",
    actualUsd: null,
    biller: expect.stringContaining("workspace"),
  });
  expect(policy(db()).paused).toBe(true);
  reply({ ...done, cost: price(0).amount, billing: undefined });
  expect(await getRun(db(), pending.runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 1, heldUsd: 0.004, remainingUsd: 0 });
});

test("a Monid acceptance preserves key evidence but only a final vendor charge can settle it", async () => {
  setup();
  configure();
  reply(contract);
  const workspaceRun = { ...inFlight, credentialSource: "workspace" };
  fetcher.mockResolvedValueOnce(Response.json(workspaceRun, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  expect(policy(db()).paused).toBe(true);
  reply({
    ...workspaceRun,
    status: "COMPLETED",
    cost: price(0).amount,
    vendorReportedCost: price(0.003).amount,
  });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003 });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.003, unconfirmed: 0 });
});

test("dashboard and agent polls share one Monid lookup across SQLite connections", async () => {
  const file = "file:monid-polls?mode=memory&cache=shared";
  sqlite.close();
  sqlite = testDb(file);
  const other = testDb(file, false);
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const delayed = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => delayed.promise);
  const poll = api("get_run", { runId });
  reply({ ...done, billing: undefined, cost: price(0).amount });
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  const get = createGetRun({ name: "get_run" } as never, { appContext: { ...ctx(), db: other.db } } as never);
  let concurrent;
  try {
    concurrent = await get.execute({ runId });
    expect(budget(other.db.connection).daily).toMatchObject({ unconfirmed: 1, remainingUsd: 0 });
  } finally {
    delayed.resolve(Response.json({ ...inFlight, credentialSource: "workspace" }));
    other.close();
  }
  const pending = await (await poll).json();
  expect(concurrent).toMatchObject({ status: "ok", data: { status: "pending", actualUsd: null } });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(pending).toMatchObject({
    status: "pending",
    actualUsd: null,
    biller: expect.stringContaining("workspace"),
  });
  expect(policy(db()).paused).toBe(true);
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: null, canSettle: true });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "second" }, "agent")).rejects.toThrow(/paused/);
});

test.each([
  {},
  { vendorCalls: [{ credentialSource: "platform" }] },
  { byok: { credentialVersion: 1 } },
  { vendorCalls: [{ credentialSource: "workspace", httpStatus: 200 }, { credentialSource: "platform" }] },
])("a platform label alone cannot clear a possible workspace charge (%j)", async (extra) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...inFlight, credentialSource: "workspace" });
  const { runId } = await call(db(), args, "agent");
  reply({ ...done, credentialSource: "platform", cost: price(0).amount, billing: undefined, ...extra });
  expect(await getRun(db(), runId)).toMatchObject({
    actualUsd: null,
    canSettle: true,
    biller: expect.stringContaining("workspace"),
  });
  configure({ paused: false });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
});

test.each([
  { vendorReportedCost: price(0.009).amount },
  { credentialSource: "workspace", billedUnits: 1 },
  { credentialSource: "workspace", resultCount: 1 },
  { credentialSource: "workspace", outputSizeBytes: 42 },
  { credentialSource: "workspace", output: { title: "Delivered" } },
  { credentialSource: "workspace", resources: [{ action: "PROVISIONED" }] },
  { vendorCalls: [{ credentialSource: "workspace" }], billedUnits: 0.25 },
  { byok: { credentialId: "test", credentialVersion: 1 }, billedUnits: 1 },
  { vendorCalls: [{ credentialSource: "workspace", httpStatus: 200, outcome: "answered" }] },
  { vendorCalls: [failedAttempt] },
  { vendorCalls: [failedAttempt, platformAttempt] },
  { vendorCalls: [{ credentialSource: "workspace", httpStatus: 404 }] },
  { vendorCalls: [{ credentialSource: "workspace", outcome: "answered" }] },
  { vendorCalls: [refusedAttempt], providerResponse: { httpStatus: 503 } },
  { vendorCalls: [failedAttempt], providerResponse: { httpStatus: 401 } },
  { credentialSource: "workspace", providerResponse: { error: "Unavailable" } },
  { credentialSource: "workspace", providerResponse: { httpStatus: 503 } },
  { credentialSource: "workspace", providerResponse: { httpStatus: 201 } },
  { byok: { credentialId: "test", credentialVersion: 1 }, providerResponse: { httpStatus: 200 } },
  { vendorCalls: [{ credentialSource: "workspace", httpStatus: 200 }, {}] },
  {
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 200 }],
    vendorReportedCost: price(0.009).amount,
  },
])("a later fallback cannot erase a possible workspace charge (%j)", async (evidence) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  reply({ ...inFlight, ...evidence });
  await getRun(db(), runId);
  reply(inFlight);
  await getRun(db(), runId);
  reply({
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, platformAttempt],
    billing: undefined,
    cost: price(0).amount,
  });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    data: done.output,
    biller: "Monid / workspace key",
    actualUsd: null,
    canSettle: true,
  });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0, heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
  expect((await api("settle", { runId, actualUsd: 0.009 })).status).toBe(200);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.009 });
});

test.each([
  [0.0090001, 9001, 0, null],
  [0.0090001, 9001, 0.009, null],
  [0.0090001, 9001, 0.009001, 0.009001],
  [0.0090001, 9001, 0.0090001, null],
  [0.0000001, 1, 0, null],
  [0.000123, 123, 0.000123, 0.000123],
  [1e20, Number.MAX_SAFE_INTEGER, 0, null],
] as const)("pending Monid vendor cost %s requires at least %i microdollars (case %#)", async (
  pending,
  bound,
  total,
  expected,
) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const workspace = { credentialSource: "workspace", cost: price(0).amount };
  reply({ ...inFlight, ...workspace, vendorReportedCost: price(pending).amount });
  await getRun(db(), runId);
  reply(inFlight);
  await getRun(db(), runId);
  expect(find(db(), runId).monidVendorMax).toBe(bound);
  reply({ ...done, ...workspace, billing: undefined, vendorReportedCost: price(total).amount });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: expected, canSettle: expected === null });
  expect(budget(db()).daily.heldUsd).toBe(expected === null ? 0.004 : 0);
});

test.each([
  { cost: price(0.0040001).amount },
  { billing: { actualCost: price(0.0040001).amount } },
])("a fractional microdollar overage on a Monid acceptance preserves the hold (%j)", async (charge) => {
  setup();
  configure();
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, ...charge }, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  expect(find(db(), runId).monidGatewayMax).toBe(4001);
  expect(policy(db()).paused).toBe(true);
  reply({ ...done, billing: undefined, cost: price(0.004).amount });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});

test.each([0, 0.009])("a final workspace charge of %s must account for the pending charge", async (total) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const receipt = { credentialSource: "workspace", cost: price(0).amount };
  reply({ ...inFlight, ...receipt, vendorReportedCost: price(0.009).amount });
  const { runId } = await call(db(), args, "agent");
  reply({ ...done, ...receipt, billing: undefined, vendorReportedCost: price(total).amount });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: total || null, canSettle: !total });
});

test.each([
  [undefined, 0.003],
  [401, 0.003],
  [200, null],
  [204, null],
  [503, null],
] as const)("workspace selection and HTTP %s can arrive on different polls", async (httpStatus, expected) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  reply({ ...inFlight, byok: { credentialId: "test", credentialVersion: 1 } });
  expect(await getRun(db(), runId)).toMatchObject({ biller: "Monid / workspace key" });
  reply(inFlight);
  await getRun(db(), runId);
  if (httpStatus !== undefined) {
    reply({ ...inFlight, providerResponse: { httpStatus } });
    await getRun(db(), runId);
  }
  reply({
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, platformAttempt],
    billing: undefined,
    cost: price(expected ?? 0).amount,
  });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    actualUsd: expected,
    canSettle: expected === null,
    biller: expected === null ? "Monid / workspace key" : "Monid (fallback)",
  });
  expect(budget(db()).daily.heldUsd).toBe(expected === null ? 0.004 : 0);
});

test.each([
  ["workspace", 0, 0.003],
  ["workspace", 1, null],
  ["platform", 1, 0.003],
] as const)("a %s key followed by %s billed units", async (source, billedUnits, expected) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...inFlight, credentialSource: source });
  const { runId } = await call(db(), args, "agent");
  reply({ ...inFlight, billedUnits, credentialSource: source === "platform" ? source : undefined });
  await getRun(db(), runId);
  reply({
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, platformAttempt],
  });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: expected, canSettle: expected === null });
});

test.each([401, 402, 403, 429])("a verified workspace %i permits a subsequent platform retry", async (httpStatus) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  const refusal = { ...refusedAttempt, httpStatus };
  reply({ ...inFlight, vendorCalls: [refusal], providerResponse: { error: "Refused" } });
  const { runId } = await call(db(), args, "agent");
  reply({ ...inFlight, vendorCalls: [{ ...refusal, httpStatus: undefined }], providerResponse: { httpStatus } });
  await getRun(db(), runId);
  reply({ ...inFlight, vendorCalls: [refusal, platformAttempt], providerResponse: { httpStatus: 200 } });
  await getRun(db(), runId);
  reply({ ...done, credentialSource: "platform", vendorCalls: [refusal, platformAttempt] });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    actualUsd: 0.003,
    canSettle: false,
    biller: "Monid (fallback)",
  });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.003, unconfirmed: 0 });
});

test.each(["workspace", "platform"])("verified fallback settles after a %s signal", async (source) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...inFlight, credentialSource: source });
  const { runId } = await call(db(), args, "agent");
  reply({
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, { credentialSource: "platform" }],
  });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    biller: "Monid (fallback)",
    actualUsd: 0.003,
  });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.003, unconfirmed: 0 });
});

const workspaceCharge = {
  credentialSource: "workspace",
  vendorReportedCost: price(0.009).amount,
  cost: price(0).amount,
};

async function interruptPoll(runId: string, failure: string) {
  const delayed = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => delayed.promise);
  const poll = getRun(db(), runId);
  const during = budget(db()).daily;
  // In one case the separate lease release can still write to SQLite.
  const columns = failure === "receipt" ? "OF status" : "";
  sqlite.sqlite.exec(`CREATE TRIGGER prevent_receipt BEFORE UPDATE ${columns} ON api_hub__runs
    BEGIN SELECT RAISE(ABORT, 'failed receipt write'); END`);
  delayed.resolve(Response.json({ ...inFlight, ...workspaceCharge }));
  await expect(poll).rejects.toThrow();
  sqlite.sqlite.exec("DROP TRIGGER prevent_receipt");
  return during;
}

test.each(["all", "receipt"])("an unsaved poll blocks capped spending after %s writes fail", async (failure) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.012, timeZone: "UTC" });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const during = await interruptPoll(runId, failure);
  vi.setSystemTime(Date.now() + 31000);
  for (const period of [budget(db()).daily, budget(db()).weekly, during])
    expect(period).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/unknown/);
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(getRun(db(), runId)).rejects.toThrow(/503/);
  expect(budget(db()).daily.unconfirmed).toBe(1);
  reply(inFlight);
  await getRun(db(), runId);
  expect(budget(db()).daily.unconfirmed).toBe(1);
  reply({ ...done, billing: undefined, ...workspaceCharge });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: 0.009 });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.009, unconfirmed: 0 });
  expect(policy(db()).paused).toBe(true);
});

test.each([
  { ...inFlight, status: "BLOCKED" },
  { ...inFlight, status: "TIMED_OUT" },
  { ...done, billing: undefined, providerResponse: { httpStatus: 402 } },
  { ...done, billing: undefined, cost: price(0).amount },
  done,
  {
    ...done,
    credentialSource: "platform",
    vendorCalls: [{ credentialSource: "workspace", httpStatus: 401 }, platformAttempt],
  },
])("a gateway receipt cannot erase a lost workspace charge (%j)", async (receipt) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  await interruptPoll(runId, "receipt");
  reply(receipt);
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, canSettle: true });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/unknown|paused/);
  expect((await api("settle", { runId, actualUsd: 0.009 })).status).toBe(200);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.009, unconfirmed: 0 });
});

test.each(["all", "receipt"])("an interrupted poll stops uncapped automatic reads (%s)", async (failure) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  await interruptPoll(runId, failure);
  reply(contract);
  expect(await call(db(), { ...args, requestId: "next" }, "agent")).toMatchObject({
    status: "approval",
    approvalReason: expect.stringMatching(/Monid/),
  });
  expect(fetcher.mock.calls.filter(([u]) => new URL(u).pathname === "/v1/run")).toHaveLength(1);
  vi.setSystemTime(Date.now() + 8 * 86400000);
  reply(inFlight);
  await getRun(db(), runId);
  reply(contract);
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({ decision: { auto: false } });
  // A failed policy write must not lose the interruption during receipt recovery.
  sqlite.sqlite.exec(failPause);
  reply({ ...done, billing: undefined, cost: price(0).amount });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, canSettle: true });
  sqlite.sqlite.exec("DROP TRIGGER fail_pause");
  expect(find(db(), runId).monidPollState).toBe("interrupted");
  const snapshot = budget(db());
  const resume = { ...snapshot.policy, paused: false, revision: snapshot.policyRevision };
  expect((await api("policy", resume)).status).toBe(200);
  reply(contract);
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({ decision: { auto: false } });
  expect((await api("settle", { runId, actualUsd: 0.003 })).status).toBe(200);
  reply(contract);
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({ decision: { auto: true } });
});

test.each([false, true])("a missing poll cannot hide a later usage quote (failed pause %s)", async (fail) => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const delayed = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => delayed.promise);
  const poll = getRun(db(), runId);
  sqlite.sqlite.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF status ON api_hub__runs
    BEGIN SELECT RAISE(ABORT, 'failed receipt write'); END`);
  delayed.resolve(Response.json(inFlight));
  await expect(poll).rejects.toThrow();
  sqlite.sqlite.exec("DROP TRIGGER fail_receipt");
  reply(inFlight);
  await getRun(db(), runId);
  expect(policy(db()).paused).toBe(false);
  if (fail) sqlite.sqlite.exec(failPause);
  reply({ ...inFlight, price: usageQuote });
  await getRun(db(), runId);
  expect(policy(db()).paused).toBe(true);
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/paused/);
});

test("a failed Monid lookup releases its lease for immediate retry", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(getRun(db(), runId)).rejects.toThrow(/503/);
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 0, remainingUsd: 0.004 });
  reply(inFlight);
  await getRun(db(), runId);
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 0, remainingUsd: 0.004 });
  reply(done);
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003 });
});

test("a concurrent rotation never sends the replacement key to poll the original job", async () => {
  const file = setupSharedAccount();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  // Rotate during the route lookup between the revision check and HTTP dispatch.
  interleaveAccountWrite(file, /from "api_hub__endpoints"/i, (other) => {
    setAccount(other, "monid", "replacement-key", true);
  });
  reply(inFlight);
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending" });
  expect(credential(db(), "monid")).toBe("replacement-key");
  expect(fetcher.mock.calls.at(-1)![1].headers.Authorization).toBe("Bearer " + key);
  await expect(getRun(db(), runId)).rejects.toThrow(/Original connection/);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("an expired Monid lookup cannot settle or release a newer lookup's lease", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const stalled = Promise.withResolvers<Response>();
  const active = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => stalled.promise).mockImplementationOnce(() => active.promise);
  const first = getRun(db(), runId);
  vi.setSystemTime(Date.now() + 31000);
  const retry = getRun(db(), runId);
  expect(fetcher).toHaveBeenCalledTimes(4);
  stalled.resolve(Response.json(done));
  expect(await first).toMatchObject({ status: "pending", actualUsd: null });
  expect(db().select().from(runs).get()?.monidPollState).toBe("interrupted");
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending", actualUsd: null });
  expect(fetcher).toHaveBeenCalledTimes(4);
  active.resolve(Response.json({ ...inFlight, credentialSource: "workspace" }));
  expect(await retry).toMatchObject({ biller: "everyinfra (workspace key)", actualUsd: null });
  expect(policy(db()).paused).toBe(true);
});

test("a delayed Monid response cannot change a guardian settlement", async () => {
  setup();
  configure();
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  const delayed = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => delayed.promise);
  const poll = getRun(db(), runId);
  setAccount(db(), "monid", null, false);
  expect((await api("retire", { runId })).status).toBe(200);
  expect((await api("settle", { runId, actualUsd: 0.002 })).status).toBe(200);
  delayed.resolve(Response.json({ ...inFlight, credentialSource: "workspace" }));
  expect(await poll).toMatchObject({ status: "unknown", actualUsd: 0.002, canSettle: false });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.002 });
});

test("saving an old Budget form cannot undo an automatic pause", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  const snapshot = async () => (await (await api("state")).json()).budget;
  const original = await snapshot();
  reply(contract);
  reply({ ...done, billing: { actualCost: price(0.006).amount } });
  await call(db(), args, "agent");
  expect(policy(db()).paused).toBe(true);
  const stale = { ...original.policy, revision: original.policyRevision, weeklyUsd: 1 };
  expect((await api("policy", stale)).status).toBe(409);
  expect((await api("policy", original.policy)).status).toBe(409);
  const current = await snapshot();
  expect(current.policy).toMatchObject({ paused: true, weeklyUsd: null });
  expect(current.policyRevision).not.toBe(original.policyRevision);
  const resume = { ...current.policy, revision: current.policyRevision, paused: false };
  expect((await api("policy", resume)).status).toBe(200);
  expect(policy(db()).paused).toBe(false);
  expect((await api("policy", stale)).status).toBe(409);
  expect((await api("policy", resume)).status).toBe(409);
});

test("only one initial Budget form can save against the default revision", async () => {
  const { policy, policyRevision } = (await (await api("state")).json()).budget;
  const draft = { ...policy, revision: policyRevision };
  expect((await api("policy", { ...draft, dailyUsd: 0.008 })).status).toBe(200);
  expect((await api("policy", { ...draft, weeklyUsd: 1 })).status).toBe(409);
  expect(budget(db()).policy).toMatchObject({ dailyUsd: 0.008, weeklyUsd: null });
});

test("a gateway charge without a source cannot confirm a previously observed workspace bill", async () => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply(inFlight);
  const { runId } = await call(db(), args, "agent");
  expect(policy(db()).paused).toBe(false);
  expect(budget(db()).daily).toMatchObject({ remainingUsd: 0.004, unconfirmed: 0 });
  reply({ ...inFlight, vendorCalls: [{ credentialSource: "workspace" }] });
  await getRun(db(), runId);
  reply(done);
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: null, canSettle: true });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
});

function sftSearch(name: "reddit" | "x", fields: Record<string, unknown>) {
  return {
    ...contract,
    provider: "sft",
    endpoint: "/free/" + name + "/search",
    input: {
      bodyType: "json",
      body: { type: "object", required: ["query"], properties: { query: { type: "string" }, ...fields } },
    },
  };
}

test("Monid cannot widen a reviewed search even if the live limit is open", async () => {
  setup();
  configure();
  const live = sftSearch("x", { limit: { type: "integer" } });
  const entry = monid(live);
  upsert(db(), [entry]);
  for (const input of [
    { query: "Rome", limit: 90 },
    { query: "x".repeat(301), limit: 1 },
  ]) {
    reply(live);
    await expect(call(db(), { ...args, routeId: entry.routeId, input }, "agent")).rejects.toThrow(
      /invalid parameter/,
    );
  }
  expect(history(db()).recent).toHaveLength(0);
  expect(fetcher.mock.calls.every(([url]) => url.endsWith("/inspect"))).toBe(true);
});

test("Monid combines live and reviewed field bounds and choices in both directions", () => {
  const live = sftSearch("reddit", {
    query: { type: "string", minLength: 3, maxLength: 500 },
    limit: { type: "integer", minimum: 2, maximum: 40 },
    sort: { type: "string", enum: ["hot", "new", "top"] },
    postedWithin: { type: "string" },
  });
  expect(monid(live, true)).toMatchObject({
    supported: true,
    fields: [
      { name: "query", minLength: 3, maxLength: 300 },
      { name: "limit", minimum: 2, maximum: 25 },
      { name: "sort", enum: ["new", "top"] },
      { name: "postedWithin", enum: ["yesterday", "this-week", "this-month", "this-year", "all-time"] },
    ],
  });
});
test.each([
  { limit: { type: "integer", minimum: 26 } },
  { query: { type: "string", minLength: 301 } },
  { sort: { type: "string", enum: ["unknown"] } },
  { limit: { type: "integer", enum: [0, 99] } },
  { limit: { type: "string" } },
])("disjoint reviewed and live constraints disable the route (%j)", (fields) => {
  expect(monid(sftSearch("reddit", fields), true).supported).toBe(false);
});

test.each([
  {},
  { ...routed, id: "treg.douyin.renamed" },
])("a bad stale treg entry does not block the next listing or weekly refresh (%j)", async (endpoint) => {
  const old = Date.now() - 8 * 86400000;
  const second = { ...routed, id: "treg.douyin.second" };
  upsert(db(), [treg(routed)], old);
  upsert(db(), [treg(second)], old + 1);
  fetcher.mockImplementation(async (url: string) => {
    if (url.endsWith(routed.id)) return Response.json({ endpoint });
    if (url.endsWith(second.id)) return Response.json({ endpoint: { ...second, name: "Refreshed" } });
    return Response.json({ results: [] });
  });
  await synchronize(db(), "treg");
  expect(db().select().from(sync).get()).toMatchObject({
    error: null,
    updated: expect.any(Number),
    checkpoint: expect.any(Number),
  });
  expect(db().select().from(endpoints).orderBy(endpoints.rowid).all()).toMatchObject([
    {
      entry: {
        supported: false,
        limitations: expect.arrayContaining(["Listing unavailable at last check."]),
      },
    },
    { entry: { name: "Refreshed" } },
  ]);
  expect(fetcher.mock.calls.some(([url]) => url.includes("q=xiaohongshu"))).toBe(true);
});
test.each([429, 503])("treg HTTP %i preserves the stale route for a later sync", async (status) => {
  const old = Date.now() - 8 * 86400000;
  upsert(db(), [treg(routed)], old);
  reply({ results: [] });
  fetcher.mockResolvedValueOnce(new Response(null, { status }));
  await synchronize(db(), "treg");
  expect(db().select().from(sync).get()).toMatchObject({
    checkpoint: null,
    updated: null,
    error: expect.stringContaining(String(status)),
  });
  expect(db().select().from(endpoints).get()).toMatchObject({ updated: old, entry: { supported: true } });
});

test("requesting approval stays pending when the fresh quote becomes automatic", async () => {
  setup();
  configure({ autoBelowUsd: 0.004 });
  reply(contract);
  const preview = await api("call", { ...args, dryRun: true });
  expect(await preview.json()).toMatchObject({ decision: { allowed: true, auto: false } });
  const cheaper = { ...contract, price: price(0.003) };
  reply(cheaper);
  const request = { ...args, approvalOnly: true, maxCostUsd: 0.004 };
  const pending = await (await api("call", request)).json();
  expect(pending).toMatchObject({ status: "approval", estimateUsd: 0.003 });
  expect((await api("call", { ...request, approvalOnly: false })).status).toBe(409);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).daily.heldUsd).toBe(0);
  reply(cheaper);
  reply(done);
  const approved = await api("resolve", { runId: pending.runId, approve: true });
  expect(await approved.json()).toMatchObject({ status: "ok", actualUsd: 0.003 });
  expect(fetcher).toHaveBeenCalledTimes(4);
});

async function approvedTreg(response: Response) {
  setup("treg");
  reply({ endpoint: routed });
  await call(db(), { ...args, routeId: treg(routed).routeId, input: { video_id: "1234" } }, "agent");
  reply({ endpoint: routed });
  fetcher.mockResolvedValueOnce(response);
  return resolveApproval(db(), history(db()).pending[0]!.runId, true);
}
test.each([404, 200])("treg settles a billable HTTP %i miss even without a JSON body", async (status) => {
  const run = await approvedTreg(
    new Response("No match", {
      status,
      headers: {
        "X-Treg-Result-State": "empty",
        "X-Treg-Call-Id": "miss-123",
        "X-Treg-Cost-Micro": "1300",
      },
    }),
  );
  expect(run).toMatchObject({ status: "failed", remoteId: "miss-123", actualUsd: 0.0013 });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.0013, heldUsd: 0, unconfirmed: 0 });
});
test("a bare treg HTTP error cannot settle a reservation", async () => {
  const run = await approvedTreg(Response.json({ message: "unavailable" }, { status: 502 }));
  expect(run).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.002, unconfirmed: 1 });
});

const timeoutReceipt = {
  runId: "timeout-1",
  provider: contract.provider,
  endpoint: contract.endpoint,
  status: "TIMED_OUT",
};
const blocked = {
  runId: "blocked-1",
  provider: contract.provider,
  endpoint: contract.endpoint,
  status: "BLOCKED",
  reason: "Workspace cap reached",
  price: contract.price,
};
const blockedByok = { ...blocked, byok: { credentialId: "test-credential", credentialVersion: 1 } };
test.each([
  { billedUnits: 1 },
  { resultCount: 10 },
  { outputSizeBytes: 42 },
  { billedUnits: 0.5 },
  { resources: [{ action: "PROVISIONED", resourceId: "test", resourceType: "file_system" }] },
])("Monid blocks cannot erase usage on a pending or final receipt (%j)", async (usage) => {
  setup();
  for (const stage of ["pending", "final"]) {
    configure({ dailyUsd: 0.008, paused: false });
    reply(contract);
    fetcher.mockResolvedValueOnce(Response.json(inFlight, { status: 202 }));
    const { runId } = await call(db(), { ...args, requestId: stage }, "agent");
    if (stage === "pending") {
      reply({ ...inFlight, ...usage });
      await getRun(db(), runId);
      reply(inFlight);
      await getRun(db(), runId);
    }
    reply({ ...blocked, runId: done.runId, ...(stage === "final" ? usage : {}) });
    expect(await getRun(db(), runId)).toMatchObject({ status: "unknown", actualUsd: null, canSettle: true });
    expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0, unconfirmed: 1 });
    expect((await api("settle", { runId, actualUsd: 0 })).status).toBe(200);
  }
});
test.each([
  { vendorReportedCost: price(0.009).amount },
  { credentialSource: "workspace", cost: price(0).amount },
  { vendorReportedCost: price(0.009).amount, cost: price(0.001).amount },
  { fallbackReason: "invalid_key" },
])("a contradictory Monid block pauses spending and allows reconciliation (%j)", async (extra) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...blocked, ...extra });
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({
    status: "unknown",
    actualUsd: null,
    remoteId: blocked.runId,
    biller: "Monid / workspace key",
    canSettle: true,
  });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "next" }, "agent")).rejects.toThrow(/paused/);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect((await api("settle", { runId: run.runId, actualUsd: 0.009 })).status).toBe(200);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.009, remainingUsd: 0 });
});
test.each([
  { vendorCalls: [{ credentialSource: "workspace", outcome: "answered", httpStatus: 200 }] },
  { vendorCalls: [platformAttempt] },
  { vendorCalls: [{}] },
  { providerResponse: { httpStatus: 200 } },
  { cost: price(0.003).amount },
  { vendorReportedCost: price(0.009).amount },
  { credentialSource: "workspace" },
])("a later Monid block cannot erase prior dispatch evidence (%j)", async (evidence) => {
  setup();
  configure({ dailyUsd: 0.008 });
  reply(contract);
  reply({ ...inFlight, ...evidence });
  const { runId } = await call(db(), args, "agent");
  reply(inFlight);
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending" });
  reply({ ...blocked, runId: done.runId });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "unknown",
    actualUsd: null,
    biller: "Monid / workspace key",
    canSettle: true,
  });
  expect(policy(db()).paused).toBe(true);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, unconfirmed: 1, remainingUsd: 0 });
});
test("a selected workspace key alone does not imply dispatch before a Monid block", async () => {
  setup();
  reply(workspace);
  const { runId } = await call(db(), args, "agent");
  reply(workspace);
  fetcher.mockResolvedValueOnce(Response.json({ ...inFlight, status: "READY" }, { status: 202 }));
  expect(await resolveApproval(db(), runId, true)).toMatchObject({ status: "pending" });
  reply({ ...blockedByok, runId: done.runId });
  expect(await getRun(db(), runId)).toMatchObject({ status: "failed", actualUsd: 0 });
  expect(budget(db()).daily.heldUsd).toBe(0);
});
test("a workspace block with credential metadata leaves later capped reads available", async () => {
  setup();
  reply(workspace);
  await call(db(), args, "agent");
  reply(workspace);
  reply(blockedByok);
  const result = await resolveApproval(db(), history(db()).pending[0]!.runId, true);
  configure({ dailyUsd: 0.004, weeklyUsd: 0.004 });
  for (const period of [budget(db()).daily, budget(db()).weekly]) {
    expect(period).toMatchObject({ spentUsd: 0, heldUsd: 0, unconfirmed: 0, remainingUsd: 0.004 });
  }
  expect(result).toMatchObject({ status: "failed", actualUsd: 0, remoteId: blocked.runId });
  reply(contract);
  expect(await call(db(), { ...args, requestId: "next", dryRun: true }, "agent")).toMatchObject({
    decision: { allowed: true, auto: true },
  });
});
const validationRefusal = { code: 400, errorCode: "VALIDATION_FAILED", message: "Bad input." };
const scopeRefusal = { code: 403, errorCode: "INSUFFICIENT_SCOPE", message: "Missing scope." };
const priceRefusal = { errorCode: "MAX_COST_EXCEEDED", code: 400, message: "Estimate exceeds maxCost." };
const rateRefusal = { code: 429, errorCode: "RATE_LIMITED", message: "Try later.", hints: {} };
const walletRefusal = { code: 402, errorCode: "WALLET_INSUFFICIENT_FUNDS", message: "Insufficient funds." };
const retiredRefusal = {
  code: 410,
  errorCode: "ENDPOINT_RETIRED",
  message: "Retired.",
  deprecation: { target: "everyinfra#/douyin/video", message: "Replaced.", query: "douyin video" },
};
test.each([
  [200, blocked, blocked.runId],
  [200, { ...blocked, outputSizeBytes: 0, resultCount: 0, billedUnits: 0 }, blocked.runId],
  [200, { ...blocked, cost: price(0).amount, vendorCalls: [] }, blocked.runId],
  [400, validationRefusal, null],
  [401, { code: 401, errorCode: "UNAUTHENTICATED", message: "Expired key." }, null],
  [403, scopeRefusal, null],
  [404, { code: 404, errorCode: "NOT_FOUND", message: "No endpoint." }, null],
  [429, { ...rateRefusal, errorCode: "SANDBOX_LIMIT_REACHED" }, null],
  [400, priceRefusal, null],
  [402, walletRefusal, null],
  [410, retiredRefusal, null],
  [429, rateRefusal, null],
  [408, timeoutReceipt, timeoutReceipt.runId],
] as const)("verified Monid HTTP %i releases the hold without charging", async (status, receipt, remoteId) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(receipt, { status }));
  const failed = await call(db(), args, "agent");
  expect(failed).toMatchObject({ status: "failed", actualUsd: 0, remoteId });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0, remainingUsd: 0.004 });
  expect(await call(db(), args, "agent")).toMatchObject({ status: "failed" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
test("Monid rate and wallet refusals leave both budgets available for the next request", async () => {
  setup();
  configure({ dailyUsd: 0.008, weeklyUsd: 0.008 });
  for (const refusal of [rateRefusal, walletRefusal]) {
    reply(contract);
    fetcher.mockResolvedValueOnce(Response.json(refusal, { status: refusal.code }));
    await call(db(), { ...args, requestId: refusal.errorCode }, "agent");
  }
  for (const usage of [budget(db()).daily, budget(db()).weekly]) {
    expect(usage).toMatchObject({ heldUsd: 0, spentUsd: 0, remainingUsd: 0.008 });
  }
  reply(contract);
  reply(done);
  expect(await call(db(), args, "agent")).toMatchObject({ status: "ok", actualUsd: 0.003 });
});
test.each([
  [200, { ...blocked, provider: undefined }],
  [200, { ...blocked, endpoint: "/different" }],
  [200, { ...blocked, cost: price(0.001).amount }],
  [200, { ...blocked, cost: { ...price(0).amount, unit: "CENT" } }],
  [200, { ...blocked, vendorCalls: null }],
  [200, { ...blocked, vendorCalls: [{ credentialSource: "platform" }] }],
  [200, { ...blocked, credentialSource: "workspace", cost: price(0).amount }],
  [200, { ...blocked, vendorReportedCost: price(0.001).amount }],
  [200, { ...blocked, providerResponse: { httpStatus: 200 } }],
  [200, { ...blocked, output: { title: "Delivered" } }],
  [200, { ...blocked, billing: { reportedCost: price(0.001).amount } }],
  [200, { ...blockedByok, vendorCalls: [{ credentialSource: "workspace" }] }],
  [200, { ...blockedByok, vendorReportedCost: price(0.001).amount }],
  [200, { ...blockedByok, fallbackEstimate: price(0.001).amount }],
  [200, { ...blockedByok, byok: { credentialVersion: 1 } }],
  [400, { ...validationRefusal, runId: "started" }],
  [403, { ...scopeRefusal, cost: price(0.003).amount }],
  [403, { ...validationRefusal, code: 403 }],
  [409, { code: 409, errorCode: "IDEMPOTENCY_KEY_IN_USE", message: "Starting." }],
  [429, { ...rateRefusal, code: 402 }],
  [429, { ...rateRefusal, errorCode: "WALLET_INSUFFICIENT_FUNDS" }],
  [429, { ...rateRefusal, runId: "possibly-running" }],
  [402, { ...walletRefusal, billing: { actualCost: price(0.001).amount } }],
  [410, { ...retiredRefusal, deprecation: "unknown" }],
  [400, { ...priceRefusal, runId: "contradiction" }],
  [400, { ...priceRefusal, cost: price(0.002).amount }],
  [408, { ...timeoutReceipt, endpoint: "/other" }],
  [408, { ...timeoutReceipt, cost: price(0.001).amount }],
  [408, { ...timeoutReceipt, runId: undefined }],
] as const)("contradictory Monid error receipt stays unconfirmed (case %#)", async (status, receipt) => {
  setup();
  configure();
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(receipt, { status }));
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});
test.each([false, true])("large Monid output preserves the receipt (poll=%s)", async (poll) => {
  setup();
  configure();
  reply(contract);
  if (poll) reply({ ...done, status: "RUNNING", output: undefined, billing: undefined });
  fetcher.mockImplementationOnce(async (url: string) => {
    const { searchParams } = new URL(url);
    const max = Number(searchParams.get("outputMaxBytes"));
    const sizeBytes = 5 * 1024 * 1024;
    const slice = searchParams.get("output") === "slice" && max > 0 && max <= 65536;
    const output = slice
      ? { truncated: true, sizeBytes, text: "x".repeat(max), offset: 0, nextOutputOffset: max }
      : "x".repeat(sizeBytes);
    return Response.json({ ...done, output });
  });
  const submitted = await call(db(), args, "agent");
  const settled = poll ? await getRun(db(), history(db()).recent[0]!.runId) : submitted;
  expect(settled).toMatchObject({
    status: "ok",
    actualUsd: 0.003,
    remoteId: done.runId,
    data: { truncated: true },
  });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.003, heldUsd: 0 });
});

test("a verified timeout does not erase potential workspace charges", async () => {
  setup();
  reply(workspace);
  await call(db(), args, "agent");
  reply(workspace);
  fetcher.mockResolvedValueOnce(
    Response.json({ ...timeoutReceipt, credentialSource: "workspace" }, { status: 408 }),
  );
  const failed = await resolveApproval(db(), history(db()).pending[0]!.runId, true);
  expect(failed).toMatchObject({ status: "failed", actualUsd: null, remoteId: timeoutReceipt.runId });
  expect(budget(db()).daily).toMatchObject({ unconfirmed: 1, heldUsd: 0.004 });
});

test("a synchronous treg charge survives unreadable output without boosting route frequency", async () => {
  const run = await approvedTreg(
    new Response("x".repeat(4 * 1024 * 1024 + 1), {
      headers: {
        "X-Treg-Call-Id": "large-1",
        "X-Treg-Cost-Micro": "1300",
      },
    }),
  );
  expect(run).toMatchObject({ status: "unknown", remoteId: "large-1", actualUsd: 0.0013 });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.0013, heldUsd: 0, unconfirmed: 0 });
  const page = await search(
    db(),
    searchSchema.parse({ query: "douyin.video.detail", filters: { gateway: "treg" } }),
    decisions(db()),
  );
  expect(page.results[0]?.uses).toBe(0);
});

test.each([
  [400, "catalog_parameter_invalid"],
  [402, "route_max_cost"],
  [402, "insufficient_balance"],
  [403, "own_key_required"],
  [429, "member_spend_cap_reached"],
  [429, "org_rate_limit"],
  [503, "member_spend_cap_unavailable"],
] as const)("a verified treg %i %s refusal leaves Monid's budget available", async (status, error) => {
  const run = await approvedTreg(
    Response.json({ error, message: "Declined" }, { status, headers: { "X-Treg-Error": "1" } }),
  );
  expect(run).toMatchObject({ status: "failed", actualUsd: 0 });
  configure({ dailyUsd: 1, weeklyUsd: 1 });
  for (const period of [budget(db()).daily, budget(db()).weekly])
    expect(period).toMatchObject({ heldUsd: 0, unconfirmed: 0, remainingUsd: 1 });
  setAccount(db(), "monid", key, true);
  reply(contract);
  expect(await call(db(), { ...args, dryRun: true }, "agent")).toMatchObject({
    decision: { allowed: true, auto: true },
  });
});
test.each([
  { code: "insufficient_balance" },
  { detail: "insufficient_balance" },
])("treg recognizes an exact refusal code in %j", async (body) => {
  const result = await approvedTreg(Response.json(body, { status: 402, headers: { "X-Treg-Error": "1" } }));
  expect(result).toMatchObject({ status: "failed", actualUsd: 0 });
});
test.each([
  [402, {}, "route_max_cost"],
  [400, {}, "catalog_parameter_invalid"],
  [429, { "X-Treg-Error": "1", "X-Treg-Cost-Micro": "1300" }, "member_spend_cap_reached"],
  [402, { "X-Treg-Error": "1", "X-Treg-Served-By": "tikhub" }, "insufficient_balance"],
  [429, { "X-Treg-Error": "1", "X-Treg-Idempotent-Replay": "1" }, "member_spend_cap_reached"],
  [409, { "X-Treg-Error": "1" }, "idempotency_in_use"],
  [429, { "X-Treg-Error": "1", "X-Treg-Async": "1" }, "member_spend_cap_reached"],
  [402, { "X-Treg-Error": "1", "X-Treg-Cost-Micro": "1300" }, "route_max_cost"],
  [402, { "X-Treg-Error": "1" }, "unknown"],
  [429, { "X-Treg-Error": "1" }, "provider_rate_limited"],
  [429, { "X-Treg-Error": "1" }, "route_max_cost"],
] as const)("ambiguous treg error keeps the hold (case %#)", async (status, headers, error) => {
  const run = await approvedTreg(Response.json({ error }, { status, headers }));
  expect(run).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.002, unconfirmed: 1 });
});

test.each([
  { error: "route_max_cost", charged_micro: 1300 },
  { error: "insufficient_balance", charged: true },
  { code: "insufficient_balance", _treg: { charged_micro: 1300 } },
])("a contradictory treg refusal cannot erase a reported charge (%j)", async (body) => {
  const run = await approvedTreg(Response.json(body, { status: 402, headers: { "X-Treg-Error": "1" } }));
  expect(run).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.002, unconfirmed: 1 });
});

test("a reviewed treg GET cannot move its identity field into the body", async () => {
  const fields = { aweme_id: { type: "string", required: true } };
  const valid = {
    provider: "tikhub",
    id: "tikhub.douyin-app-v3-fetch-one-video",
    method: "GET",
    kind: "data",
    path: "/api/v1/douyin/app/v3/fetch_one_video",
    cost: { type: "per_call", currency: "USD", usd: 0.001 },
    input: { queryParams: fields },
  };
  const changed = { ...valid, input: { body: fields } };
  expect(treg(changed).supported).toBe(false);
  setup("treg");
  upsert(db(), [treg(valid)]);
  reply({ endpoint: valid });
  await call(db(), { ...args, routeId: treg(valid).routeId, input: { aweme_id: "123" } }, "agent");
  reply({ endpoint: changed });
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("Monid biller filters use the inspected identity before paging", async () => {
  setup();
  const second = monid({ ...contract, endpoint: "/douyin/transcript" });
  const third = monid({ ...contract, endpoint: "/douyin/profile" });
  upsert(db(), [second, third]);
  fetcher.mockImplementation(async (url: string, request) => {
    if (!url.endsWith("/inspect")) return Response.json({ items: [] });
    const { endpoint } = JSON.parse(request.body);
    const username = endpoint === "/douyin/profile";
    const payload = endpoint === contract.endpoint ? workspace : contract;
    return Response.json({
      ...payload,
      endpoint,
      ...(username
        ? { input: { body: { type: "object", properties: { user_id: { type: "string" } } } } }
        : {}),
    });
  });
  const page = (biller: string, offset = 0) =>
    search(
      db(),
      searchSchema.parse({
        query: "douyin",
        filters: { gateway: "monid", biller },
        limit: 1,
        offset,
      }),
      decisions(db()),
    );
  const first = await page("monid");
  expect(first.nextOffset).toBe(1);
  const next = await page("Monid", 1);
  expect(next.nextOffset).toBeNull();
  expect([first.results[0]?.biller, next.results[0]?.biller]).toEqual(["Monid", "Monid"]);
  expect(new Set([first.results[0]?.routeId, next.results[0]?.routeId])).toEqual(
    new Set([second.routeId, third.routeId]),
  );
  expect((await page("everyinfra (workspace key)")).results[0]?.routeId).toBe(item.routeId);
  expect((await page(item.biller)).results).toEqual([]);
});

function tregVideoSearch(limit: Record<string, unknown>) {
  return {
    ...routed,
    id: "treg.douyin.search.videos",
    path: "/douyin.search.videos",
    input: {
      bodyType: "json",
      body: {
        q: { type: "string", required: true, minLength: 2, maxLength: 5, enum: ["a", "cats", "flowers"] },
        limit: { type: "integer", required: false, ...limit },
      },
    },
  };
}
test("treg exposes the valid intersection of local and published constraints", async () => {
  const endpoint = tregVideoSearch({ minimum: 0, maximum: 5, enum: [0, 2, 5, 10] });
  const route = treg(endpoint);
  expect(route.supported).toBe(true);
  expect(route.fields).toMatchObject([
    { name: "q", minLength: 2, maxLength: 5, enum: ["cats"] },
    { name: "limit", minimum: 1, maximum: 5, enum: [2, 5] },
  ]);
  setup("treg");
  upsert(db(), [route]);
  for (const input of [
    { q: "dogs", limit: 2 },
    { q: "cats", limit: 3 },
    { q: "cats", limit: 10 },
  ]) {
    reply({ endpoint });
    await expect(call(db(), { ...args, routeId: route.routeId, input }, "agent")).rejects.toThrow(
      /invalid parameter/,
    );
  }
  expect(history(db()).pending).toHaveLength(0);
});
test.each([
  { minimum: 101 },
  { maximum: 0 },
  { enum: [0, 101] },
  { maximum: "5" },
  { type: "string" },
  { type: "array" },
])("incompatible treg filters disable submission (%j)", (filter) => {
  expect(treg(tregVideoSearch(filter)).supported).toBe(false);
});
test("approval rechecks a narrower treg limit before sending", async () => {
  setup("treg");
  const endpoint = tregVideoSearch({ maximum: 20 });
  const route = treg(endpoint);
  upsert(db(), [route]);
  reply({ endpoint });
  await call(db(), { ...args, routeId: route.routeId, input: { q: "cats", limit: 10 } }, "agent");
  reply({ endpoint: tregVideoSearch({ maximum: 5 }) });
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(
    /invalid parameter limit/,
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).daily.heldUsd).toBe(0);
});

test("every connected Monid result gets the same decision across page boundaries with bounded concurrency", async () => {
  setup();
  configure({ dailyUsd: 1 });
  const paths = [
    "/douyin/video",
    "/douyin/transcript",
    "/bilibili/video",
    "/kuaishou/video",
    "/tiktok/video",
    "/xiaohongshu/video",
    "/xiaohongshu/transcript",
    "/youtube/video",
  ];
  upsert(
    db(),
    paths.map((endpoint) => monid({ ...contract, endpoint })),
  );
  let pending = 0,
    peak = 0;
  fetcher.mockImplementation(async (url: string, request) => {
    expect(url.endsWith("/inspect")).toBe(true);
    peak = Math.max(peak, ++pending);
    await Promise.resolve();
    pending--;
    return Response.json({ ...contract, endpoint: JSON.parse(request.body).endpoint });
  });
  const page = (limit: number, offset: number, biller?: string) =>
    search(
      db(),
      searchSchema.parse({ query: "everyinfra", limit, offset, filters: { gateway: "monid", biller } }),
      decisions(db()),
    );
  const first = await page(8, 0);
  expect(first.results).toHaveLength(8);
  expect(first.results.every((r) => r.availability === "callable" && r.decisionHint === "auto")).toBe(true);
  expect(peak).toBeLessThanOrEqual(5);
  expect(fetcher).toHaveBeenCalledTimes(8);
  expect((await page(1, 5)).results[0]).toEqual(first.results[5]);
  fetcher.mockClear();
  expect((await page(8, 0, "Monid")).results).toEqual(first.results);
  expect(fetcher).toHaveBeenCalledTimes(8);
});

test.each([
  { provider: undefined },
  { endpoint: "" },
  { endpoint: undefined },
  { provider: "other" },
])("Monid verifies successful receipt identity on submit and poll (%j)", async (change) => {
  setup();
  configure();
  const incomplete = { ...done, cost: price(0).amount, billing: undefined, ...change };
  reply(contract);
  reply(incomplete);
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown", actualUsd: null });
  reply(contract);
  const next = await call(db(), { ...args, requestId: "poll" }, "agent");
  expect(next.status).toBe("approval");
  reply(contract);
  reply({ ...done, status: "RUNNING", billing: undefined });
  const pending = await resolveApproval(db(), next.runId, true);
  expect(pending.status).toBe("pending");
  reply(incomplete);
  await expect(getRun(db(), next.runId)).rejects.toThrow(/identity/);
  expect(budget(db()).weekly.heldUsd).toBe(0.008);
});

test.each([
  true,
  false,
])("only direct treg rate refusals without provider evidence release a hold (served=%s)", async (served) => {
  setup("treg");
  const endpoint = {
    provider: "tikhub",
    id: "tikhub.douyin-app-v3-fetch-one-video",
    method: "GET",
    kind: "data",
    path: "/api/v1/douyin/app/v3/fetch_one_video",
    cost: { type: "per_call", currency: "USD", usd: 0.001 },
    input: { queryParams: { aweme_id: { type: "string", required: true } } },
  };
  const route = treg(endpoint);
  upsert(db(), [route]);
  reply({ endpoint });
  await call(db(), { ...args, routeId: route.routeId, input: { aweme_id: "1234" } }, "agent");
  reply({ endpoint });
  fetcher.mockResolvedValueOnce(
    Response.json(
      { error: "provider_rate_limited" },
      { status: 429, headers: { "X-Treg-Error": "1", ...(served ? { "X-Treg-Served-By": "tikhub" } : {}) } },
    ),
  );
  const run = await resolveApproval(db(), history(db()).pending[0]!.runId, true);
  configure({ weeklyUsd: 2 });
  expect(run.actualUsd).toBe(served ? null : 0);
  expect(budget(db()).weekly.remainingUsd).toBe(served ? 0 : 2);
});

const falCall = { ...args, routeId: fal(model).routeId, input: { prompt: "a blue boat" } };
function falInspection(
  fields: Record<string, unknown> = {},
  schemas: Record<string, unknown> = {},
  restrictions: Record<string, unknown> = {},
) {
  const original = model.openapi.components.schemas.FluxSchnellInput;
  const input = { ...original, properties: { ...original.properties, ...fields }, ...restrictions };
  reply({
    models: [
      {
        ...model,
        openapi: { ...model.openapi, components: { schemas: { FluxSchnellInput: input, ...schemas } } },
      },
    ],
  });
  reply({
    prices: [{ endpoint_id: model.endpoint_id, unit_price: 0.003, unit: "megapixels", currency: "USD" }],
  });
}
test.each([
  "Server error",
  {},
  " ",
  null,
])("fal keeps the reservation when the queue does not confirm the charge (%j)", async (error) => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "fal-test" });
  await call(db(), falCall, "agent");
  const { runId } = history(db()).pending[0]!;
  await resolveApproval(db(), runId, true);
  reply({ request_id: "unrelated", status: "COMPLETED", error: "Server error" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  expect(budget(db()).weekly.heldUsd).toBe(0.003);
  reply({ request_id: "fal-test", status: "COMPLETED", error });
  if (error === null) reply({ images: ["url"] });
  const run = await getRun(db(), runId);
  configure({ weeklyUsd: 2 });
  if (error === "Server error") {
    expect(run).toMatchObject({ status: "failed", actualUsd: null });
    expect(budget(db()).weekly).toMatchObject({ unconfirmed: 1, heldUsd: 0.003, remainingUsd: 0 });
    expect(fetcher).toHaveBeenCalledTimes(7);
  } else {
    expect(run.actualUsd).toBeNull();
    expect(budget(db()).weekly.remainingUsd).toBe(0);
  }
});
test.each([
  { prompt: { type: "string", maxLength: 2 } },
  { prompt: { type: "string", enum: ["other"] } },
  { prompt: { type: "string", pattern: "^x" } },
  { num_images: { type: "integer", minimum: 2 } },
  { num_images: { $ref: "#/components/schemas/Unknown" } },
  { num_images: { type: "integer", enum: [2, 3] } },
  { image_size: { type: "string", enum: ["square"] } },
  { image_size: { type: "object", properties: { width: { maximum: 511 } } } },
  { image_size: { anyOf: [{ $ref: "#/components/schemas/ImageSize" }, { type: "string" }] } },
  { image_size: { $ref: "#/components/schemas/Missing" } },
  { enable_safety_checker: { type: "boolean", enum: [false] } },
])("fal checks the current FLUX contract before approving (%j)", async (fields) => {
  setup("fal");
  falInspection();
  await call(db(), falCall, "agent");
  falInspection(fields, { ImageSize: { type: "object", properties: { height: { exclusiveMinimum: 512 } } } });
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(
    /executable|invalid parameter/,
  );
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(budget(db()).daily.heldUsd).toBe(0);
});
test("fal accepts a compatible size reference and keeps the stricter prompt bounds", async () => {
  setup("fal");
  falInspection(
    {
      prompt: { type: "string", minLength: 3, maxLength: 4000 },
      image_size: { anyOf: [{ $ref: "#/components/schemas/ImageSize" }, { type: "string" }] },
      num_images: { type: "integer", minimum: 1, maximum: 4 },
    },
    {
      ImageSize: {
        type: "object",
        "x-fal-order-properties": ["width", "height"],
        properties: { width: { exclusiveMinimum: 0, maximum: 14142 }, height: { minimum: 512 } },
      },
    },
  );
  expect(await call(db(), { ...falCall, dryRun: true }, "agent")).toMatchObject({
    entry: { supported: true, fields: [{ name: "prompt", minLength: 3, maxLength: 2000 }] },
  });
});

test.each([
  [{ allowReads: false }, false, "Automatic public reads are disabled"],
  [{ autoBelowUsd: 0.004 }, false, "Price meets or exceeds the automatic approval threshold"],
  [{ allowReads: true }, true, "Confirmation requested"],
] as const)("a pending approval has a reason even without budget limits (%j)", async (settings, approvalOnly, reason) => {
  setup();
  configure(settings);
  reply(contract);
  expect(await call(db(), { ...args, approvalOnly, dryRun: true }, "agent")).toMatchObject({
    decision: { allowed: true, auto: false, reason },
  });
  reply(contract);
  expect(await call(db(), { ...args, approvalOnly }, "agent")).toMatchObject({ status: "approval" });
  expect(history(db()).pending[0]?.warning).toBe(reason);
  expect(budget(db()).daily.heldUsd).toBe(0);
  configure({ dailyUsd: 0 });
  reply(contract);
  await expect(call(db(), { ...args, requestId: "another", approvalOnly: true }, "agent")).rejects.toThrow(
    /remaining budget/,
  );
});

test.each([
  401,
  503,
  "offline",
])("rejecting a fal queue submission only releases a confirmed 401 (%s)", async (status) => {
  setup("fal");
  falInspection();
  falInspection();
  await call(db(), falCall, "agent");
  if (typeof status === "number") fetcher.mockResolvedValueOnce(new Response("Rejected", { status }));
  else fetcher.mockRejectedValueOnce(new Error("offline"));
  const { runId } = history(db()).pending[0]!;
  const run = await resolveApproval(db(), runId, true);
  configure({ weeklyUsd: 2 });
  expect(run).toMatchObject(
    status === 401
      ? { status: "failed", actualUsd: 0, remoteId: null }
      : { status: "unknown", actualUsd: null },
  );
  expect(budget(db()).weekly).toMatchObject(
    status === 401
      ? { remainingUsd: 2, unconfirmed: 0, heldUsd: 0 }
      : { remainingUsd: 0, unconfirmed: 1, heldUsd: 0.003 },
  );
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});
test("a fal polling 401 cannot cancel an accepted job or release its hold", async () => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "job" });
  await call(db(), falCall, "agent");
  const { runId } = history(db()).pending[0]!;
  await resolveApproval(db(), runId, true);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(getRun(db(), runId)).rejects.toThrow(/401/);
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.003, unconfirmed: 1 });
  reply({ request_id: "job", status: "IN_PROGRESS" });
  expect(await getRun(db(), runId)).toMatchObject({ status: "pending", remoteId: "job" });
});

test("Monid translates exclusive integer bounds and rejects an out-of-contract automatic read", async () => {
  setup();
  configure();
  const live = sftSearch("x", {
    limit: {
      title: "Page size",
      description: "Size",
      default: 3,
      examples: [3],
      type: "integer",
      exclusiveMinimum: 1.5,
      exclusiveMaximum: 5,
    },
  });
  const entry = monid(live, true);
  expect(entry.supported).toBe(true);
  expect(entry.fields[1]).toMatchObject({ minimum: 2, maximum: 4 });
  upsert(db(), [monid(live)]);
  reply(live);
  await expect(
    call(db(), { ...args, routeId: entry.routeId, input: { query: "Rome", limit: 5 } }, "agent"),
  ).rejects.toThrow(/invalid parameter/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(history(db()).recent).toHaveLength(0);
});
test.each([
  { exclusiveMaximum: 1 },
  { multipleOf: 2 },
  { oneOf: [] },
  { const: 3 },
  { exclusiveMinimum: true },
])("unhandled or impossible live Monid limits disable execution (%j)", (constraint) => {
  expect(monid(sftSearch("x", { limit: { type: "integer", ...constraint } }), true).supported).toBe(false);
});
test("unsupported Monid object and string constraints cannot be discarded", () => {
  const live = sftSearch("x", {});
  expect(
    monid({ ...live, input: { body: { ...live.input.body, not: { required: ["query"] } } } }, true).supported,
  ).toBe(false);
  expect(monid(sftSearch("x", { query: { type: "string", pattern: "^new$" } }), true).supported).toBe(false);
  expect(monid(sftSearch("x", { query: { type: "string", format: "uri" } }), true).supported).toBe(false);
  expect(monid(contract, true).supported).toBe(true);
});
test("the reviewed locale pattern remains enforced on a live Monid parameter", async () => {
  setup();
  configure();
  const live = {
    ...contract,
    provider: "litescrape",
    endpoint: "/google/search",
    method: "GET",
    input: {
      queryParams: {
        type: "object",
        properties: { q: { type: "string" }, gl: { type: "string", pattern: "^[a-z]{2}$" } },
      },
    },
  };
  const route = monid(live, true);
  expect(route.supported).toBe(true);
  upsert(db(), [monid(live)]);
  reply(live);
  await expect(
    call(db(), { ...args, routeId: route.routeId, input: { q: "Rome", gl: "bad" } }, "agent"),
  ).rejects.toThrow(/invalid parameter gl/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test.each(["another-run", "", null])("Monid rejects a mismatched submission tag %j", async (tag) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  reply({ ...done, tag, cost: price(0).amount, billing: undefined });
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "unknown", actualUsd: null });
  expect(run).not.toHaveProperty("data");
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});
test("a mismatched tag cannot settle a Monid poll, and a matching tag still works", async () => {
  setup();
  configure();
  reply(contract);
  fetcher.mockImplementationOnce(async (_url, opts) =>
    Response.json({ ...done, status: "RUNNING", tag: JSON.parse(opts.body).tag, billing: undefined }),
  );
  await call(db(), args, "agent");
  const { runId } = history(db()).recent[0]!;
  reply({ ...done, tag: "another-run" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  expect(budget(db()).daily.heldUsd).toBe(0.004);
  reply({ ...done, tag: runId });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003 });
});
const provider402 = { ...done, billing: undefined, output: undefined, providerResponse: { httpStatus: 402 } };
test.each([
  [{}, 0],
  [{ vendorCalls: [platformAttempt] }, null],
  [{ credentialSource: "platform" }, null],
  [{ vendorCalls: [{}, platformAttempt] }, null],
  [{ cost: price(0.002).amount }, 0.002],
  [{ billing: { reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 1000 } } }, 0.001],
  [{ billing: { reportedCost: { currency: "USD", unit: "CENT", value: 1 } } }, 0.01],
  [{ billing: { reportedCost: { currency: "USD", unit: "DOLLAR", value: 1 } } }, 1],
  [{ credentialSource: "workspace" }, null],
  [{ fallbackSkippedReason: "max_cost" }, null],
  [{ cost: { currency: "EUR", value: 1 } }, null],
  [{ vendorCalls: [{ credentialSource: "workspace" }] }, null],
] as const)("Monid provider 402 only defaults a missing platform charge to zero (%j)", async (evidence, actualUsd) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...provider402, ...evidence }, { status: 502 }));
  expect(await call(db(), args, "agent")).toMatchObject({ status: "failed", actualUsd });
  expect(budget(db()).daily.heldUsd).toBe(actualUsd === null ? 0.004 : 0);
});
test("the no-cost Monid provider 402 exception never clears an inspected workspace bill", async () => {
  setup();
  reply(workspace);
  await call(db(), args, "agent");
  reply(workspace);
  fetcher.mockResolvedValueOnce(Response.json(provider402, { status: 502 }));
  expect(await resolveApproval(db(), history(db()).pending[0]!.runId, true)).toMatchObject({
    status: "failed",
    actualUsd: null,
  });
  expect(budget(db()).daily.unconfirmed).toBe(1);
});

test.each([
  [{}, 0],
  [{ "X-Treg-Cost-Micro": "120" }, 0.00012],
  [{ "X-Treg-Cost-Micro": "" }, null],
  [{ "X-Treg-Cache": "miss" }, null],
  [{ "X-Treg-Call-Id": "" }, null],
  [{ "X-Treg-Idempotent-Replay": "true" }, null],
  [{ "X-Treg-Served-By": "tikhub" }, null],
  [{ "X-Treg-Served-Via": "own-key-fallback" }, null],
  [{ "X-Treg-Own-Key-Status": "401" }, null],
  [{ "X-Treg-Upstream-Failed": "1" }, null],
  [{ "X-Treg-Error": "1" }, null],
  [{ "X-Treg-Async": "1" }, null],
] as const)("only verified synchronous treg archive hits settle a zero header (%j)", async (extra, actualUsd) => {
  const headers = new Headers({
    "X-Treg-Cost-Micro": "0",
    "X-Treg-Call-Id": "archive-1",
    "X-Treg-Cache": "hit",
  });
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  const run = await approvedTreg(Response.json({ video: "test" }, { headers }));
  expect(run.actualUsd).toBe(actualUsd);
  configure({ dailyUsd: 1 });
  expect(budget(db()).daily.remainingUsd).toBe(actualUsd === null ? 0 : 1 - actualUsd);
});

test.each([
  "unauthorized",
  "invalid_token",
  "no session",
])("a marked treg 401 releases the shared budget (%s)", async (detail) => {
  const run = await approvedTreg(
    Response.json({ detail }, { status: 401, headers: { "X-Treg-Error": "1" } }),
  );
  expect(run).toMatchObject({ status: "failed", actualUsd: 0 });
  configure({ dailyUsd: 1, weeklyUsd: 2 });
  expect(budget(db()).weekly).toMatchObject({ remainingUsd: 2, heldUsd: 0, unconfirmed: 0 });
});
test.each([
  [{}, { detail: "unauthorized" }],
  [{ "X-Treg-Error": "1", "X-Treg-Served-By": "vendor" }, { error: "unauthorized" }],
  [{ "X-Treg-Error": "1", "X-Treg-Cost-Micro": "1300" }, { error: "unauthorized" }],
  [{ "X-Treg-Error": "1", "X-Treg-Idempotent-Replay": "1" }, { error: "unauthorized" }],
  [{ "X-Treg-Error": "1" }, { message: "unauthorized", tried: ["vendor"] }],
  [{ "X-Treg-Error": "1" }, { message: "unauthorized", _treg: { charged_micro: 3 } }],
  [{ "X-Treg-Error": "1" }, { message: "unauthorized", _treg: { served_by: "vendor" } }],
  [{ "X-Treg-Error": "1" }, null],
] as const)("ambiguous treg 401 retains its hold (case %#)", async (headers, body) => {
  const run = await approvedTreg(Response.json(body, { status: 401, headers }));
  expect(run).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.002, unconfirmed: 1 });
});

test("a 202 block waits for a verified zero-cost receipt before releasing funds", async () => {
  setup();
  configure();
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json(blocked, { status: 202 }));
  expect(await call(db(), args, "agent")).toMatchObject({ status: "pending", actualUsd: null });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
  reply(blocked);
  expect(await getRun(db(), history(db()).recent[0]!.runId)).toMatchObject({
    status: "failed",
    actualUsd: 0,
  });
  expect(budget(db()).daily.heldUsd).toBe(0);
});
test.each([
  "COMPLETED",
  "FAILED",
  "BLOCKED",
  "TIMED_OUT",
  "RUNNING",
])("Monid 202 %s is only an acceptance until polled", async (status) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  fetcher.mockImplementationOnce(async (_url, opts) =>
    Response.json(
      {
        runId: done.runId,
        provider: contract.provider,
        endpoint: contract.endpoint,
        tag: JSON.parse(opts.body).tag,
        status,
        price: contract.price,
        createdAt: new Date().toISOString(),
      },
      { status: 202 },
    ),
  );
  const submitted = await call(db(), args, "agent");
  expect(submitted).toMatchObject({ status: "pending", remoteId: done.runId, actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, remainingUsd: 0 });
  const { runId } = history(db()).recent[0]!;
  reply({ ...done, tag: runId });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003, data: done.output });
  expect(fetcher.mock.calls[2]?.[0]).toContain("/v1/runs/upstream?");
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, remainingUsd: 0.001 });
});
test.each([
  ["READY", 402],
  ["RUNNING", 503],
  ["STOPPING", 500],
  ["UNRECOGNIZED", 404],
] as const)("Monid %s retains the full hold despite provider HTTP %i", async (status, httpStatus) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  const receipt = { runId: done.runId, provider: done.provider, endpoint: done.endpoint };
  fetcher.mockResolvedValueOnce(Response.json({ ...receipt, status: "READY" }, { status: 202 }));
  const { runId } = await call(db(), args, "agent");
  reply({ ...receipt, status, providerResponse: { httpStatus }, cost: price(0).amount });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "pending",
    remoteId: done.runId,
    actualUsd: null,
    canSettle: false,
  });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.004, spentUsd: 0, remainingUsd: 0 });
  reply(done);
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", actualUsd: 0.003 });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.003, remainingUsd: 0.001 });
  expect(fetcher).toHaveBeenCalledTimes(4);
});
test("Monid interprets provider failure only after completion, including on synchronous submission", async () => {
  setup();
  configure();
  reply(contract);
  const receipt = { ...done, providerResponse: { httpStatus: 503 } };
  reply({ ...receipt, status: "RUNNING", billing: undefined });
  const submitted = await call(db(), args, "agent");
  expect(submitted).toMatchObject({ status: "pending", actualUsd: null });
  reply(receipt);
  expect(await getRun(db(), submitted.runId)).toMatchObject({ status: "failed", actualUsd: 0.003 });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.003 });
});
test.each([
  { tag: "other" },
  { endpoint: "/wrong" },
  { provider: "other" },
])("Monid 202 cannot attach a mismatched job (%j)", async (change) => {
  setup();
  configure();
  reply(contract);
  fetcher.mockResolvedValueOnce(Response.json({ ...done, ...change }, { status: 202 }));
  expect(await call(db(), args, "agent")).toMatchObject({
    status: "unknown",
    remoteId: null,
    actualUsd: null,
  });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});

test.each([
  { exclusiveMaximum: 5 },
  { multipleOf: 2 },
  { not: { const: 5 } },
  { format: "unrecognized" },
])("treg approval cannot bypass a new restriction (%j)", async (filter) => {
  setup("treg");
  const endpoint = tregVideoSearch({ note: "filter", example: 5, default: 1 });
  const route = treg(endpoint);
  expect(route.supported).toBe(true);
  upsert(db(), [route]);
  reply({ endpoint });
  await call(db(), { ...args, routeId: route.routeId, input: { q: "cats", limit: 5 } }, "agent");
  reply({ endpoint: tregVideoSearch(filter) });
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(
    /invalid parameter|executable route/,
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(history(db()).pendingCount).toBe(1);
});
test("treg accepts documented URL annotations and intersects exclusive integer limits", () => {
  const entry = treg(
    tregVideoSearch({ exclusiveMinimum: 1.5, exclusiveMaximum: 5, description: "Count", note: "Filter" }),
  );
  expect(entry.supported).toBe(true);
  expect(entry.fields[1]).toMatchObject({ minimum: 2, maximum: 4, description: "Filter" });
  const body = {
    ...routed.input.body,
    url: { ...routed.input.body.url, format: "url", note: "identity", example: "https://douyin.com/" },
  };
  expect(treg({ ...routed, input: { ...routed.input, body } }).supported).toBe(true);
  expect(
    treg({ ...routed, input: { ...routed.input, body: { ...body, video_id: body.url } } }).supported,
  ).toBe(false);
});

test.each([
  true,
  false,
])("search ranks verified automatic reads before equally relevant workspace routes with a stable offset (capped %s)", async (capped) => {
  setup();
  configure({ dailyUsd: capped ? 1 : null });
  const second = {
    ...contract,
    provider: "tikhub",
    endpoint: "/api/v1/douyin/app/v3/fetch_one_video",
    method: "GET",
    input: {
      queryParams: { type: "object", properties: { aweme_id: { type: "string" } }, required: ["aweme_id"] },
    },
  };
  upsert(db(), [monid(second)]);
  fetcher.mockImplementation(async (_url, request) =>
    Response.json(JSON.parse(request.body).provider === "tikhub" ? second : workspace),
  );
  const page = (limit: number, offset = 0) =>
    search(
      db(),
      searchSchema.parse({ query: "douyin.video.detail", limit, offset, filters: { gateway: "monid" } }),
      decisions(db()),
    );
  const full = await page(2);
  expect(full.results[0]).toMatchObject({
    routeId: monid(second).routeId,
    availability: "callable",
    decisionHint: "auto",
  });
  expect(full.results[1]).toMatchObject({
    routeId: item.routeId,
    availability: capped ? "blocked" : "callable",
  });
  const first = await page(1);
  expect(first.nextOffset).toBe(1);
  const tail = await page(1, 1);
  expect(tail.nextOffset).toBeNull();
  expect([...first.results, ...tail.results]).toEqual(full.results);
});

test.each(
  ["x".repeat(65000), '汉"\\'.repeat(30000), "🌍".repeat(80000)].map((payload) => [payload] as const),
)("large agent results keep receipt fields and a bounded preview (case %#)", async (payload) => {
  const headers = { "X-Treg-Call-Id": "receipt", "X-Treg-Cost-Micro": "1300" };
  const run = await approvedTreg(Response.json({ payload }, { headers }));
  const { runId } = history(db()).recent[0]!;
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  const get = createGetRun({ name: "get_run" } as never, { appContext: ctx() } as never);
  const result = await get.execute({ runId });
  expect(result).toMatchObject({
    status: "ok",
    data: {
      runId,
      remoteId: "receipt",
      status: "ok",
      actualUsd: 0.0013,
      routeId: treg(routed).routeId,
      data: { truncated: true, preview: expect.stringContaining("payload") },
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(60000);
  expect(run).toMatchObject({ status: "ok", actualUsd: 0.0013 });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

test("31 approvals paginate independently, count all requests and recover after the last item is resolved", async () => {
  setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 31; i++) {
    reply(contract);
    await call(db(), { ...args, approvalOnly: true, requestId: "request-" + i }, "agent");
  }
  const first = await (await api("state")).json();
  const last = await (await api("state?pendingOffset=30")).json();
  expect(first.history.pendingCount).toBe(31);
  expect(first.history.pending).toHaveLength(30);
  expect(last.history.pendingCount).toBe(31);
  expect(last.history.pending).toHaveLength(1);
  const all = [...first.history.pending, ...last.history.pending];
  expect(new Set(all.map((r) => r.runId)).size).toBe(31);
  expect(last.history.recent).toEqual(first.history.recent);
  expect((await (await api("state?offset=30")).json()).history.pending).toEqual(first.history.pending);
  await resolveApproval(db(), last.history.pending[0].runId, false);
  const after = await (await api("state?pendingOffset=30")).json();
  expect(after.history.pendingCount).toBe(30);
  expect(after.history.pendingOffset).toBe(0);
  expect(after.history.pending).toHaveLength(30);
  expect((await api("state?pendingOffset=-1")).status).toBe(400);
  expect(budget(db()).daily.heldUsd).toBe(0);
});

test.each([
  "opted_out",
  "opted_out_answer",
])("an initial marked treg 451 %s releases the hold without a retry", async (error) => {
  const run = await approvedTreg(Response.json({ error }, { status: 451, headers: { "X-Treg-Error": "1" } }));
  expect(run).toMatchObject({ status: "failed", actualUsd: 0 });
  configure({ weeklyUsd: 2 });
  expect(budget(db()).weekly).toMatchObject({ heldUsd: 0, remainingUsd: 2, unconfirmed: 0 });
  expect(fetcher).toHaveBeenCalledTimes(3);
});
test.each([
  [{}, {}],
  [{ "X-Treg-Error": "1", "X-Treg-Async": "1" }, {}],
  [{ "X-Treg-Error": "1", "X-Treg-Idempotent-Replay": "1" }, {}],
  [{ "X-Treg-Error": "1", "X-Treg-Cost-Micro": "1200" }, {}],
  [{ "X-Treg-Error": "1", "X-Treg-Own-Key-Status": "401" }, {}],
  [{ "X-Treg-Error": "1" }, { charged: true }],
  [{ "X-Treg-Error": "1" }, { _treg: { charged_micro: 1200 } }],
  [{ "X-Treg-Error": "1" }, { error: "other" }],
] as const)("ambiguous or billed treg 451 cannot be recorded as free (case %#)", async (headers, evidence) => {
  const run = await approvedTreg(
    Response.json({ error: "opted_out", ...evidence }, { status: 451, headers }),
  );
  expect(run.actualUsd).toBeNull();
  expect(budget(db()).daily.heldUsd).toBe(0.002);
});
test("a withheld async treg answer does not release a prior reservation", async () => {
  const run = await approvedTreg(
    Response.json({}, { status: 202, headers: { "X-Treg-Call-Id": "pending-1" } }),
  );
  expect(run.status).toBe("pending");
  fetcher.mockResolvedValueOnce(
    Response.json(
      { error: "opted_out_answer", charged: true },
      { status: 451, headers: { "X-Treg-Error": "1" } },
    ),
  );
  await expect(getRun(db(), history(db()).recent[0]!.runId)).rejects.toThrow(/451/);
  expect(budget(db()).daily.heldUsd).toBe(0.002);
});

test.each([
  [{}, 0],
  [{ cost: price(0.002).amount }, 0.002],
  [{ billing: { actualCost: price(0.001).amount } }, 0.001],
  [{ credentialSource: "workspace" }, null],
  [{ fallbackReason: "vendor" }, null],
  [{ status: "FAILED" }, null],
  [{ billing: {} }, null],
] as const)("a polled Monid 402 only releases an unbilled completed platform receipt (%j)", async (extra, actualUsd) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  fetcher.mockResolvedValueOnce(
    Response.json({ ...provider402, status: "RUNNING", providerResponse: undefined }, { status: 202 }),
  );
  await call(db(), args, "agent");
  const { runId } = history(db()).recent[0]!;
  reply({ ...provider402, tag: runId, ...extra });
  expect(await getRun(db(), runId)).toMatchObject({ status: "failed", actualUsd });
  expect(budget(db()).daily.heldUsd).toBe(actualUsd === null ? 0.004 : 0);
});

test.each([
  { additionalProperties: false },
  { additionalProperties: { type: "string" } },
  { type: "array" },
  { allOf: [{ not: { required: ["num_images"] } }] },
  { maxProperties: 3 },
  { minProperties: 5 },
  { dependentRequired: { prompt: ["seed"] } },
  { required: ["prompt", "seed"] },
])("fal rejects object-level drift before approving (%j)", async (change) => {
  setup("fal");
  falInspection();
  await call(db(), falCall, "agent");
  falInspection({}, {}, change);
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(budget(db()).daily.heldUsd).toBe(0);
});
test("fal permits a closed object declaring every key of the submitted payload", async () => {
  setup("fal");
  falInspection(
    { enable_safety_checker: { type: "boolean" } },
    {},
    {
      type: "object",
      additionalProperties: false,
      minProperties: 4,
      maxProperties: 4,
      "x-fal-order-properties": ["prompt", "num_images", "image_size", "enable_safety_checker"],
    },
  );
  expect(await call(db(), { ...falCall, dryRun: true }, "agent")).toMatchObject({
    entry: { supported: true },
  });
});
test.each([
  false,
  true,
])("field order alone cannot invalidate approval (substantive change %s)", async (changed) => {
  setup("treg");
  const { url, video_id } = routed.input.body;
  reply({ endpoint: routed });
  await call(db(), { ...args, routeId: treg(routed).routeId, input: { video_id: "1234" } }, "agent");
  reply({
    endpoint: {
      ...routed,
      input: { ...routed.input, body: { url, video_id: changed ? { ...video_id, maxLength: 5 } : video_id } },
    },
  });
  const runId = history(db()).pending[0]!.runId;
  if (changed) {
    await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/quote changed/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } else {
    reply({ title: "Example" }, { "X-Treg-Cost-Micro": "1300" });
    expect(await resolveApproval(db(), runId, true)).toMatchObject({ status: "ok", actualUsd: 0.0013 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  }
});

test.each([
  false,
  true,
])("approval compares enum values independently of order (changed %s)", async (changed) => {
  setup("treg");
  const endpoint = tregVideoSearch({ enum: [5, 10] });
  const route = treg(endpoint);
  upsert(db(), [route]);
  reply({ endpoint });
  const { runId } = await call(
    db(),
    { ...args, routeId: route.routeId, input: { q: "cats", limit: 5 } },
    "agent",
  );
  reply({ endpoint: tregVideoSearch({ enum: [changed ? 20 : 10, 5] }) });
  if (changed) {
    await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/quote changed/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } else {
    reply({ videos: [] }, { "X-Treg-Cost-Micro": "1300" });
    expect(await resolveApproval(db(), runId, true)).toMatchObject({ status: "ok", actualUsd: 0.0013 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  }
});
test("Unicode code points determine input and enum lengths before automatic submission", async () => {
  setup();
  configure();
  const query = { type: "string", minLength: 2, maxLength: 2 };
  const live = sftSearch("x", { query });
  const route = monid(live);
  upsert(db(), [route]);
  const lookup = (query: string) =>
    call(db(), { ...args, routeId: route.routeId, input: { query } }, "agent");
  reply(live);
  await expect(lookup("🚀")).rejects.toThrow(/invalid parameter/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const values = sftSearch("x", { query: { ...query, enum: ["🚀", "🚀月", "🚀🚀", "🌍ab"] } });
  expect(monid(values, true).fields[0]?.enum).toEqual(["🚀月", "🚀🚀"]);
  reply(values);
  reply({ ...done, provider: live.provider, endpoint: live.endpoint });
  expect(await lookup("🚀月")).toMatchObject({ status: "ok" });
});
test("the action input cap also counts code points", () => {
  const parse = (text: string) => callSchema.safeParse({ ...args, input: { text } }).success;
  expect(parse("🚀".repeat(2048))).toBe(true);
  expect(parse("🚀".repeat(2049))).toBe(false);
});

test.each([
  [{ ...price(0.004).amount, unit: "CENT" }, undefined],
  [{ ...price(4000).amount, unit: "MICRO_DOLLAR" }, undefined],
  [undefined, { actualCost: { ...price(0.004).amount, unit: "CENT" } }],
  [undefined, { reportedCost: { currency: "USD", unit: "CENT", value: 0.4 } }],
  [undefined, { reportedCost: price(0.001).amount }],
  [price(0).amount, { reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 4000 } }],
  [price(0.004).amount, { reportedCost: price(0).amount }],
  [undefined, { reportedCost: price(0.001).amount, actualCost: price(0.003).amount }],
  [price(0).amount, { actualCost: { currency: "EUR", value: 0.01 } }],
  [{ currency: "USD", value: -1 }, { reportedCost: price(0).amount }],
] as const)("conflicting or invalid Monid amounts cannot release the hold (case %#)", async (cost, billing) => {
  setup();
  configure({ dailyUsd: 0.004 });
  reply(contract);
  reply({ ...done, cost, billing });
  const run = await call(db(), args, "agent");
  expect(run).toMatchObject({ status: "ok", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0, heldUsd: 0.004, remainingUsd: 0 });
});
test("legacy units cannot reduce a live dollar quote or settle a workspace bill", async () => {
  setup();
  configure();
  const amount = { ...price(0.004).amount, unit: "CENT" };
  const invalid = { ...contract, price: { type: "PER_CALL", amount } };
  reply(invalid);
  await expect(call(db(), args, "agent")).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(history(db()).recent).toHaveLength(0);
  reply(contract);
  reply({ ...done, billing: undefined, credentialSource: "workspace", vendorReportedCost: amount });
  expect(await call(db(), args, "agent")).toMatchObject({ actualUsd: null });
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});
test("matching Monid amounts in different units settle once on poll", async () => {
  setup();
  configure({ dailyUsd: 1 });
  reply(contract);
  fetcher.mockResolvedValueOnce(
    Response.json({ ...done, status: "RUNNING", billing: undefined, output: undefined }, { status: 202 }),
  );
  await call(db(), args, "agent");
  reply({
    ...done,
    cost: price(0.003).amount,
    billing: {
      reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 3000 },
      actualCost: price(0.003).amount,
    },
  });
  expect(await getRun(db(), history(db()).recent[0]!.runId)).toMatchObject({
    status: "ok",
    actualUsd: 0.003,
  });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.003, heldUsd: 0, remainingUsd: 0.997 });
});
test.each([
  [{ _treg: { tried: ["vendor"] } }, {}],
  [{ _treg: { served_by: "vendor" } }, {}],
  [{}, { "X-Treg-Own-Key-Status": "200" }],
] as const)("dispatch evidence overrides a marked treg insufficient_balance (case %#)", async (body, headers) => {
  const result = await approvedTreg(
    Response.json(
      { error: "insufficient_balance", ...body },
      { status: 402, headers: { "X-Treg-Error": "1", ...headers } },
    ),
  );
  expect(result).toMatchObject({ status: "unknown", actualUsd: null });
  expect(budget(db()).daily.heldUsd).toBe(0.002);
});

// Simulate the two host passes, with the same root id and an engine-owned
// approval id. No input supplied to the public action can stand in for replay.
function conversation() {
  const appContext = ctx();
  let rootExecutionId = "first-turn";
  let initiator = "agent:main";
  let parent = false;
  let decision = "pending";
  let saved: Record<string, unknown>;
  const deps = { appContext, approvalsRepo: { findById: vi.fn(async () => ({ status: decision })) } };
  const request = createAction({ name: "api-hub:call" } as never, deps);
  const approve = approveCallAction({ name: "api-hub:approve_call", requiresApproval: true } as never, deps);
  const status = createGetRun({ name: "api-hub:get_run" } as never, deps);
  const sync = syncApprovalsAction({ name: "api-hub:sync_approvals" } as never, deps);
  setCurrentActionContextResolver(
    () =>
      ({
        rootExecutionId,
        initiator,
        actorKind: "guardian",
        channelContext: { channel: "webchat", threadId: "original", threadType: "private" },
        ...(parent ? { callerAppId: "api-hub", parentActionName: "api-hub:call" } : {}),
      }) as never,
  );
  const nested = vi.fn(async (name: string, args: Record<string, unknown>) => {
    expect(name).toBe("api-hub:approve_call");
    parent = true;
    try {
      if (initiator.startsWith("approval:")) {
        expect(args).toEqual(saved);
        return await approve.execute(args);
      }
      saved = args;
      return {
        status: "pending_approval",
        approval: { actionName: name, approvalId: "rome-1", description: "Review" },
      };
    } finally {
      parent = false;
    }
  });
  Object.assign(appContext, { runAction: nested });
  return {
    request,
    status,
    approve,
    sync,
    nested,
    reader: deps.approvalsRepo.findById,
    retry() {
      rootExecutionId = "another-turn";
      return request.execute(args);
    },
    reject() {
      decision = "rejected";
    },
    preview() {
      parent = true;
      try {
        return approve.preview!(saved);
      } finally {
        parent = false;
      }
    },
    replay(id = "rome-1") {
      rootExecutionId = "first-turn";
      initiator = "approval:" + id;
      return request.execute(args);
    },
  };
}
test("identical-looking fal calls have distinct references without exposing prompts in Rome", async () => {
  setup("fal");
  const previews = [];
  for (const requestId of ["fal-one", "fal-two"]) {
    const c = conversation();
    falInspection();
    const prompt = "confidential " + requestId;
    await c.request.execute({ ...falCall, requestId, input: { prompt } });
    const pending = history(db()).pending.find((p) => p.call.requestId === requestId)!;
    const preview = await c.preview();
    expect(preview).toMatchObject({
      summary: expect.stringContaining("Approvals #" + pending.runId.slice(0, 8)),
    });
    expect(JSON.stringify(preview)).not.toContain(prompt);
    expect(pending.call.input.prompt).toBe(prompt);
    previews.push(preview);
  }
  expect(previews[0]).not.toEqual(previews[1]);
});
test("Rome alone approves the stored request, keeps native card fields minimal and dispatches once", async () => {
  setup();
  const c = conversation();
  reply(contract);
  expect(await c.request.execute(args)).toMatchObject({
    status: "pending_approval",
    approval: { approvalId: "rome-1" },
  });
  const p = history(db()).pending[0]!;
  expect(p).toMatchObject({ managedByRome: true, romeApprovalId: "rome-1", call: { input } });
  expect(c.nested).toHaveBeenCalledWith("api-hub:approve_call", { runId: p.runId });
  const preview = await c.preview();
  expect(preview).toEqual({
    kind: "generic",
    title: p.operation + " · Monid",
    summary:
      "Max $0.004\nAutomatic public reads are disabled\nInputs → API Hub / Approvals #" + p.runId.slice(0, 8),
  });
  expect(JSON.stringify(preview)).not.toContain(input.url);
  expect(await c.approve.execute({ runId: p.runId })).toMatchObject({ status: "error" });
  expect(await c.approve.execute({ runId: p.runId, approve: true })).toMatchObject({ status: "error" });
  for (const approve of [true, false])
    expect((await api("resolve", { runId: p.runId, approve })).status).toBe(409);
  expect(await c.retry()).toMatchObject({
    status: "ok",
    data: { status: "approval", approvalReason: p.warning },
  });
  expect(await c.status.execute({ runId: p.runId })).toMatchObject({ data: { approvalReason: p.warning } });
  expect(c.nested).toHaveBeenCalledTimes(1);
  expect(await c.replay("different")).toMatchObject({ status: "error" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(budget(db()).daily.heldUsd).toBe(0);
  reply(contract);
  reply(done);
  expect(await c.replay()).toMatchObject({
    status: "ok",
    data: { status: "ok", data: done.output, actualUsd: 0.003 },
  });
  expect(await c.replay()).toMatchObject({ status: "ok", data: { status: "ok" } });
  expect(history(db()).pendingCount).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.003, heldUsd: 0 });
});
test.each([
  "dashboard",
  "lookup",
  "retry",
])("Rome rejection synchronizes on %s without charging", async (via) => {
  setup();
  const c = conversation();
  reply(contract);
  await c.request.execute(args);
  const { runId } = history(db()).pending[0]!;
  c.reject();
  if (via === "dashboard") await c.sync.execute({});
  else if (via === "lookup") await c.status.execute({ runId });
  else await c.retry();
  expect(c.reader).toHaveBeenCalledWith("rome-1");
  expect(history(db()).recent[0]!.status).toBe("rejected");
  expect(db().select().from(runs).get()?.approval).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0, heldUsd: 0 });
});
test.each([
  "quote",
  "policy",
  "key",
  "expiry",
  "lost",
])("Rome approval replay rechecks %s and cannot turn into a new submission", async (change) => {
  setup();
  const c = conversation();
  reply(contract);
  await c.request.execute(args);
  if (change === "policy") configure({ paused: true });
  if (change === "key") setAccount(db(), "monid", "replacement-test-key", true);
  if (change === "expiry")
    db()
      .update(runs)
      .set({ created: Date.now() - 16 * 60000 })
      .run();
  if (change === "lost") {
    db().delete(runs).run();
    configure();
  }
  reply(change === "quote" ? { ...contract, price: price(0.008) } : contract);
  const result = await c.replay();
  if (change === "expiry") expect(result).toMatchObject({ data: { status: "expired" } });
  else expect(result.status).toBe("error");
  expect(fetcher.mock.calls.every(([url]) => url.endsWith("/v1/inspect"))).toBe(true);
  expect(history(db()).pendingCount).toBe(0);
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0, heldUsd: 0 });
});
test("a preview, a blocked submission and an auto-approved call do not generate Rome cards", async () => {
  setup();
  const c = conversation();
  reply(contract);
  await c.request.execute({ ...args, dryRun: true });
  configure({ paused: true });
  reply(contract);
  expect((await c.request.execute(args)).status).toBe("error");
  configure({ paused: false });
  reply(contract);
  reply(done);
  expect(await c.request.execute(args)).toMatchObject({ status: "ok", data: { status: "ok" } });
  expect(c.nested).not.toHaveBeenCalled();
});
test("an unreachable Rome approval gate fails closed and cannot be resolved locally", async () => {
  setup();
  const c = conversation();
  reply(contract);
  c.nested.mockRejectedValueOnce(new Error("Unavailable"));
  expect((await c.request.execute(args)).status).toBe("error");
  expect(history(db()).recent[0]?.status).toBe("failed");
  expect(history(db()).pendingCount).toBe(0);
  expect(budget(db()).daily.heldUsd).toBe(0);
});

test("compatibility prices stay discovery-only and cannot authorize a capped Monid read", async () => {
  setup();
  configure({ dailyUsd: 1 });
  const scalar = { ...contract, price: { type: "PER_CALL", amount: 0.004, currency: "USD" } };
  expect(monid(scalar).priceUsd).toBe(0.004);
  expect(monid(scalar, true)).toMatchObject({ supported: false, platformBillingConfirmed: false });
  reply(scalar);
  await expect(call(db(), { ...args, maxCostUsd: 0.005 }, "agent")).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(history(db()).recent).toHaveLength(0);
});
test.each([
  [422, "invalid_identity"],
  [502, "suppression_answer_unreadable"],
  [503, "suppression_answer_timeout"],
  [429, "suppression_refusal_limit"],
] as const)("confirmed initial treg refusal %i %s clears the estimate", async (status, error) => {
  const r = await approvedTreg(Response.json({ error }, { status, headers: { "X-Treg-Error": "1" } }));
  expect(r).toMatchObject({ status: "failed", actualUsd: 0 });
  configure({ weeklyUsd: 2 });
  expect(budget(db()).weekly.remainingUsd).toBe(2);
});
test.each([
  { "X-Treg-Cost-Micro": "2" },
  { "X-Treg-Idempotent-Replay": "true" },
  { "X-Treg-Served-By": "upstream" },
])("preserve uncertain suppression charges when a response shows activity (%j)", async (headers) => {
  const r = await approvedTreg(
    Response.json(
      { error: "suppression_answer_timeout" },
      { status: 503, headers: { "X-Treg-Error": "1", ...headers } },
    ),
  );
  expect(r.actualUsd).toBeNull();
  expect(budget(db()).daily.heldUsd).toBe(0.002);
});
test.each([
  400, 410, 422, 429, 503,
])("catalog resumes after a rejected cursor but preserves it across a transient HTTP %i", async (status) => {
  db().insert(sync).values({ gateway: "monid", cursor: "obsolete" }).run();
  reply({ items: [contract], cursor: "replacement" });
  fetcher.mockResolvedValueOnce(Response.json({ error: "invalid_cursor" }, { status }));
  fetcher.mockImplementation(async () => Response.json({ items: [] }));
  await synchronize(db(), "monid", true);
  expect(fetcher.mock.calls[1]![0]).toContain("cursor=obsolete");
  const state = db().select().from(sync).get()!;
  if (status === 429 || status >= 500) {
    expect(state.cursor).toBe("obsolete");
    expect(state.error).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(2);
  } else {
    expect(fetcher.mock.calls[2]![0]).toContain("cursor=replacement");
    expect(fetcher.mock.calls[3]![0]).toContain("q=douyin");
    expect(state).toMatchObject({ cursor: null, error: null });
  }
});
test.each([
  undefined,
  "#/components/schemas/ChangedInput",
  "https://example.org/schema",
])("fal rechecks the POST operation's schema reference before dispatch (%s)", async (ref) => {
  setup("fal");
  falInspection();
  await call(db(), falCall, "agent");
  const openapi = {
    ...model.openapi,
    paths: ref
      ? {
          "/fal-ai/flux/schnell": {
            post: { requestBody: { content: { "application/json": { schema: { $ref: ref } } } } },
          },
        }
      : {},
  };
  reply({ models: [{ ...model, openapi }] });
  reply({ prices: [] });
  await expect(resolveApproval(db(), history(db()).pending[0]!.runId, true)).rejects.toThrow();
  expect(fetcher.mock.calls.some(([url]) => url.includes("queue.fal.run"))).toBe(false);
});
test("a completed fal input error can be billed and only a guardian can record the verified total once", async () => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "fal-job" });
  await call(db(), falCall, "agent");
  const { runId } = history(db()).pending[0]!;
  const total = { runId, actualUsd: 0.0023 };
  expect((await api("settle", total)).status).toBe(409);
  await resolveApproval(db(), runId, true);
  expect((await api("settle", total)).status).toBe(409);
  reply({
    request_id: "fal-job",
    status: "COMPLETED",
    error: "Invalid input",
    error_type: "validation_error",
    metrics: { inference_time: 0.5 },
  });
  expect(await getRun(db(), runId)).toMatchObject({ status: "failed", actualUsd: null, canSettle: true });
  configure({ weeklyUsd: 2 });
  expect(budget(db()).weekly.remainingUsd).toBe(0);
  expect((await api("settle", total, "loopback")).status).toBe(403);
  for (const actualUsd of [null, -1, 0.0000001, "0", 1000001]) {
    expect((await api("settle", { runId, actualUsd })).status).toBe(400);
  }
  expect(await (await api("settle", total)).json()).toMatchObject({
    status: "failed",
    actualUsd: 0.0023,
    canSettle: false,
    confirmedAt: expect.any(Number),
  });
  expect((await api("settle", { runId, actualUsd: 0 })).status).toBe(409);
  expect(budget(db()).weekly).toMatchObject({
    unconfirmed: 0,
    remainingUsd: 1.9977,
    spentUsd: 0.0023,
    heldUsd: 0,
  });
  expect(fetcher).toHaveBeenCalledTimes(6);
});
test("manual settlement cannot replace a provider charge and an unconfirmed Monid overage pauses spending", async () => {
  setup();
  configure();
  reply(contract);
  reply(done);
  const paid = await call(db(), args, "agent");
  expect((await api("settle", { runId: paid.runId, actualUsd: 0 })).status).toBe(409);
  reply(contract);
  const uncertain = await call(db(), { ...args, requestId: "uncertain" }, "agent");
  expect((await api("settle", { runId: uncertain.runId, actualUsd: 0.006 })).status).toBe(200);
  expect(budget(db()).policy.paused).toBe(true);
  expect(budget(db()).weekly.spentUsd).toBe(0.009);
});

test.each([
  "remove",
  "replace",
  "restore",
])("guardian can retire a recent pending job only after key rotation (%s)", async (change) => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "fal-job" });
  const { runId } = await call(db(), falCall, "agent");
  const retire = () => api("retire", { runId });
  expect((await retire()).status).toBe(409);
  await resolveApproval(db(), runId, true);
  configure({ weeklyUsd: 2 });
  const before = budget(db()).weekly;
  expect(before).toMatchObject({ unconfirmed: 1, remainingUsd: 0 });
  expect((await retire()).status).toBe(409);
  setAccount(db(), "fal", undefined, false);
  expect(history(db()).recent[0]?.canRetire).toBe(false);
  expect((await retire()).status).toBe(409);
  setAccount(db(), "fal", change === "replace" ? "new-test-key" : null, change === "replace");
  if (change === "restore") setAccount(db(), "fal", key, true);
  expect(history(db()).recent[0]).toMatchObject({
    canRetire: true,
    retireReason: "key_changed",
    canSettle: false,
    status: "pending",
    remoteId: "fal-job",
  });
  await expect(getRun(db(), runId)).rejects.toThrow(/Original connection/);
  expect((await api("retire", { runId }, "loopback")).status).toBe(403);
  const total = { runId, actualUsd: 0.0023 };
  expect((await api("settle", total)).status).toBe(409);
  expect(await (await retire()).json()).toMatchObject({
    status: "unknown",
    canSettle: true,
    actualUsd: null,
    remoteId: "fal-job",
  });
  expect(budget(db()).weekly).toEqual(before);
  expect((await retire()).status).toBe(409);
  expect((await api("settle", total)).status).toBe(200);
  expect((await api("settle", total)).status).toBe(409);
  expect(budget(db()).weekly).toMatchObject({
    spentUsd: 0.0023,
    heldUsd: 0,
    remainingUsd: 1.9977,
    unconfirmed: 0,
  });
  expect(await call(db(), falCall, "agent")).toMatchObject({ runId, status: "unknown", actualUsd: 0.0023 });
  expect(fetcher).toHaveBeenCalledTimes(5);
});

test("a late poll cannot overwrite the verified charge on a retired job", async () => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "fal-job" });
  const { runId } = await call(db(), falCall, "agent");
  await resolveApproval(db(), runId, true);
  const delayed = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => delayed.promise);
  const poll = getRun(db(), runId);
  expect(fetcher).toHaveBeenCalledTimes(6);
  setAccount(db(), "fal", null, false);
  expect((await api("retire", { runId })).status).toBe(200);
  expect((await api("settle", { runId, actualUsd: 0.0023 })).status).toBe(200);
  delayed.resolve(Response.json({ request_id: "fal-job", status: "COMPLETED", error: "late failure" }));
  expect(await poll).toMatchObject({ status: "unknown", actualUsd: 0.0023, canSettle: false });
  expect(budget(db()).weekly.spentUsd).toBe(0.0023);
});

const perResult = { type: "PER_RESULT", amount: price(0.012).amount };
const selector = { label: "Count", key: "count", in: "output" };
test.each([
  { default: perResult, selectors: [selector] },
  { default: perResult },
  { selectors: [selector] },
  { period: { unit: "DAY", count: 1 } },
  { per: 10 },
  { unit: "result" },
  { flatFee: price(0.001).amount },
  { tiers: [] },
  { variants: [] },
  { unknownRate: 1 },
])("only simple Monid per-call prices can authorize a capped read (%j)", async (rule) => {
  setup();
  configure({ dailyUsd: 0.004 });
  const live = { ...contract, price: { ...contract.price, ...rule } };
  reply(live);
  await expect(call(db(), { ...args, maxCostUsd: 0.004 }, "agent")).rejects.toThrow(/executable/);
  expect(monid(live, true)).toMatchObject({
    supported: false,
    fixed: false,
    platformBillingConfirmed: false,
    priceUsd: null,
  });
  expect(history(db()).recent).toHaveLength(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test("Monid pricing notes are allowed but a new selector blocks approval replay", async () => {
  setup();
  const plain = { ...contract, price: { ...contract.price, notes: ["Public lookup"] } };
  expect(monid(plain, true)).toMatchObject({ supported: true, fixed: true, priceUsd: 0.004 });
  reply(plain);
  const { runId } = await call(db(), args, "agent");
  reply({ ...plain, price: { ...plain.price, selectors: [selector] } });
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test.each([
  [404, "unknown"],
  [422, "failed"],
  [499, "failed"],
] as const)("fal result %i preserves the accepted ID and hold until guardian settlement", async (status, outcome) => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "job" });
  const { runId } = await call(db(), falCall, "agent");
  await resolveApproval(db(), runId, true);
  configure({ weeklyUsd: 2 });
  reply({ request_id: "job", status: "COMPLETED" });
  fetcher.mockResolvedValueOnce(new Response(null, { status }));
  const terminal = await getRun(db(), runId);
  expect(terminal).toMatchObject({ remoteId: "job", status: outcome, actualUsd: null, canSettle: true });
  expect(budget(db()).weekly).toMatchObject({ remainingUsd: 0, unconfirmed: 1, heldUsd: 0.003 });
  expect(await getRun(db(), runId)).toEqual(terminal);
  expect((await api("settle", { runId, actualUsd: 0.0023 })).status).toBe(200);
  expect(budget(db()).weekly).toMatchObject({ remainingUsd: 1.9977, spentUsd: 0.0023, heldUsd: 0 });
  expect(fetcher).toHaveBeenCalledTimes(7);
});
test("fal status and result lookups remain retryable on unconfirmed or transient errors", async () => {
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "job" });
  const { runId } = await call(db(), falCall, "agent");
  await resolveApproval(db(), runId, true);
  for (const status of [404, 422, 499]) {
    fetcher.mockResolvedValueOnce(new Response(null, { status }));
    await expect(getRun(db(), runId)).rejects.toThrow(String(status));
  }
  reply({ request_id: "other", status: "COMPLETED" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  reply({ request_id: "job", status: "COMPLETED" });
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(getRun(db(), runId)).rejects.toThrow(/503/);
  expect(history(db()).recent[0]).toMatchObject({ status: "pending", canSettle: false });
  reply({ request_id: "job", status: "COMPLETED" });
  reply({ images: ["test"] });
  expect(await getRun(db(), runId)).toMatchObject({ status: "ok", data: { images: ["test"] } });
  expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

const converted = { type: "per_success", value: 0.1, currency: "CNY", usd: 0.01476, unit: "call" };
const hunterCost = {
  type: "per_result",
  currency: "credit",
  value: 1,
  per: 10,
  unit: "record",
  usd: 0.00245,
  display: { unit: "emails", grouped: true, round_up: true },
  display_usd: 0.0245,
  display_unit: "started 10 emails",
};
const diffbotCost = {
  type: "per_result",
  currency: "credit",
  value: 1,
  per: 10000,
  unit: "character",
  usd: 0.00000012,
};
test.each([
  ["hunter.companies.emails", hunterCost, 0.0245, "started 10 emails"],
  ["diffbot.nl-process", diffbotCost, 0.0012, "10,000 characters"],
  ["example.tokens", { ...diffbotCost, usd: 1.23e-8, per: 1, unit: "tokens" }, 0.0123, "1,000,000 tokens"],
] as const)("treg preserves the billing unit for %s across SQLite search and inspection", async (id, cost, priceUsd, unit) => {
  const provider = id.split(".")[0]!;
  const endpoint = { id, provider, cost, kind: "data", method: "GET" };
  const entry = treg(endpoint);
  upsert(db(), [entry]);
  const page = await search(
    db(),
    searchSchema.parse({ query: provider, filters: { gateway: "treg" } }),
    decisions(db()),
  );
  expect(page.results[0]).toMatchObject({
    priceUsd,
    unit,
    availability: "catalog_only",
    supported: false,
    fixed: false,
  });
  reply({ endpoint });
  const inspected = await api("inspect", { routeId: entry.routeId });
  expect(await inspected.json()).toMatchObject({
    entry: { priceUsd, unit, supported: false },
    pricing: cost,
  });
});
test.each([
  { ...routed.cost, display_usd: 0.025, display_unit: "started 10 calls" },
  { ...routed.cost, usd: diffbotCost.usd, per: 10000, unit: "character" },
])("a displayable treg price never authorizes a new pricing rule (%j)", async (cost) => {
  setup("treg");
  const endpoint = { ...routed, cost };
  const listing = treg(endpoint);
  expect(listing.priceUsd).not.toBeNull();
  expect(listing.priceBasis).toBeUndefined();
  expect(listing.supported).toBe(false);
  reply({ endpoint });
  await expect(
    call(db(), { ...args, routeId: listing.routeId, input: { video_id: "123" } }, "agent"),
  ).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(budget(db()).daily.heldUsd).toBe(0);
});
test.each([
  { display_usd: undefined },
  { display_unit: undefined },
  { display_usd: -1 },
  { display_usd: undefined, display_unit: undefined },
  { display_unit: " " },
])("a partial treg display quote cannot fall back to an understated record price (%j)", (changes) => {
  expect(treg({ ...routed, cost: { ...hunterCost, ...changes } }).priceUsd).toBeNull();
});
test("treg conversion survives SQLite catalog search without enabling non-USD execution", async () => {
  const entry = treg({
    id: "justoneapi.douyin-get-video-comment-v1",
    provider: "justoneapi",
    kind: "data",
    method: "GET",
    cost: converted,
  });
  upsert(db(), [entry]);
  const page = await search(
    db(),
    searchSchema.parse({ query: "justoneapi", filters: { gateway: "treg" } }),
    decisions(db()),
  );
  expect(page.results[0]).toMatchObject({
    routeId: entry.routeId,
    priceUsd: 0.01476,
    supported: false,
    fixed: false,
  });
  expect(fetcher).not.toHaveBeenCalled();
  for (const usd of [null, -1, "0.01476", 0.0000001, Infinity])
    expect(treg({ ...routed, cost: { ...converted, usd } }).priceUsd).toBeNull();
});
test("treg converted quotes cannot widen reviewed direct or routed contracts", async () => {
  const live = { ...routed, cost: { ...routed.cost, currency: "CNY", usd: 0.01476 } };
  const direct = {
    provider: "tikhub",
    id: "tikhub.douyin-app-v3-fetch-one-video",
    method: "GET",
    kind: "data",
    path: "/api/v1/douyin/app/v3/fetch_one_video",
    cost: { ...converted, type: "per_call" },
    input: { queryParams: { aweme_id: { type: "string", required: true } } },
  };
  for (const endpoint of [live, direct])
    expect(treg(endpoint)).toMatchObject({ priceUsd: 0.01476, fixed: false, supported: false });
  setup("treg");
  reply({ endpoint: routed });
  const { runId } = await call(
    db(),
    { ...args, routeId: treg(routed).routeId, input: { video_id: "1234" } },
    "agent",
  );
  reply({ endpoint: live });
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test.each([
  "retire",
  "retry",
])("a stuck job can be retired or polled again 24 hours after submission (%s)", async (choice) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.UTC(2026, 11, 21, 12);
  vi.setSystemTime(start);
  setup("fal");
  falInspection();
  falInspection();
  reply({ request_id: "stuck-job" });
  const { runId } = await call(db(), falCall, "agent");
  const submitted = start + 60000;
  vi.setSystemTime(submitted);
  await resolveApproval(db(), runId, true);
  configure({ weeklyUsd: 2, timeZone: "UTC" });
  const cutoff = submitted + 24 * 60 * 60 * 1000;
  vi.setSystemTime(cutoff - 1);
  reply({ status: "NOT_FOUND" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  expect(history(db()).recent[0]).toMatchObject({ status: "pending", canRetire: false, canSettle: false });
  expect((await api("retire", { runId })).status).toBe(409);
  vi.setSystemTime(cutoff);
  expect(history(db()).recent[0]).toMatchObject({
    status: "pending",
    canRetire: true,
    retireReason: "stale",
    canSettle: false,
  });
  expect(budget(db()).weekly).toMatchObject({ heldUsd: 0.003, unconfirmed: 1, remainingUsd: 0 });
  if (choice === "retry") {
    reply({ request_id: "stuck-job", status: "COMPLETED" });
    reply({ images: ["result"] });
    expect(await getRun(db(), runId)).toMatchObject({ status: "ok", data: { images: ["result"] } });
    expect((await api("retire", { runId })).status).toBe(409);
    return;
  }
  const total = { runId, actualUsd: 0.0023 };
  expect((await api("retire", { runId }, "loopback")).status).toBe(403);
  expect((await api("settle", total)).status).toBe(409);
  expect(await (await api("retire", { runId })).json()).toMatchObject({
    status: "unknown",
    remoteId: "stuck-job",
    canSettle: true,
    actualUsd: null,
  });
  expect((await api("retire", { runId })).status).toBe(409);
  expect(budget(db()).weekly).toMatchObject({ heldUsd: 0.003, unconfirmed: 1, remainingUsd: 0 });
  expect((await api("settle", total)).status).toBe(200);
  expect(budget(db()).weekly).toMatchObject({ heldUsd: 0, unconfirmed: 0, remainingUsd: 1.9977 });
  expect(fetcher).toHaveBeenCalledTimes(6);
});

test.each([
  { type: "per_result", unit: "row" },
  { type: "per_call" },
  { unit: "target" },
  { per: 10 },
  { per: undefined },
  { varies: false },
  { value: 0.009 },
  { settle: "usage" },
  { usage: { unit: "usd", path: "usage.cost" } },
  { worst_case: 0.03 },
  { futureRule: "unreviewed" },
])("treg rechecks the approved pricing basis at the same USD rate (%j)", async (change) => {
  setup("treg");
  const endpoint = tregVideoSearch({});
  const route = treg(endpoint);
  upsert(db(), [route]);
  reply({ endpoint });
  const { runId } = await call(
    db(),
    { ...args, routeId: route.routeId, input: { q: "cats", limit: 10 } },
    "agent",
  );
  reply({ endpoint: { ...endpoint, cost: { ...endpoint.cost, ...change } } });
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/executable|quote changed/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).weekly.heldUsd).toBe(0);
});
test.each(["routed", "direct"])("treg %s per-call prices cannot add usage settlement", async (kind) => {
  setup("treg");
  const cost = {
    type: "per_call",
    unit: "call",
    per: 1,
    currency: "USD",
    value: 0.0005,
    usd: 0.0005,
    source: "docs",
    source_url: "https://example.com/prices",
    checked: "2026-12-07",
    confidence: "verified",
    note: "Price per call",
  };
  const endpoint =
    kind === "routed"
      ? { ...routed, cost }
      : {
          provider: "tikhub",
          id: "tikhub.douyin-app-v3-fetch-one-video",
          method: "GET",
          kind: "data",
          path: "/api/v1/douyin/app/v3/fetch_one_video",
          cost,
          input: { queryParams: { aweme_id: { type: "string", required: true } } },
        };
  const route = treg(endpoint);
  expect(route.supported).toBe(true);
  expect(route.priceBasis).toEqual({ type: "per_call", unit: "call", per: 1 });
  upsert(db(), [route]);
  const input = kind === "routed" ? { video_id: "123" } : { aweme_id: "123" };
  const request = { ...args, routeId: route.routeId, input };
  reply({ endpoint });
  const { runId } = await call(db(), request, "agent");
  const metered = {
    ...endpoint,
    cost: { ...cost, settle: "usage", usage: { unit: "usd", path: "usage.cost" }, worst_case: 0.03 },
  };
  reply({ endpoint: metered });
  await expect(resolveApproval(db(), runId, true)).rejects.toThrow(/executable/);
  expect(treg(metered)).toMatchObject({ priceUsd: 0.0005, fixed: false, supported: false });
  reply({ endpoint: metered });
  await expect(call(db(), { ...request, requestId: "new-request" }, "agent")).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(budget(db()).weekly.heldUsd).toBe(0);
});
test("treg routed discovery distinguishes call rates from per-row pricing", () => {
  expect(treg(routed)).toMatchObject({
    unit: "call",
    supported: true,
    priceBasis: { type: "per_success", unit: "call", per: 1 },
  });
  const price = { ...routed.cost, type: "per_result", unit: "row" };
  expect(treg({ ...routed, cost: price })).toMatchObject({ priceUsd: 0.002, unit: "row", supported: false });
});
test("Monid per-result USD rates survive local search without authorizing execution", async () => {
  const listing = {
    ...contract,
    endpoint: "/douyin/comments",
    price: { type: "PER_RESULT", amount: price(0.000556).amount },
  };
  const entry = monid(listing);
  upsert(db(), [entry]);
  const page = await search(
    db(),
    searchSchema.parse({ query: "douyin comments", filters: { gateway: "monid" } }),
    decisions(db()),
  );
  expect(page.results[0]).toMatchObject({
    priceUsd: 0.000556,
    unit: "result",
    fixed: false,
    availability: "catalog_only",
    supported: false,
  });
  expect(monid({ ...listing, price: { ...listing.price, flatFee: price(1).amount } }).priceUsd).toBeNull();
  expect(
    monid({ ...listing, price: { ...listing.price, amount: { value: 1, currency: "EUR" } } }).priceUsd,
  ).toBeNull();
  setup();
  configure();
  reply({ ...contract, price: listing.price });
  await expect(call(db(), args, "agent")).rejects.toThrow(/executable/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
