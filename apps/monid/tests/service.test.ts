import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getCurrentAppPath, navigateToApp, subscribeToAppPath } from "@rome-os/app-web-sdk";
import { setCurrentActionContextResolver, type RomeAppApiRequest, type RomeAppContext } from "@rome-os/app-runtime";
import { createApiHandler } from "../src/api/index";
import { createAction } from "../src/actions/call/index";
import { createAction as createSearch } from "../src/actions/search-endpoints/index";
import { testDb } from "./sqlite";

const credential = "synthetic-test-credential";
const remoteId = "call_123";
const id = "sft:/free/reddit/search";
const input = { query: "typescript", limit: 2 };
const send = { id, input, dryRun: false, maxCostUsd: 0.01 };
const detail = {
  provider: "sft",
  endpoint: "/free/reddit/search",
  method: "POST",
  input: {
    bodyType: "json",
    body: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
    },
  },
  price: { type: "PER_CALL", amount: { currency: "USD", value: 0.001 } },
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
  const action = createAction({ name: "monid_call" } as never, { appContext: ctx } as never);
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
    { ...send, input: { query: "Bearer private" } },
    { ...send, maxCostUsd: undefined },
    { ...send, input: { ...input, limit: 50 } },
    { ...send, maxCostUsd: 0.0001 },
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
    "insert into monid__calls (id,created_at,source,endpoint,status,max_cost_usd,cost_usd) values (?,?,'ui',?,'ok',1,?)",
  );
  stmt.run("old", Date.now() - 8 * 86400000, id, 0.5);
  stmt.run("settled", Date.now(), id, 0.004);
  stmt.run("unsettled", Date.now(), id, null);
  expect(await (await api("stats")).json()).toEqual({ count: 2, succeeded: 2, unknownCosts: 1, costUsd: 0.004 });
});

test("catalog changes do not enable unreviewed operations", async () => {
  await configure();
  network.mockResolvedValueOnce(Response.json({ ...detail, endpoint: "/send" }));
  expect((await api("call", { ...send, id: "sft:/send" })).status).toBe(400);
  network.mockResolvedValueOnce(Response.json({ ...detail, price: { ...detail.price, type: "PER_RESULT" } }));
  expect((await api("call", send)).status).toBe(400);
  expect(network).toHaveBeenCalledTimes(2);
});

test("submits once, checks async completion, reconciles actual micro-dollars and masks secrets", async () => {
  await configure();
  catalog().mockResolvedValueOnce(Response.json({ runId: remoteId, status: "RUNNING" }, { status: 202 }));
  const res = await api("call", send);
  expect(await res.json()).toMatchObject({ status: "pending", remoteId, costUsd: null });
  const [url, init] = network.mock.calls[1];
  expect(url).toBe("https://api.monid.ai/v1/run");
  expect(init?.headers).toMatchObject({ Authorization: "Bearer " + credential });
  expect(JSON.parse(String(init?.body))).toEqual({
    provider: "sft",
    endpoint: detail.endpoint,
    input: { body: input },
  });
  network.mockResolvedValueOnce(
    Response.json({
      runId: remoteId,
      status: "COMPLETED",
      providerResponse: { httpStatus: 200 },
      billing: { actualCost: { value: 900, currency: "USD", unit: "MICRO_DOLLAR" } },
      output: { token: "hidden", title: "found" },
    }),
  );
  const check = await api("result", { remoteId });
  expect(await check.json()).toMatchObject({
    status: "ok",
    data: { title: "found", token: "[redacted]" },
    costUsd: 0.0009,
  });
  expect(network.mock.calls[2][0]).toBe("https://api.monid.ai/v1/runs/" + remoteId);
  expect(await history()).toMatchObject([{ status: "ok", remoteId, costUsd: 0.0009 }]);
});

test("the SDK decodes the provider separator once on navigation and reload", () => {
  const location = { pathname: "/apps/monid" };
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      __ROME_APP_BOOTSTRAP__: { routeBase: location.pathname },
      location,
      history: {
        pushState: (_: unknown, _title: string, path: string) => {
          location.pathname = path;
        },
      },
    }),
  );
  const listener = vi.fn();
  const unsubscribe = subscribeToAppPath(listener);
  navigateToApp("endpoint/" + id.split("/").map(encodeURIComponent).join("/"));
  expect(location.pathname).toBe("/apps/monid/endpoint/sft%3A/free/reddit/search");
  expect(listener).toHaveBeenCalledWith("endpoint/" + id);
  expect(getCurrentAppPath().slice(9)).toBe(id);
  unsubscribe();
});

test("READY stays pending until completion and stale checks cannot undo a settlement", async () => {
  await configure();
  catalog().mockResolvedValueOnce(Response.json({ runId: remoteId, status: "READY" }, { status: 202 }));
  await api("call", send);
  network.mockResolvedValueOnce(Response.json({ runId: remoteId, status: "READY" }));
  expect(await (await api("result", { remoteId })).json()).toMatchObject({ status: "pending" });

  const delayed = Promise.withResolvers<Response>();
  const completed = { runId: remoteId, status: "COMPLETED", providerResponse: { httpStatus: 200 } };
  network
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(Response.json({ ...completed, cost: { value: 0.001, currency: "USD" } }));
  const first = api("result", { remoteId });
  const settled = { status: "ok", providerStatus: 200, costUsd: 0.001 };
  expect(await (await api("result", { remoteId })).json()).toMatchObject(settled);
  delayed.resolve(Response.json({ runId: remoteId, status: "RUNNING" }));
  expect(await (await first).json()).toMatchObject(settled);
  network.mockResolvedValueOnce(Response.json(completed));
  expect(await (await api("result", { remoteId })).json()).toMatchObject(settled);
  expect(await history()).toMatchObject([settled]);
  expect(await (await api("stats")).json()).toEqual({ count: 1, succeeded: 1, unknownCosts: 0, costUsd: 0.001 });
});

test("maps GET inputs and keeps provider errors distinct from completion", async () => {
  await configure();
  network
    .mockResolvedValueOnce(
      Response.json({
        ...detail,
        method: "GET",
        provider: "scrapecreators",
        endpoint: "/reddit/search",
        input: { queryParams: detail.input.body },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        runId: remoteId,
        status: "COMPLETED",
        providerResponse: { httpStatus: 404, error: "private" },
        cost: { value: 0, currency: "USD" },
      }),
    );
  const res = await api("call", { ...send, input: { query: "test" }, id: "scrapecreators:/reddit/search" });
  expect(JSON.parse(String(network.mock.calls[1][1]?.body)).input).toEqual({ queryParams: { query: "test" } });
  expect(await res.json()).toMatchObject({ status: "failed", providerStatus: 404, costUsd: 0 });
});

test("discovery and inspection accept live nested USD prices and recheck quotes before sending", async () => {
  await configure();
  network.mockResolvedValueOnce(Response.json({ results: [detail] }));
  expect(await (await api("search", { query: "reddit" })).json()).toMatchObject([
    { id, priceUsd: 0.001, supported: true },
  ]);
  catalog();
  expect(await (await api("call", { id, input })).json()).toMatchObject({ status: "preview" });
  network.mockResolvedValueOnce(
    Response.json({ ...detail, price: { type: "PER_CALL", amount: { value: 0.5, currency: "USD" } } }),
  );
  expect((await api("call", send)).status).toBe(400);
  expect(await history()).toEqual([]);
  expect(network).toHaveBeenCalledTimes(3);
});

test("projects the wallet without payment links", async () => {
  await configure();
  network.mockResolvedValueOnce(
    Response.json({ balance: { value: 12, currency: "USD" }, held: { value: 0, currency: "USD" }, topup: "secret" }),
  );
  expect(await (await api("account", {})).json()).toEqual({ balanceUsd: 12, heldUsd: 0 });
});

test("an agent can search a summary-only catalog and call without an inspect action", async () => {
  await configure();
  setCurrentActionContextResolver(() => ({ actorKind: "guardian" }) as never);
  const { provider, endpoint, price } = detail;
  network.mockResolvedValueOnce(
    Response.json({
      results: [
        { provider, endpoint: "/unreviewed", price },
        { provider, endpoint, price },
      ],
    }),
  );
  const search = createSearch({ name: "monid_search_endpoints" } as never, { appContext: ctx } as never);
  const result = await search.execute({ query: "Reddit 搜索" });
  expect(result).toMatchObject({
    status: "ok",
    data: [
      {
        id,
        priceUsd: 0.001,
        supported: true,
        fields: [
          { name: "query", type: "string", required: true },
          { name: "limit", type: "integer", required: false, maximum: 25 },
          { name: "sort", enum: expect.arrayContaining(["new"]) },
          { name: "postedWithin", required: false },
        ],
      },
      { supported: false, fields: [] },
    ],
  });
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body)).query).toBe("Reddit search");
  const [match] = result.data as { id: string; fields: { name: string }[] }[];
  catalog();
  const call = createAction({ name: "monid_call" } as never, { appContext: ctx } as never);
  const reply = await call.execute({ id: match.id, input: { [match.fields[0].name]: "typescript" } });
  expect(reply).toMatchObject({ status: "ok", data: { status: "preview" } });
  expect(network.mock.calls[1][0]).toBe("https://api.monid.ai/v1/inspect");
  expect(network).toHaveBeenCalledTimes(2);
});

test("aliases reach discovery, private queries do not, and free quotes stay zero", async () => {
  await configure();
  expect((await api("search", { query: "XHS token=secret" })).status).toBe(400);
  expect(network).not.toHaveBeenCalled();
  network.mockResolvedValueOnce(
    Response.json({
      results: [
        {
          provider: "everyinfra",
          endpoint: "/xiaohongshu/note",
          price: { type: "PER_CALL", currency: "USD", amount: 0 },
        },
      ],
    }),
  );
  expect(await (await api("search", { query: "RedBook 笔记" })).json()).toMatchObject([
    { priceUsd: 0, fields: [{ name: "url", required: true, type: "string" }] },
  ]);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body)).query).toBe("xiaohongshu note");
});
