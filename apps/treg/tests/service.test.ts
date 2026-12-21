import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setCurrentActionContextResolver, type RomeAppApiRequest, type RomeAppContext } from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api/index";
import { createAction } from "../src/actions/call/index";
import { createAction as createSearch } from "../src/actions/search-endpoints/index";
import { testDb } from "./sqlite";

const credential = "synthetic-test-credential";
const remoteId = "call_123";
const id = "treg.douyin.video.detail";
const input = { video_id: "12345678" };
const send = { id, input, dryRun: false, maxCostUsd: 0.01 };
const detail = {
  endpoint: {
    id,
    provider: "treg",
    kind: "routed",
    method: "POST",
    path: "/douyin.video.detail",
    cost: { type: "per_success", usd: 0.002, currency: "USD", varies: true },
    input: {
      bodyType: "json",
      body: { video_id: { type: "string", required: false }, url: { type: "string", required: false } },
    },
  },
};
const network = vi.fn<typeof fetch>();
let database: ReturnType<typeof testDb>;
let ctx: RomeAppContext;

beforeEach(() => {
  database = testDb();
  ctx = { db: database.db } as RomeAppContext;
  vi.stubGlobal("fetch", network);
  network.mockReset().mockRejectedValue(new Error("Unexpected network request"));
});
afterEach(() => {
  setCurrentActionContextResolver(null);
  vi.unstubAllGlobals();
  database.close();
});

function api(path: string, data?: unknown, caller = "guardian") {
  return createApiHandler(ctx).handle({
    path: [path],
    method: data === undefined ? "GET" : "POST",
    query: new URLSearchParams(),
    headers: { "content-type": "application/json" },
    caller: { kind: caller },
    body: data === undefined ? undefined : Buffer.from(JSON.stringify(data)),
  } as RomeAppApiRequest);
}
const configure = () => api("settings", { credential });
const catalog = () => network.mockResolvedValueOnce(Response.json(detail));
const history = async () => (await (await api("calls")).json()).items;

test("settings stay guardian-only, write-only, and removable", async () => {
  expect((await api("settings", { credential }, "visitor")).status).toBe(403);
  expect((await api("settings", {})).status).toBe(400);
  expect(await (await configure()).json()).toEqual({ configured: true });
  expect(await (await api("settings")).json()).toEqual({ configured: true });
  expect(await (await api("settings", { credential: null })).json()).toEqual({ configured: false });
  expect((await api("account", {})).status).toBe(400);
  expect(network).not.toHaveBeenCalled();
});

test("private guardian action and UI share validation and preview by default", async () => {
  await configure();
  const action = createAction({ name: "treg_call" } as never, { appContext: ctx } as never);
  for (const actor of [
    undefined,
    { actorKind: "visitor" },
    { actorKind: "guardian", channelContext: { threadType: "group" } },
    { actorKind: "guardian", channelContext: { threadType: "private", senderBondLevel: "unknown" } },
  ]) {
    setCurrentActionContextResolver(() => actor as never);
    expect((await action.execute(send)).status).toBe("error");
  }
  expect(network).not.toHaveBeenCalled();
  setCurrentActionContextResolver(
    () => ({ actorKind: "guardian", channelContext: { threadType: "private" } }) as never,
  );
  catalog();
  const reply = await action.execute({ id, input });
  expect(reply).toMatchObject({ status: "ok", data: { status: "preview" } });
  expect(JSON.stringify(reply)).not.toContain(credential);
  expect(network).toHaveBeenCalledTimes(1);
  expect(await history()).toEqual([]);
});

test("rejects oversized, malformed, private and unbudgeted requests before dispatch", async () => {
  await configure();
  expect((await api("call", { ...send, input: { value: "x".repeat(70000) } })).status).toBe(413);
  expect((await api("call", { ...send, dryRun: "false" })).status).toBe(400);
  expect((await api("call", { ...send, actorKind: "guardian" })).status).toBe(400);
  expect((await api("result", { remoteId: "not-local" })).status).toBe(404);
  expect(network).not.toHaveBeenCalled();
  for (const args of [
    { ...send, input: {} },
    { ...send, input: { ...input, cookie: "private" } },
    { ...send, input: { video_id: "Bearer private" } },
    { ...send, maxCostUsd: undefined },
    { ...send, input: { url: "https://douyin.com@evil.test/video" } },
    { ...send, maxCostUsd: 0 },
  ]) {
    catalog();
    expect((await api("call", args)).status).toBe(400);
  }
  expect(network).toHaveBeenCalledTimes(6);
  expect(await history()).toEqual([]);
});

test("never replays a lost response, never logs raw data", async () => {
  await configure();
  catalog().mockRejectedValueOnce(new Error(credential));
  const res = await api("call", send);
  expect(res.status).toBe(502);
  expect(await res.text()).not.toContain(credential);
  expect(network).toHaveBeenCalledTimes(2);
  expect(network.mock.calls[1][1]).toMatchObject({ redirect: "error" });
  const log = await history();
  expect(log).toMatchObject([{ status: "unknown", costUsd: null }]);
  expect(JSON.stringify(log)).not.toContain(Object.values(input)[0]);
});

test("failed and oversized replies keep costs unknown without leaking credentials or replaying", async () => {
  await configure();
  for (const payload of [{ field: credential }, { result: "a".repeat(4 * 1024 * 1024) }]) {
    catalog().mockResolvedValueOnce(Response.json(payload));
    const response = await (await api("call", send)).json();
    expect(response).toMatchObject({ status: "unknown", costUsd: null });
    expect(JSON.stringify(response)).not.toContain(credential);
  }
  expect(await (await api("stats")).json()).toEqual({ count: 2, succeeded: 0, unknownCosts: 2, costUsd: null });
  expect(network).toHaveBeenCalledTimes(4);
});

test("weekly totals separate known charges from missing ones and exclude old records", async () => {
  const stmt = database.sqlite.prepare(
    "insert into treg__calls (id,created_at,source,endpoint,status,max_cost_usd,cost_usd) values (?,?,'ui',?,'ok',1,?)",
  );
  stmt.run("old", Date.now() - 8 * 86400000, id, 0.5);
  stmt.run("settled", Date.now(), id, 0.004);
  stmt.run("unsettled", Date.now(), id, null);
  expect(await (await api("stats")).json()).toEqual({ count: 2, succeeded: 2, unknownCosts: 1, costUsd: 0.004 });
});

test("catalog changes do not enable unreviewed operations", async () => {
  await configure();
  network.mockResolvedValueOnce(
    Response.json({ endpoint: { ...detail.endpoint, id: "treg.account.send", path: "/account.send" } }),
  );
  expect((await api("call", { ...send, id: "treg.account.send" })).status).toBe(400);
  network.mockResolvedValueOnce(Response.json({ endpoint: { ...detail.endpoint, path: "/other" } }));
  expect((await api("call", send)).status).toBe(400);
  expect(network).toHaveBeenCalledTimes(2);
});

test("never sends a token to the catalog and previews without credentials", async () => {
  catalog();
  expect(await (await api("call", { id, input })).json()).toMatchObject({ status: "preview" });
  await configure();
  network.mockResolvedValueOnce(Response.json({ results: [detail.endpoint] }));
  expect(await (await api("search", { query: "video detail" })).json()).toMatchObject([{ id, supported: true }]);
  for (const [, opts] of network.mock.calls) expect(opts?.headers).not.toHaveProperty("X-Treg-Token");
});

test("caps routed calls, reports fallback and misses, trusts only the gateway charge", async () => {
  await configure();
  catalog().mockResolvedValueOnce(
    Response.json(
      { _treg: { incomplete: true, charged_micro: 1000000 } },
      {
        headers: { "X-Treg-Call-Id": remoteId, "X-Treg-Cost-Micro": "1200", "X-Treg-Served-Via": "own-key-fallback" },
      },
    ),
  );
  const res = await api("call", send);
  expect(await res.json()).toMatchObject({ status: "empty", remoteId, servedVia: "own-key-fallback", costUsd: 0.0012 });
  const [url, init] = network.mock.calls[1];
  expect(url).toBe("https://treg.to/call/" + id);
  expect(init?.headers).toMatchObject({
    "X-Treg-Token": credential,
    "X-Treg-Route-Max-Cost": "0.01",
    "Idempotency-Key": (await history())[0].id,
  });
  expect(JSON.parse(String(init?.body))).toEqual(input);
});

test("direct GET requests encode values and recover retained results without another call", async () => {
  await configure();
  const tool = "tikhub.twitter-web-fetch-search-timeline";
  network
    .mockResolvedValueOnce(
      Response.json({
        endpoint: {
          id: tool,
          provider: "tikhub",
          path: "/api/v1/twitter/web/fetch_search_timeline",
          method: "GET",
          kind: "data",
          input: { queryParams: { keyword: { type: "string", required: true } } },
          cost: { type: "per_call", usd: 0.003, currency: "USD" },
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ token: "hidden", message: "hello" }, { headers: { "X-Treg-Call-Id": remoteId } }),
    );
  const res = await api("call", { ...send, id: tool, input: { keyword: "a&b" } });
  expect(await res.json()).toMatchObject({
    status: "ok",
    data: { token: "[redacted]", message: "hello" },
    costUsd: null,
  });
  expect(network.mock.calls[1][0]).toBe("https://treg.to/call/" + tool + "?keyword=a%26b");
  expect(network.mock.calls[1][1]?.method).toBe("GET");
  network.mockResolvedValueOnce(Response.json({ answer: true }));
  expect(await (await api("result", { remoteId })).json()).toMatchObject({ data: { answer: true } });
  expect(network.mock.calls[2][0]).toBe("https://treg.to/calls/" + remoteId + "/result");
});

test("a flagged upstream failure in a 200 reply keeps billing metadata without counting a success", async () => {
  await configure();
  catalog().mockResolvedValueOnce(
    Response.json(
      { error: "private" },
      {
        headers: { "X-Treg-Upstream-Failed": "1", "X-Treg-Call-Id": remoteId, "X-Treg-Cost-Micro": "200" },
      },
    ),
  );
  const value = await (await api("call", send)).json();
  expect(value).toMatchObject({ status: "failed", httpStatus: 200, remoteId, costUsd: 0.0002 });
  expect(value).not.toHaveProperty("data");
  expect(await (await api("stats")).json()).toEqual({ count: 1, succeeded: 0, unknownCosts: 0, costUsd: 0.0002 });
});

test("a provider cannot convert a failed call into a successful result or forge the billed amount", async () => {
  await configure();
  catalog().mockResolvedValueOnce(
    Response.json({ _treg: { charged_micro: 0, incomplete: true }, error: "private" }, { status: 500 }),
  );
  const response = await (await api("call", send)).json();
  expect(response).toMatchObject({ status: "failed", costUsd: null, httpStatus: 500 });
  expect(JSON.stringify(response)).not.toContain("private");
  expect(network).toHaveBeenCalledTimes(2);
});

test("projects only the active team balance", async () => {
  await configure();
  network
    .mockResolvedValueOnce(Response.json({ org_id: 42, email: "secret" }))
    .mockResolvedValueOnce(Response.json({ org_id: 42, balance_micro: 300000, entries: ["private"] }));
  expect(await (await api("account", {})).json()).toEqual({ balanceUsd: 0.3 });
});

test("an agent can use search identity alternatives without an inspect action", async () => {
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  const tiktok = { ...detail.endpoint, id: "treg.tiktok.video.detail", path: "/tiktok.video.detail" };
  network
    .mockResolvedValueOnce(Response.json({ results: [detail.endpoint] }))
    .mockResolvedValueOnce(Response.json({ results: [tiktok] }));
  const search = createSearch({ name: "treg_search_endpoints" } as never, { appContext: ctx } as never);
  const result = await search.execute({ query: "抖音视频详情", limit: 2 });
  expect(result).toMatchObject({
    status: "ok",
    data: [
      {
        id,
        priceUsd: 0.002,
        pricing: "routed",
        supported: true,
        identity: ["video_id", "url"],
        fields: [
          { name: "video_id", type: "string", required: false },
          { name: "url", type: "string", required: false },
        ],
      },
      { id: tiktok.id, relatedPlatform: "tiktok" },
    ],
  });
  expect(network.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("q"))).toEqual([
    "douyin video detail",
    "tiktok video detail",
  ]);
  const [match] = result.data as { id: string; identity: string[] }[];
  catalog();
  const call = createAction({ name: "treg_call" } as never, { appContext: ctx } as never);
  const reply = await call.execute({ id: match.id, input: { [match.identity[0]]: "12345678" } });
  expect(reply).toMatchObject({ status: "ok", data: { status: "preview" } });
  expect(network).toHaveBeenCalledTimes(3);
  expect(network.mock.calls[2][0]).toBe("https://treg.to/catalog/endpoints/" + id);
});

test("search keeps missing and incompatible schemas out of executable matches", async () => {
  expect((await api("search", { query: "XHS token=secret" })).status).toBe(400);
  expect(network).not.toHaveBeenCalled();
  const extra = { ...detail.endpoint.input.body, private_value: { type: "string", required: true } };
  const results = [
    { ...detail.endpoint, input: undefined },
    {
      ...detail.endpoint,
      id: "treg.tiktok.video.detail",
      path: "/tiktok.video.detail",
      input: { body: extra, bodyType: "json" },
    },
    {
      ...detail.endpoint,
      id: "treg.google.serp.organic",
      path: "/google.serp.organic",
      input: {
        bodyType: "json",
        body: { q: { type: "string", required: false }, limit: { type: "integer", required: false } },
      },
    },
  ];
  network.mockResolvedValueOnce(Response.json({ results }));
  const matches = await (await api("search", { query: "谷歌" })).json();
  expect(matches).toMatchObject([
    {
      supported: true,
      identity: ["q"],
      fields: [
        { name: "q", required: true },
        { name: "limit", type: "integer", minimum: 1, maximum: 100 },
      ],
    },
    { supported: false },
    { supported: false },
  ]);
  expect(JSON.stringify(matches)).not.toContain("private_value");
  expect(new URL(String(network.mock.calls[0][0])).searchParams.get("q")).toBe("google");
});

test.each(["video_id", "url"])("the sole available identity %s is required from discovery to preview", async (name) => {
  const endpoint = {
    ...detail.endpoint,
    input: { bodyType: "json", body: { [name]: { type: "string", required: false } } },
  };
  const expected = { supported: true, identity: [name], fields: [{ name, required: true }] };
  network.mockResolvedValueOnce(Response.json({ results: [endpoint] }));
  expect(await (await api("search", { query: "video detail" })).json()).toMatchObject([expected]);
  network.mockImplementation(async () => Response.json({ endpoint }));
  expect(await (await api("inspect", { id })).json()).toMatchObject(expected);
  expect((await api("call", { id, input: {} })).status).toBe(400);
  const value = name === "video_id" ? "12345678" : "https://www.douyin.com/video/12345678";
  expect(await (await api("call", { id, input: { [name]: value } })).json()).toMatchObject({ status: "preview" });
});
