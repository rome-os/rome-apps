import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  setCurrentActionContextResolver,
  type RomeAppContext,
  type RomeAppApiRequest,
} from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api";
import { createAction } from "../src/actions/call";
import { createHook } from "../src/hooks/app-started";
import { testDb } from "./sqlite";
import { monid } from "../src/lib/monid";
import { treg } from "../src/lib/treg";
import { fal } from "../src/lib/fal";
import { setAccount } from "../src/lib/accounts";
import { upsert, search, searchSchema, connections, synchronize } from "../src/lib/catalog";
import { budget, periods, policy, decisions } from "../src/lib/budget";
import { call, resolveApproval, getRun, history } from "../src/lib/runs";
import { accounts, settings, runs } from "../src/db/schema";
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
const contract = {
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
const item = monid(contract);
const input = { url: "https://www.douyin.com/video/7448118827402972455" };
const args = { routeId: item.routeId, requestId: "test-1", input, dryRun: false };
const done = {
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
  cost: { currency: "USD", usd: 0.002, varies: true },
  input: {
    bodyType: "json",
    body: { video_id: { type: "string", required: false }, url: { type: "string", required: false } },
  },
};
const model = {
  endpoint_id: "fal-ai/flux/schnell",
  metadata: { display_name: "FLUX.1 Schnell", category: "text-to-image", status: "active" },
  openapi: {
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
    path: [path],
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    query: new URLSearchParams(),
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
  expect(fetcher.mock.calls.filter(([u]) => u.endsWith("/run"))).toHaveLength(1);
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
  setup();
  configure();
  reply(contract);
  await call(db(), args, "ui");
  db()
    .update(runs)
    .set({ status: "submitting", submitted: Date.now() - 3 * 60000 })
    .run();
  expect(await call(db(), args, "agent")).toMatchObject({ status: "unknown" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(budget(db()).daily.heldUsd).toBe(0.004);
});
