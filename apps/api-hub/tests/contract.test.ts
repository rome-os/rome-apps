import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyMigration, journal, testDb } from "./sqlite";
import { quotesBulk } from "../src/lib/common";
import { setAccount } from "../src/lib/accounts";
import { budget, check, decisions } from "../src/lib/budget";
import { inspect, rank, search, searchSchema, upsert, type Candidate } from "../src/lib/catalog";
import { distinct, objectFields, readField, split, validate } from "../src/lib/contract";
import { balanceView, readBalance } from "../src/lib/balance";
import { fal, falBalance, inspectFal } from "../src/lib/fal";
import { inspectMonid, monid, monidBalance } from "../src/lib/monid";
import { readResources } from "../src/lib/resources";
import { purchaseTotal, extraCharges } from "../src/lib/types";
import { call, getRun, history, quoteOf, resolveApproval } from "../src/lib/runs";
import { inspectTreg, treg } from "../src/lib/treg";
import type { Endpoint, Input } from "../src/lib/types";
import { endpoints, sync } from "../src/db/schema";
import { keepInput, parseInput } from "../src/web/result";
import { fits } from "../src/web/submit";
import { price as approvalPrice } from "../src/lib/approval-text";

// Monid's resource list is read beside an inspection and tested on its own.
const owned = vi.hoisted(() => ({
  list: new Map() as Map<string, unknown> | undefined,
  open: true,
  about: "",
}));
vi.mock("../src/lib/resources", async (orig) => ({
  ...(await orig<typeof import("../src/lib/resources")>()),
  monidResources: async () => owned.list,
  publicCard: async () => ({ open: owned.open, about: owned.about }),
}));
vi.mock("../src/lib/secrets", async (orig) => ({
  ...(await orig<typeof import("../src/lib/secrets")>()),
  masterKey: () => Buffer.alloc(32, 1),
}));
let sqlite: ReturnType<typeof testDb>;
const db = () => sqlite.db.connection;
const fetcher = vi.fn();
const reply = (value: unknown, init?: ResponseInit) =>
  fetcher.mockImplementationOnce(async () => Response.json(value, init));
beforeEach(() => {
  sqlite = testDb();
  vi.stubGlobal("fetch", fetcher);
  fetcher.mockReset().mockRejectedValue(new Error("Unexpected request"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});
const sent = () => {
  const [url, init] = fetcher.mock.calls.at(-1)!;
  return {
    url: new URL(url),
    method: init.method,
    body: init.body && JSON.parse(init.body),
    headers: init.headers,
  };
};
// Run an endpoint nobody has configured, with the contract served twice: for the request and its approval.
async function run(entry: Endpoint, contract: () => void, input: Input, answer: () => void) {
  setAccount(db(), entry.gateway, "mock-provider-test-only", true);
  upsert(db(), [entry]);
  contract();
  const pending = await call(db(), { routeId: entry.routeId, input, requestId: "r1", dryRun: false }, "ui");
  expect(pending.status).toBe("approval");
  contract();
  answer();
  return resolveApproval(db(), pending.runId, true);
}

const agentTool = {
  id: "acme.agents.update",
  provider: "acme",
  kind: "action",
  method: "PATCH",
  path: "/v1/agents/{id}",
  cost: {},
  input: {
    pathParams: { id: { type: "string", required: true } },
    queryParams: { notify: { type: "boolean", required: false } },
    bodyType: "json",
    body: {
      id: { type: "integer", required: false, min: 1, max: 9 },
      tags: { type: "array", required: true, items: { type: "string" }, example: ["a"] },
      "voice-id": { type: "string", required: false },
    },
  },
};

test("an unknown treg tool sends each input to its published slot", async () => {
  const entry = treg(agentTool);
  expect(entry).toMatchObject({ supported: true, effect: "write", priceUsd: null });
  expect(entry.fields.map((f) => [f.name, f.in, f.type])).toEqual([
    ["id", "path", "string"],
    ["notify", "query", "boolean"],
    ["body.id", "body", "integer"],
    ["tags", "body", "json"],
    ["voice-id", "body", "string"],
  ]);
  const result = await run(
    entry,
    () => reply({ endpoint: agentTool }),
    { id: "a/1", notify: false, "body.id": 3, tags: ["x", { y: 1 }] },
    () => reply({ done: true }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "0" } }),
  );
  expect(result).toMatchObject({ status: "ok", estimateUsd: null });
  const { url, method, body, headers } = sent();
  expect(method).toBe("PATCH");
  expect(url.pathname).toBe("/call/acme.agents.update");
  expect(Object.fromEntries(url.searchParams)).toEqual({ id: "a/1", notify: "false" });
  expect(body).toEqual({ id: 3, tags: ["x", { y: 1 }] });
  expect(headers).not.toHaveProperty("X-Treg-Route-Max-Cost");
});

test("treg tasks are followed until the platform reports their end", async () => {
  const video = {
    ...agentTool,
    id: "acme.video",
    kind: "data",
    method: "POST",
    async: { poll: {} },
    input: { bodyType: "json", body: { prompt: { type: "string", required: true } } },
  };
  const { runId, ...started } = await run(
    treg(video),
    () => reply({ endpoint: video }),
    { prompt: "boat" },
    () => reply({ id: "x" }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}" } }),
  );
  expect(started.status).toBe("pending");
  const due = () => sqlite.sqlite.exec("update api_hub__runs set poll_until=0");
  due();
  reply({ call_id: "c1", state: "pending" });
  expect((await getRun(db(), runId)).status).toBe("pending");
  expect(sent().url.pathname).toBe("/tasks/c1");
  due();
  reply({ call_id: "other", state: "succeeded" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  due();
  reply({ call_id: "c1", state: "error", error: { retryable: true } });
  expect((await getRun(db(), runId)).status).toBe("pending");
  due();
  reply({ call_id: "c1", state: "succeeded", result: ["https://cdn.example/v.mp4"], fetch: null });
  expect(await getRun(db(), runId)).toMatchObject({
    status: "ok",
    data: { result: ["https://cdn.example/v.mp4"] },
  });
});

test("an unknown fal model is submitted from its OpenAPI contract", async () => {
  const id = "acme/painter/v2/edit";
  const model = {
    endpoint_id: id,
    metadata: { display_name: "Painter", category: "image-to-image", status: "active" },
    openapi: {
      paths: {
        "/real/painter/v2/edit": {
          post: {
            requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/In" } } } },
          },
        },
      },
      components: {
        schemas: {
          Size: { type: "object", properties: { width: { type: "integer" } } },
          In: {
            type: "object",
            required: ["prompt"],
            properties: {
              prompt: { type: "string" },
              seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
              image_size: {
                anyOf: [{ $ref: "#/components/schemas/Size" }, { type: "string", enum: ["square"] }],
              },
            },
          },
        },
      },
    },
  };
  const result = await run(
    fal(model),
    () => {
      reply({ models: [model] });
      reply({ prices: [{ endpoint_id: id, unit_price: 0.04, unit: "images", currency: "USD" }] });
    },
    { prompt: "boat", seed: 7, image_size: { width: 64 } },
    () => reply({ request_id: "job" }),
  );
  expect(result).toMatchObject({ status: "pending", estimateUsd: 0.04 });
  expect(sent().url.href).toBe("https://queue.fal.run/real/painter/v2/edit");
  // A catalog refresh must not lose the path of a running job.
  upsert(db(), [fal(model)]);
  expect(sent().body).toEqual({ prompt: "boat", seed: 7, image_size: { width: 64 } });
  reply({ request_id: "job", status: "COMPLETED" });
  reply({ images: [] });
  expect((await getRun(db(), result.runId)).status).toBe("ok");
  expect(sent().url.pathname).toBe("/real/painter/requests/job");
});

const metered = {
  provider: "acme",
  endpoint: "/users/{id}/posts",
  description: "Posts",
  method: "POST",
  tags: [],
  categories: [],
  price: { type: "PER_UNIT", amount: { value: 0.002, currency: "USD" }, per: 10, unit: "result" },
  input: {
    pathParams: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    body: {
      type: "object",
      $defs: { Order: { type: "string", enum: ["new", "top"] } },
      properties: {
        order: { $ref: "#/$defs/Order" },
        limit: { type: ["integer", "null"], exclusiveMinimum: 0 },
      },
    },
  },
};
test("an unknown metered Monid endpoint settles without pausing other spending", async () => {
  const entry = monid(metered, true);
  expect(entry).toMatchObject({ supported: true, effect: "unknown", priceUsd: 0.002, unit: "10 results" });
  expect(entry.fields).toMatchObject([
    { name: "id", in: "path", required: true },
    { name: "order", enum: ["new", "top"], required: false },
    { name: "limit", type: "integer", minimum: 1 },
  ]);
  const result = await run(
    entry,
    () => reply(metered),
    { id: "u1", limit: 50 },
    () =>
      reply({
        provider: "acme",
        endpoint: metered.endpoint,
        runId: "m1",
        status: "COMPLETED",
        cost: { value: 0.01, currency: "USD" },
        output: [],
      }),
  );
  expect(sent().body).toMatchObject({ input: { pathParams: { id: "u1" }, body: { limit: 50 } } });
  expect(sent().body).not.toHaveProperty("maxCost");
  expect(result).toMatchObject({ status: "ok", actualUsd: 0.01 });
  expect(budget(db()).policy.paused).toBe(false);
});

test("only calls declared as reads can skip approval", () => {
  const quote = {
    ...metered,
    price: { type: "PER_CALL", amount: { value: 0.001, currency: "USD" } },
  };
  setAccount(db(), "monid", "mock-provider-test-only", true);
  sqlite.sqlite.exec(
    `insert into api_hub__settings(id,policy) values(1,'${JSON.stringify({ ...budget(db()).policy, allowReads: true, autoBelowUsd: 1 })}')`,
  );
  const hint = (method: string) => decisions(db())(monid({ ...quote, method }, true)).decisionHint;
  expect(["GET", "POST", "DELETE"].map(hint)).toEqual(["auto", "approval", "approval"]);
  const effect = (kind: string, method: string, id = "acme.agents.detail") =>
    treg({ ...agentTool, id, kind, method, input: { ...agentTool.input, queryParams: {} } }).effect;
  // An input that notifies someone is not part of a read.
  expect(treg({ ...agentTool, kind: "data", method: "POST" }).effect).toBe("unknown");
  expect(effect("data", "POST")).toBe("read");
  expect(effect("data", "POST", "acme.deny-rules.create")).toBe("unknown");
  expect(effect("data", "POST", "acme.posts.created_at")).toBe("read");
  expect(effect("action", "GET")).toBe("write");
  expect(effect("utility", "POST")).toBe("unknown");
  expect(effect("data", "DELETE")).toBe("write");
});

test("endpoints that cannot run say why", () => {
  expect(treg({ ...agentTool, status: "retired" })).toMatchObject({
    supported: false,
    unsupportedReason: "retired",
  });
  expect(treg({ ...agentTool, input: { ...agentTool.input, bodyType: "multipart" } }).unsupportedReason).toBe(
    "files",
  );
  expect(treg({ ...agentTool, platform_eligible: false }).supported).toBe(true);
  expect(treg({ ...agentTool, input: null }).unsupportedReason).toBe("inputs");
  expect(monid({ ...metered, input: { body: { type: "array" } } }, true).unsupportedReason).toBe("inputs");
  expect(monid({ ...metered, input: {} }, true)).toMatchObject({ supported: true, fields: [] });
});

test("schemas are read without trusting them", () => {
  expect(objectFields({ properties: { a: {} }, required: ["b"] }, "body")).toBeNull();
  expect(readField("a", { $ref: "https://evil.example/schema" }, "body", false).type).toBe("json");
  const loop = { $ref: "#/x", x: { $ref: "#/x" } };
  expect(readField("a", loop, "body", false, loop).type).toBe("json");
  const fields = [readField("url", { type: "string" }, "body", true), readField("extra", {}, "body", false)];
  const check = (input: Input) => () => validate(fields, undefined, input);
  expect(check({ url: "https://example.com/a" })).not.toThrow();
  for (const input of [
    {},
    { url: "" },
    { url: 1 },
    { url: "https://user:pass@example.com" },
    { url: "https://example.com/?token=abc" },
    { url: "x", extra: { nested: ["api_key=abcdef0123456789"] } },
    { url: "x", other: 1 },
  ] as Input[])
    expect(check(input)).toThrow();
});

test("search lists live inputs without nested shapes and skips them on request", async () => {
  setAccount(db(), "monid", "mock-provider-test-only", true);
  upsert(db(), [monid(metered)]);
  const find = (details: boolean) =>
    search(
      db(),
      searchSchema.parse({ query: "acme users", details, filters: { gateway: "monid" } }),
      decisions(db()),
    );
  expect((await find(false)).results[0]).toMatchObject({ detailed: false, availability: "callable" });
  expect(fetcher).not.toHaveBeenCalled();
  reply({ ...metered, input: { body: { type: "object", properties: { filter: { type: "object" } } } } });
  const [result] = (await find(true)).results;
  expect(result).toMatchObject({ detailed: true, fields: [{ name: "filter", type: "json" }] });
  expect(result!.fields[0]).not.toHaveProperty("schema");
});

test("upgrading makes cached listings available and schedules a full refresh", () => {
  upsert(db(), [
    { ...fal({ endpoint_id: "acme/one" }), supported: false },
    {
      ...fal({ endpoint_id: "acme/two" }),
      supported: false,
      limitations: ["Listing unavailable at last check."],
    },
  ]);
  db().insert(sync).values({ gateway: "fal", updated: 1, checkpoint: 1, cursor: "x" }).run();
  applyMigration(sqlite.sqlite, "0012_generic_contracts");
  const rows = db().select().from(endpoints).all();
  expect(rows.map((r) => r.entry.supported)).toEqual([true, false]);
  expect(db().select().from(sync).get()).toMatchObject({ updated: null, checkpoint: null, cursor: null });
});

test("a treg tool that publishes one schema for its body stays usable", async () => {
  const tool = (body: unknown) =>
    treg({ ...agentTool, id: "acme.lists", method: "POST", input: { bodyType: "json", body } });
  const named = tool({
    type: "object",
    required: true,
    properties: { keyword: { type: "string", required: true }, count: { type: "integer" } },
  });
  expect(named.fields.map((f) => [f.name, f.type, f.required])).toEqual([
    ["keyword", "string", true],
    ["count", "integer", false],
  ]);
  // An input that happens to be called "type" is still an input.
  expect(tool({ type: { type: "string", required: true } }).fields[0]).toMatchObject({ name: "type" });

  const entry = tool({ type: "object", required: true, note: "JSON body; see the docs" });
  expect(entry).toMatchObject({
    supported: true,
    fields: [{ name: "body", type: "json", required: true, description: "JSON body; see the docs" }],
  });
  expect(() => validate(entry.fields, undefined, { body: "text" })).toThrow(/body/);
  expect(split(entry.fields, { body: { name: "A" } }).body).toEqual({ name: "A" });
  expect(split(entry.fields, { body: ["1", "2"] }).body).toEqual(["1", "2"]);
});

test("a treg tool with an unmet requirement is not offered", () => {
  const withInput = (extra: object) => treg({ ...agentTool, input: { ...agentTool.input, ...extra } });
  expect(withInput({ headers: { model: { type: "string", required: true } } }).unsupportedReason).toBe(
    "inputs",
  );
  expect(withInput({ headers: { model: { type: "string" } } }).supported).toBe(true);
  expect(withInput({ queryArrayEncoding: "pipes" }).unsupportedReason).toBe("inputs");
});

test.each([
  ["comma", "tickers=a%2Cb"],
  ["json", "tickers=%5B%22a%22%2C%22b%22%5D"],
  [undefined, "tickers=a&tickers=b"],
])("treg list inputs use the published encoding: %s", async (queryArrayEncoding, expected) => {
  const tool = {
    ...agentTool,
    id: "acme.prices",
    kind: "data",
    method: "GET",
    input: { queryArrayEncoding, queryParams: { tickers: { type: "array", required: true } } },
  };
  await run(
    treg(tool),
    () => reply({ endpoint: tool }),
    { tickers: ["a", "b"] },
    () => reply([], { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().url.search).toBe("?" + expected);
});

const alias = (path: string) => ({
  endpoint_id: "acme/alias",
  metadata: { status: "active" },
  openapi: {
    paths: {
      [path]: {
        post: {
          requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/In" } } } },
        },
      },
    },
    components: {
      schemas: {
        In: {
          type: "object",
          properties: {
            loras: { type: "array", items: { $ref: "#/components/schemas/Lora" } },
            tree: { $ref: "#/components/schemas/Tree" },
          },
        },
        Lora: { type: "object", properties: { path: { type: "string" } } },
        Tree: { type: "object", properties: { child: { $ref: "#/components/schemas/Tree" } } },
      },
    },
  },
});
const priced = { prices: [{ endpoint_id: "acme/alias", unit_price: 0.01, unit: "image", currency: "USD" }] };

test("each fal job is polled where it was sent, and approvals cover that path", async () => {
  setAccount(db(), "fal", "mock-provider-test-only", true);
  upsert(db(), [fal(alias("/one/model"))]);
  const contract = (path: string) => {
    reply({ models: [alias(path)] });
    reply(priced);
  };
  const request = (requestId: string) =>
    call(db(), { routeId: "fal:acme/alias", input: {}, requestId, dryRun: false }, "ui");
  const start = async (path: string, job: string) => {
    contract(path);
    const { runId } = await request(job);
    contract(path);
    reply({ request_id: job });
    await resolveApproval(db(), runId, true);
    expect(sent().url.pathname).toBe(path);
    return runId;
  };
  const first = await start("/one/model", "job1");
  const second = await start("/two/model", "job2");
  for (const [runId, job, app] of [
    [first, "job1", "one"],
    [second, "job2", "two"],
  ] as const) {
    reply({ request_id: job, status: "IN_QUEUE" });
    await getRun(db(), runId);
    expect(sent().url.pathname).toBe(`/${app}/model/requests/${job}/status`);
  }
  contract("/one/model");
  const pending = await request("job3");
  contract("/two/model");
  await expect(resolveApproval(db(), pending.runId, true)).rejects.toThrow(/changed/);
});

test("inspection shows nested fal shapes and stops at recursion", async () => {
  reply({ models: [alias("/one/model")] });
  const { entry, schema } = await inspectFal(fal(alias("/one/model")));
  const lora = { type: "object", properties: { path: { type: "string" } } };
  expect(schema).toMatchObject({ properties: { loras: { items: lora } } });
  expect(entry.fields[0]).toMatchObject({ name: "loras", schema: { items: lora } });
  expect(JSON.stringify(schema)).toContain("#/components/schemas/Tree");
});

test("an unreadable definition is not an empty one", () => {
  expect(objectFields(undefined, "body")).toEqual([]);
  expect(objectFields({}, "body")).toEqual([]);
  expect(objectFields({ $ref: "#/components/schemas/Missing" }, "body")).toBeNull();
  expect(objectFields({ $ref: "https://evil.example/schema" }, "body")).toBeNull();
});

test("renamed inputs never take a published name", () => {
  const field = (name: string, slot: "path" | "body") => readField(name, { type: "string" }, slot, false);
  const fields = distinct([field("id", "path"), field("body.id", "body"), field("id", "body")]);
  expect(new Set(fields.map((f) => f.name)).size).toBe(3);
  const input = Object.fromEntries(fields.map((f, i) => [f.name, "v" + i]));
  expect(split(fields, input)).toMatchObject({ path: { id: "v0" }, body: { "body.id": "v1", id: "v2" } });
});

test("a change of effect at the same price needs a new confirmation", () => {
  const entry = monid({ ...metered, method: "GET" }, true);
  expect(quoteOf(entry, null)).toBe(quoteOf({ ...entry }, null));
  expect(quoteOf({ ...entry, effect: "write" }, null)).not.toBe(quoteOf(entry, null));
  expect(quoteOf(entry, { flatFee: 1 })).not.toBe(quoteOf(entry, null));
});

test("a metered call on the workspace's own key does not pause spending", async () => {
  const workspace = {
    ...metered,
    price: { type: "PER_RESULT", amount: { value: 0.001, currency: "USD" } },
    byok: { enabled: true, fallback: false },
  };
  const { runId } = await run(
    monid(workspace, true),
    () => reply(workspace),
    { id: "u1" },
    () => reply({ provider: "acme", endpoint: metered.endpoint, runId: "m1", status: "RUNNING" }),
  );
  reply({
    provider: "acme",
    endpoint: metered.endpoint,
    runId: "m1",
    status: "COMPLETED",
    cost: { value: 0.01, currency: "USD" },
    output: [],
  });
  await getRun(db(), runId);
  expect(budget(db()).policy.paused).toBe(false);
});

test("a budget limit does not hide Monid routes whose live quote fits", async () => {
  const quote = {
    ...metered,
    method: "GET",
    price: { type: "PER_CALL", amount: { value: 0.001, currency: "USD" } },
  };
  setAccount(db(), "monid", "mock-provider-test-only", true);
  sqlite.sqlite.exec(
    `insert into api_hub__settings(id,policy) values(1,'${JSON.stringify({ ...budget(db()).policy, dailyUsd: 1 })}')`,
  );
  upsert(db(), [monid(quote)]);
  reply(quote);
  const query = searchSchema.parse({ query: "acme users", details: false, filters: { gateway: "monid" } });
  expect((await search(db(), query, decisions(db()))).results[0]).toMatchObject({ availability: "callable" });
});

test("ordinary prose is accepted and credentials are not", () => {
  const fields = [readField("prompt", { type: "string" }, "body", true)];
  const check = (prompt: string) => () => validate(fields, undefined, { prompt });
  for (const prompt of [
    "a flag bearer walking in snow",
    "The secret: a treasure map",
    "photo session: studio light",
    "secret: https://example.com/page1",
  ])
    expect(check(prompt)).not.toThrow();
  for (const prompt of [
    "Authorization: Bearer abcdef0123456789abcdef",
    "api_key=abcdef0123456789",
    "monid_live_abc",
    "https://example.com/?token=abc",
  ])
    expect(check(prompt)).toThrow();
});

test("typed JSON keeps long numeric IDs exact", () => {
  expect(parseInput("4372355869446211302")).toBe("4372355869446211302");
  expect(parseInput('[4372355869446211302, 7, "4372355869446211302"]')).toEqual([
    "4372355869446211302",
    7,
    "4372355869446211302",
  ]);
  expect(parseInput('{"a":1.5}')).toEqual({ a: 1.5 });
  expect(parseInput("42")).toBe(42);
  expect(parseInput("null")).toBeNull();
  expect(parseInput("[1,")).toBe("[1,");
});

test("reading and deleting one resource are never compared on price", () => {
  const offer = (gateway: "treg" | "monid", method: string | undefined, priceUsd: number) =>
    ({
      ...treg({ ...agentTool, id: "acme.agents." + gateway }),
      gateway,
      routeId: gateway + ":x",
      method,
      priceUsd,
      supported: true,
      availability: "callable",
      decisionHint: "approval",
      matches: 1,
      primaryHits: 1,
      exact: false,
      uses: gateway === "treg" ? 5 : 0,
    }) as Candidate;
  const first = (method: string | undefined) =>
    rank([offer("treg", "GET", 0.01), offer("monid", method, 0.001)], "cheapest")[0]?.gateway;
  expect(first("GET")).toBe("monid");
  expect(first("DELETE")).toBe("treg");
  expect(first(undefined)).toBe("treg");
});

const listTool = {
  ...agentTool,
  id: "acme.serp",
  kind: "data",
  method: "POST",
  input: {
    bodyType: "json",
    body: { keyword: { type: "string", required: true }, depth: { type: "integer" } },
  },
};
test("a treg tool that takes a list sends the list", async () => {
  const task = [{ keyword: "audi" }];
  const tool = { ...listTool, test_request: { body: task } };
  const entry = treg(tool);
  expect(entry.fields).toMatchObject([
    { name: "body", whole: true, required: true, example: task, schema: { type: "array" } },
  ]);
  expect(entry.fields[0]!.schema).toMatchObject({ items: { properties: listTool.input.body } });
  expect(() => validate(entry.fields, undefined, { body: { keyword: "audi" } })).toThrow(/body/);
  await run(
    entry,
    () => reply({ endpoint: tool }),
    { body: task },
    () => reply([], { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().body).toEqual(task);

  // Without an example, the published note says it.
  const note = "the POST body is a JSON array holding exactly one task object with these fields";
  const noted = treg({ ...listTool, input: { ...listTool.input, note } });
  expect(noted.fields).toMatchObject([{ name: "body", whole: true }]);
  // One published list is the body itself, not a property of each item.
  const urls = { type: "array", items: { type: "object" } };
  const bare = treg({
    ...listTool,
    input: { body: { input: urls } },
    test_request: { body: [{ url: "x" }] },
  });
  expect(bare.fields[0]!.schema).toMatchObject(urls);
  expect(treg({ ...listTool, test_request: { body: { keyword: "a" } } }).fields).toHaveLength(2);
});

test("a treg tool whose inputs cannot all be sent is not offered", () => {
  const id = { type: "string", required: true };
  const reason = (method: string, input: object) =>
    treg({ ...agentTool, method, input: { bodyType: "json", ...input } }).unsupportedReason;
  expect(reason("DELETE", { pathParams: { id }, queryParams: { id } })).toBe("inputs");
  expect(reason("GET", { body: { id } })).toBe("inputs");
  expect(reason("DELETE", { pathParams: { id }, body: { id } })).toBeUndefined();
});

test.each([
  ["per_call", undefined, "0.002"],
  ["per_call", true, undefined],
  ["per_success", undefined, undefined],
])("treg gets a cost ceiling only for a fixed price: %s, varies %s", async (type, varies, ceiling) => {
  const tool = { ...listTool, cost: { type, unit: "call", per: 1, currency: "USD", usd: 0.002, varies } };
  await run(
    treg(tool),
    () => reply({ endpoint: tool }),
    { keyword: "audi" },
    () => reply({}, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().headers["X-Treg-Route-Max-Cost"]).toBe(ceiling);
});

test.each([
  ["data", {}, { status: "ok", actualUsd: 0.0015, data: { snapshot_id: "s1" } }],
  ["data", { "X-Treg-Async": "{}" }, { status: "pending", actualUsd: null }],
  ["data", { "X-Treg-Reserved-Micro": "1500" }, { status: "pending", actualUsd: null }],
  ["routed", {}, { status: "pending", actualUsd: null }],
])("a 202 from a %s treg tool with %j", async (kind, headers, expected) => {
  const tool = { ...listTool, kind };
  const result = await run(
    treg(tool),
    () => reply({ endpoint: tool }),
    { keyword: "audi" },
    () =>
      reply(
        { snapshot_id: "s1" },
        { status: 202, headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "1500", ...headers } },
      ),
  );
  expect(result).toMatchObject(expected);
});

test("key order does not change a quote, but list order and amounts do", () => {
  const entry = monid(metered, true);
  const quote = (pricing: unknown) => quoteOf(entry, pricing);
  const rule = { type: "TIERED", tiers: [{ upTo: 1, usd: 2 }, { usd: 1 }] };
  expect(quote({ tiers: [{ usd: 2, upTo: 1 }, { usd: 1 }], type: "TIERED" })).toBe(quote(rule));
  expect(quote({ ...rule, tiers: [...rule.tiers].reverse() })).not.toBe(quote(rule));
  expect(quote({ ...rule, tiers: [{ upTo: 1, usd: 3 }, { usd: 1 }] })).not.toBe(quote(rule));
});

test("an approval shows a pricing rule that one rate cannot describe", async () => {
  const price = { ...metered.price, flatFee: { value: 0.5, currency: "USD" } };
  setAccount(db(), "monid", "mock-provider-test-only", true);
  upsert(db(), [monid(metered)]);
  reply({ ...metered, price });
  const args = { routeId: monid(metered).routeId, input: { id: "u1" }, requestId: "r1", dryRun: false };
  await call(db(), args, "ui");
  expect(history(db()).pending[0]).toMatchObject({ estimateUsd: null, pricing: price });
});

test("cheapest compares Monid with treg once the page confirms the method", async () => {
  const path = "/reddit/fetch_subreddit_info";
  const amount = (value: number) => ({ type: "PER_CALL", amount: { value, currency: "USD" } });
  const listing = { ...metered, provider: "tikhub", endpoint: path, method: undefined, price: amount(0.01) };
  const direct = treg({
    ...agentTool,
    id: "tikhub.reddit-fetch-subreddit-info",
    provider: "tikhub",
    kind: "data",
    method: "GET",
    path,
    cost: { type: "per_call", currency: "USD", usd: 0.001 },
    input: {},
  });
  setAccount(db(), "monid", "mock-provider-test-only", true);
  setAccount(db(), "treg", "mock-provider-test-only", true);
  setAccount(db(), "fal", null, false);
  upsert(db(), [monid(listing), direct]);
  const order = async (method: string, sort: string) => {
    fetcher.mockImplementation(async () => Response.json({ ...listing, method, input: {} }));
    const query = searchSchema.parse({ query: "fetch subreddit info", sort, details: false });
    return (await search(db(), query, decisions(db()))).results.map((r) => r.gateway);
  };
  const before = await order("GET", "default");
  expect(fetcher).not.toHaveBeenCalled();
  expect(before[0]).toBe("monid");
  expect(await order("GET", "cheapest")).toEqual(["treg", "monid"]);
  expect(await order("DELETE", "cheapest")).toEqual(["monid", "treg"]);
});

test("an input named like a credential keeps its definition, and values stay hidden", async () => {
  const cookie = { type: "string", required: true, note: "Session cookie" };
  const tool = { ...listTool, input: { bodyType: "json", body: { cookie } } };
  upsert(db(), [treg(tool)]);
  reply({ endpoint: { ...tool, token: "leaked-value" } });
  const { entry } = await inspect(db(), "treg:acme.serp");
  expect(entry.fields).toMatchObject([{ name: "cookie", type: "string", required: true }]);
  const result = await run(
    entry,
    () => reply({ endpoint: tool }),
    { cookie: "a=b" },
    () => reply({ cookie: { value: "leaked-value" } }, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(JSON.stringify(result)).not.toContain("leaked-value");
});

test("treg identity notes with an explanation still name an alternative", () => {
  const input = (note: string) => ({ type: "string", required: false, note });
  const search = (body: object) => treg({ ...listTool, kind: "routed", input: { bodyType: "json", body } });
  const body = {
    name: input("identity"),
    industry: input("identity; a LinkedIn industry name"),
    limit: input("identity-like text"),
  };
  const entry = search(body);
  expect(entry.identity).toEqual(["name", "industry"]);
  expect(() => validate(entry.fields, entry.identity, { industry: "Software Development" })).not.toThrow();
  // Any one of them will do, so their order is not part of the quote. The choice itself is.
  const quote = (e: Endpoint) => quoteOf(e, null);
  expect(quote(search({ industry: body.industry, limit: body.limit, name: body.name }))).toBe(quote(entry));
  expect(quote({ ...entry, identity: ["name"] })).not.toBe(quote(entry));
});

test("a treg data tool that acts on the account is not a declared read", () => {
  const effect = (extra: object) => treg({ ...listTool, ...extra }).effect;
  expect(effect({ id: "acme.web.monitor.resume", scope: "own_account" })).toBe("unknown");
  expect(effect({ id: "acme.web.search", scope: "any_account" })).toBe("read");
  expect(effect({ id: "acme.usage", scope: "own_account", method: "GET", input: {} })).toBe("read");
});

test("only a multipart body is described as a file upload", () => {
  const reason = (bodyType: string) =>
    treg({ ...listTool, input: { ...listTool.input, bodyType } }).unsupportedReason;
  expect(reason("multipart")).toBe("files");
  expect(reason("form")).toBe("inputs");
});

test("an empty list is refused where the request would lose it", async () => {
  const tool = (queryArrayEncoding?: string) => ({
    ...agentTool,
    method: "DELETE",
    input: { queryArrayEncoding, queryParams: { ids: { type: "array", required: true } } },
  });
  const check = (ids: unknown[], encoding?: string) => () =>
    validate(treg(tool(encoding)).fields, undefined, { ids });
  expect(check([])).toThrow(/ids/);
  expect(check([], "comma")).toThrow(/ids/);
  expect(check([], "json")).not.toThrow();
  expect(check(["a"])).not.toThrow();
  setAccount(db(), "treg", "mock-provider-test-only", true);
  upsert(db(), [treg(tool())]);
  reply({ endpoint: tool() });
  const { routeId } = treg(tool());
  await expect(call(db(), { routeId, input: { ids: [] }, dryRun: true }, "ui")).rejects.toThrow(/ids/);
  // A body can carry an empty list.
  expect(() => validate(treg(agentTool).fields, undefined, { id: "a", tags: [] })).not.toThrow();
});

test("a malformed input slot is unreadable, not empty", () => {
  const quote = { ...metered, method: "GET" };
  for (const input of [{ queryParams: "not-a-schema" }, { body: [] }, "none"])
    expect(monid({ ...quote, input }, true)).toMatchObject({ supported: false, unsupportedReason: "inputs" });
  for (const input of [undefined, null, {}, { queryParams: null }, { queryParams: {} }])
    expect(monid({ ...quote, input }, true).supported).toBe(true);
  expect(treg({ ...agentTool, input: { queryParams: "x" } }).unsupportedReason).toBe("inputs");
});

test("different operations on one provider path are never compared on price", () => {
  const verify = (
    gateway: "treg" | "monid",
    id: string,
    fixed: boolean | undefined,
    priceUsd: number,
    uses: number,
  ) =>
    ({
      ...treg({
        ...listTool,
        id: "acme." + id,
        input: {
          body: {
            email: { type: "string", required: true },
            ...(fixed === undefined ? {} : { resolve: { type: "boolean", required: true, enum: [fixed] } }),
          },
        },
      }),
      gateway,
      routeId: gateway + ":" + id,
      priceUsd,
      uses,
      availability: "callable",
      decisionHint: "approval",
      matches: 1,
      directHits: 1,
      primaryHits: 1,
      exact: false,
    }) as Candidate;
  const order = (...rows: Candidate[]) => rank(rows, "cheapest").map((e) => e.routeId);
  const resolver = verify("treg", "resolve", true, 0.05, 9);
  expect(order(resolver, verify("treg", "verify", false, 0.01, 1))[0]).toBe("treg:resolve");
  expect(order(resolver, verify("monid", "verify", false, 0.01, 1))[0]).toBe("treg:resolve");
  // The same holds if no single-value input tells the two listings apart.
  const plain = verify("treg", "plain", undefined, 0.05, 9);
  const other = verify("treg", "other", undefined, 0.04, 5);
  const resale = verify("monid", "resale", undefined, 0.01, 1);
  expect(order(plain, other, resale)[0]).toBe("treg:plain");
  expect(order(plain, resale)[0]).toBe("monid:resale");
});

test("a changed input definition drops the value typed for the old one", () => {
  const field = (name: string, type: string, extra = {}) => readField(name, { type, ...extra }, "body", true);
  const before = [field("payload", "string"), field("title", "string"), field("gone", "string")];
  const after = [field("payload", "object"), field("title", "string", { description: "New text" })];
  const values = { payload: "hidden", title: "kept", gone: "x" };
  expect(keepInput(values, before, after)).toEqual({ title: "kept" });
  expect(keepInput(values, before, before)).toEqual(values);
});

test("treg task checks keep to the published interval for every reader", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { runId } = await run(
      treg(listTool),
      () => reply({ endpoint: listTool }),
      { keyword: "audi" },
      () => reply({}, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Async": '{"interval":30}' } }),
    );
    // The first answer is sent back once for reading. That asks no provider, so it is no check.
    const checks = () =>
      fetcher.mock.calls.filter(([url, init]) => String(url).includes("/tasks/") && init.method !== "POST")
        .length;
    const wait = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
    wait(29);
    expect((await getRun(db(), runId)).status).toBe("pending");
    expect(checks()).toBe(0);
    wait(2);
    reply({ call_id: "c1", state: "pending", retry_after: 60 });
    const both = await Promise.all([getRun(db(), runId), getRun(db(), runId)]);
    expect(both.map((r) => r.status)).toEqual(["pending", "pending"]);
    expect(checks()).toBe(1);
    wait(59);
    await getRun(db(), runId);
    expect(checks()).toBe(1);
    wait(2);
    reply({ call_id: "c1", state: "succeeded", result: "done" });
    expect(await getRun(db(), runId)).toMatchObject({ status: "ok", data: { result: "done" } });
  } finally {
    vi.useRealTimers();
  }
});

test("a closed schema without properties cannot require an input", () => {
  const closed = { type: "object", properties: {}, additionalProperties: false };
  expect(objectFields(closed, "query")).toEqual([]);
  expect(objectFields({ ...closed, required: ["id"] }, "query")).toBeNull();
  const quote = { ...metered, method: "GET", input: { queryParams: { ...closed, required: ["id"] } } };
  expect(monid(quote, true).unsupportedReason).toBe("inputs");
});

test("an account tool that changes something through a GET is not a declared read", () => {
  const manage = {
    ...listTool,
    id: "acme.crawl-manage",
    kind: "account",
    method: "GET",
    input: { queryParams: { name: { type: "string", required: true }, delete: { type: "integer" } } },
  };
  expect(treg(manage).effect).toBe("unknown");
  expect(treg({ ...manage, kind: "data" }).effect).toBe("read");
});

test("a treg path that nothing can fill is not offered", () => {
  const post = { ...listTool, method: "GET", path: "/{post_id}", input: null as unknown };
  expect(treg(post).unsupportedReason).toBe("inputs");
  expect(treg({ ...post, path: "/me" }).supported).toBe(true);
  // treg reads path values from the query, and fills its own account ID.
  const ticker = { queryParams: { post_id: { type: "string", required: true } } };
  expect(treg({ ...post, input: ticker }).supported).toBe(true);
  expect(treg({ ...listTool, path: "/{account_id}/search" }).supported).toBe(true);
});

test.each([
  [{}, 204, "ok"],
  [{ "X-Treg-Error": "1" }, 204, "unknown"],
  [{ "X-Treg-Upstream-Failed": "1" }, 204, "failed"],
  [{}, 200, "unknown"],
])("a treg reply without a body, %j and HTTP %s, is %s", async (headers, status, expected) => {
  const tool = { ...agentTool, method: "DELETE", input: { pathParams: agentTool.input.pathParams } };
  const result = await run(
    treg(tool),
    () => reply({ endpoint: tool }),
    { id: "v1" },
    () =>
      fetcher.mockImplementationOnce(
        async () =>
          new Response(null, {
            status,
            headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "1000", ...headers },
          }),
      ),
  );
  expect(result).toMatchObject({ status: expected, actualUsd: 0.001 });
});

test("a fal rate below one microdollar is quoted per block and stays part of the approval", async () => {
  setAccount(db(), "fal", "mock-provider-test-only", true);
  const listing = fal(alias("/one/model"));
  upsert(db(), [listing]);
  const at = async (unit_price: number) => {
    reply({ models: [alias("/one/model")] });
    reply({ prices: [{ endpoint_id: "acme/alias", unit_price, unit: "token", currency: "USD" }] });
    const { entry, pricing } = await inspect(db(), listing.routeId);
    return { price: [entry.priceUsd, entry.unit], pricing, quote: quoteOf(entry, pricing) };
  };
  const low = await at(0.0000001);
  expect(low).toMatchObject({ price: [0.0001, "1,000 tokens"], pricing: { usd: 0.0000001, unit: "token" } });
  expect((await at(0.0000009)).quote).not.toBe(low.quote);
  // Too fine for any block. The estimate stays open, but the published rate still counts.
  const fine = await at(1.23456789e-12);
  expect(fine.price).toEqual([null, "token"]);
  expect((await at(1.33456789e-12)).quote).not.toBe(fine.quote);
  expect((await at(0.04)).price).toEqual([0.04, "token"]);
});

test("a Monid price matrix is quoted only if every variant agrees", () => {
  const per = (value: number, unit: string) => ({
    price: { type: "PER_UNIT", amount: { value, currency: "USD" }, per: 1, unit },
  });
  const quoted = (...variants: object[]) => {
    const amount = { value: 0.042, currency: "USD" };
    const { priceUsd, unit, fixed } = monid(
      { ...metered, price: { type: "PER_UNIT_MATRIX", amount, selectors: [], variants } },
      true,
    );
    expect(fixed).toBe(false);
    return [priceUsd, unit];
  };
  expect(quoted(per(0.042, "second"), per(0.14, "second"))).toEqual([null, "call"]);
  expect(quoted(per(0.042, "second"), per(0.042, "second"))).toEqual([0.042, "second"]);
  expect(quoted()).toEqual([null, "call"]);
});

test("a GET that registers something is not a declared read", () => {
  const path = "/api/v1/tiktok/web/device_register";
  expect(monid({ ...metered, method: "GET", endpoint: path }, true).effect).toBe("unknown");
  expect(monid({ ...metered, method: "GET", endpoint: "/registry/search" }, true).effect).toBe("read");
  const tool = { ...listTool, method: "GET", input: {} };
  expect(treg({ ...tool, id: "acme.douyin-app-v3-register-device" }).effect).toBe("unknown");
  expect(treg({ ...tool, id: "acme.companies.registry.search" }).effect).toBe("read");
  expect(treg({ ...tool, id: "acme.app-to-send-message", kind: "action" }).effect).toBe("write");
});

test("a pending treg job holds the amount treg reserved", async () => {
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () =>
      reply(
        {},
        { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}", "X-Treg-Reserved-Micro": "100000" } },
      ),
  );
  expect(result).toMatchObject({ status: "pending", estimateUsd: 0.1, actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0.1, spentUsd: 0 });
});

test("a treg tool that answers with a file says so", () => {
  const summary = "Retrieve the generated binary video content after a task completes.";
  const reason = (text: string) => treg({ ...listTool, summary: text }).unsupportedReason;
  expect(reason(summary)).toBe("output");
  expect(reason("Make an image from a prompt; the image returns inline as base64.")).toBe("output");
  expect(reason("Match hashed emails (uid2 base64). Returns the audience size.")).toBeUndefined();
});

test("an order that outgrows the request limit is caught before it is sent", () => {
  const order = (size: number) => ({ requestId: "r", input: { text: "x".repeat(size) } });
  expect(fits(order(60000))).toBe(true);
  expect(fits(order(65520))).toBe(false);
  expect(fits({ input: { text: "汉".repeat(30000) } })).toBe(false);
});

test("the only way to name the subject of a routed tool is required", () => {
  const email = { type: "string", required: false, note: "identity" };
  const tool = { ...listTool, id: "treg.people.email.verify", provider: "treg", kind: "routed" };
  const entry = treg({ ...tool, input: { bodyType: "json", body: { email } } });
  expect(entry.fields).toMatchObject([{ name: "email", required: true }]);
  expect(entry.identity).toBeUndefined();
  const check = (input: Input) => () => validate(entry.fields, entry.identity, input);
  expect(check({})).toThrow(/email/);
  expect(check({ email: "" })).toThrow(/email/);
  expect(check({ email: "someone@example.com" })).not.toThrow();
});

test("fal models that leave something behind are not declared reads", () => {
  const effect = (endpoint_id: string, category = "image-to-image") =>
    fal({ endpoint_id, metadata: { category } }).effect;
  for (const id of ["mureka/api/files/upload", "fal-ai/kling-video/create-voice", "acme/voice-clone"])
    expect(effect(id)).toBe("unknown");
  expect(effect("acme/lora", "training")).toBe("unknown");
  for (const id of ["fal-ai/flux/schnell", "acme/background/remove"]) expect(effect(id)).toBe("read");
});

test("fal results are always requested as links", async () => {
  const inspected = async (sync_mode: object) => {
    const model = alias("/one/model");
    Object.assign(model.openapi.components.schemas.In.properties, { sync_mode });
    reply({ models: [model] });
    return (await inspectFal(fal(model))).entry;
  };
  const optional = await inspected({ type: "boolean", default: false });
  expect(optional.fields.map((f) => f.name)).not.toContain("sync_mode");
  expect(() => validate(optional.fields, undefined, { sync_mode: true })).toThrow(/sync_mode/);
  const forced = await inspected({ type: "boolean", default: true });
  expect(() => validate(forced.fields, undefined, {})).toThrow(/sync_mode/);
  expect(() => validate(forced.fields, undefined, { sync_mode: true })).toThrow(/sync_mode/);
  expect(() => validate(forced.fields, undefined, { sync_mode: false })).not.toThrow();
});

test("a Monid tier that differs from the default leaves the price open", () => {
  const per = (value: number, unit = "page") => ({
    type: "PER_UNIT",
    amount: { value, currency: "USD" },
    per: 1,
    unit,
  });
  const quoted = (rule: object) => {
    const price = { type: "TIERED", amount: { value: 0.001, currency: "USD" }, ...rule };
    const { priceUsd, unit } = monid({ ...metered, price }, true);
    return [priceUsd, unit];
  };
  const json = { label: "JSON", when: { json: true }, price: per(0.004) };
  expect(quoted({ default: per(0.001), tiers: [json] })).toEqual([null, "call"]);
  expect(quoted({ default: per(0.001), tiers: [{ ...json, price: per(0.001) }] })).toEqual([0.001, "page"]);
  expect(quoted({ default: per(0.001) })).toEqual([0.001, "page"]);
  // These add up: a start fee plus a rate per result.
  expect(quoted({ tiers: [{ price: per(0.001) }, { price: per(0.001) }] })).toEqual([null, "call"]);
});

test("a treg price published as the lowest stays marked as such", async () => {
  const cost = {
    type: "per_call",
    currency: "USD",
    per: 1,
    unit: "call",
    display: { unit: "call", variable: true, value: 0.015 },
    usd: 0.2,
    display_usd: 0.015,
    display_unit: "call",
    display_suffix: "+",
  };
  const tool = { ...listTool, cost };
  expect(treg(tool)).toMatchObject({ priceUsd: 0.015, startingPrice: true, fixed: false });
  expect(treg({ ...listTool, cost: { ...cost, display: {}, display_suffix: "" } })).not.toHaveProperty(
    "startingPrice",
  );
  setAccount(db(), "treg", "mock-provider-test-only", true);
  upsert(db(), [treg(tool)]);
  reply({ endpoint: tool });
  const args = { routeId: "treg:acme.serp", input: { keyword: "a" }, requestId: "r1", dryRun: false };
  await call(db(), args, "ui");
  expect(approvalPrice(history(db()).pending[0]!, (_, en) => en)).toBe("From $0.015 / call");
});

test.each([
  ['{"url":"a","token":"leaked"}\n{"total":1}\n', "ok"],
  ['{"url":"a"}\n{"tot', "unknown"],
  ["not json", "unknown"],
])("a treg NDJSON reply %j is %s", async (text, status) => {
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () =>
      fetcher.mockImplementationOnce(
        async () => new Response(text, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "1000" } }),
      ),
  );
  expect(result).toMatchObject({ status, actualUsd: 0.001 });
  if (status === "ok")
    expect(result).toMatchObject({ data: [{ url: "a", token: "[redacted]" }, { total: 1 }] });
});

test("one of several identities needs a value that says something", () => {
  const input = (type: string) => ({ type, required: false, note: "identity" });
  const tool = {
    ...listTool,
    kind: "routed",
    input: { body: { q: input("string"), country: input("array") } },
  };
  const { fields, identity } = treg(tool);
  const check = (value: Input) => () => validate(fields, identity, value);
  for (const value of [{}, { q: "" }, { q: " " }, { country: [] }, { q: "", country: [] }])
    expect(check(value)).toThrow(/one of/);
  for (const value of [{ q: "payroll" }, { country: ["DE"] }]) expect(check(value)).not.toThrow();
});

test("a treg price table is quoted from its minimum, not its ceiling", () => {
  const cost = {
    type: "per_success",
    unit: "call",
    per: 1,
    currency: "USD",
    table: [],
    fallback: { value: 0.01 },
  };
  const quoted = (extra: object) => {
    const { priceUsd, unit, startingPrice } = treg({ ...listTool, cost: { ...cost, usd: 0.01, ...extra } });
    return [priceUsd, unit, startingPrice];
  };
  expect(quoted({ usd_min: 0.001 })).toEqual([0.001, "call", true]);
  expect(quoted({ usd_min: 0.01 })).toEqual([0.01, "call", undefined]);
  expect(quoted({})).toEqual([null, "call", true]);
});

test("treg says how a task delivers its result", () => {
  const task = (result: object) => treg({ ...listTool, async: { result } });
  const inline = "Images arrive inline as OpenAI-shaped {b64_json} items, not URLs.";
  expect(task({ path: "data", ttl_note: inline }).unsupportedReason).toBe("output");
  expect(task({ path: "output.video_urls", ttl_note: "7d" }).supported).toBe(true);
  expect(task({ fetch: "acme.video.retrieve" })).toMatchObject({
    supported: true,
    followUp: "acme.video.retrieve",
  });
});

test("a receipt that cannot be stored in full keeps the hold and the next check", async () => {
  sqlite.sqlite.exec(
    `create trigger fail_receipt before update on api_hub__runs when new.output is null and new.completed is null
     and new.status='pending' and new.provider='served' begin select raise(abort, 'disk'); end`,
  );
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () =>
      reply(
        {},
        {
          headers: {
            "X-Treg-Call-Id": "c1",
            "X-Treg-Async": '{"interval":30}',
            "X-Treg-Reserved-Micro": "100000",
            "X-Treg-Served-By": "served",
          },
        },
      ),
  );
  expect(result).toMatchObject({ status: "pending", remoteId: "c1", estimateUsd: 0.1 });
  const calls = fetcher.mock.calls.length;
  expect((await getRun(db(), result.runId)).status).toBe("pending");
  expect(fetcher).toHaveBeenCalledTimes(calls);
});

test("a routed treg price that was never summarized is unknown, not free", () => {
  const quoted = (cost: object) => {
    const base = { type: "per_success", currency: "USD", per: 1, unit: "call" };
    return treg({ ...listTool, kind: "routed", cost: { ...base, ...cost } }).priceUsd;
  };
  expect(quoted({ usd: 0, value: 0, varies: true })).toBeNull();
  expect(quoted({ usd: 0, value: 0 })).toBe(0);
  expect(quoted({ usd: 0.002, varies: true })).toBe(0.002);
});

test("a treg rate per started block is quoted for the block", () => {
  const quoted = (cost: object) => {
    const { priceUsd, unit } = treg({ ...listTool, cost: { currency: "USD", ...cost } });
    return [priceUsd, unit];
  };
  expect(quoted({ type: "per_result", per: 10, unit: "item", usd: 0.02 })).toEqual([0.2, "10 items"]);
  // This volume price is still billed per call.
  expect(quoted({ type: "per_call", per: 1000, unit: "call", usd: 0.005 })).toEqual([0.005, "call"]);
});

test("routed treg inputs that only work together are asked for together", async () => {
  const input = (type = "string") => ({ type, required: false, note: "identity" });
  const jobs = {
    ...listTool,
    id: "treg.companies.jobs",
    provider: "treg",
    kind: "routed",
    input: { body: { ats: input(), board: input(), domain: input() } },
  };
  upsert(db(), [treg(jobs)]);
  const live = async (identity: unknown) => {
    reply({ endpoint: jobs, routing: { contract: { identity } } });
    return (await inspect(db(), "treg:treg.companies.jobs")).entry;
  };
  const entry = await live([["ats", "board"], ["domain"]]);
  expect(entry.identity).toEqual([["ats", "board"], "domain"]);
  const check = (value: Input) => () => validate(entry.fields, entry.identity, value);
  expect(check({ ats: "lever" })).toThrow("Provide one of ats + board, domain");
  expect(check({ ats: "lever", board: "acme" })).not.toThrow();
  expect(check({ domain: "acme.com" })).not.toThrow();
  const quote = (e: Endpoint) => quoteOf(e, null);
  expect(quote(await live([["domain"], ["board", "ats"]]))).toBe(quote(entry));
  expect(quote(await live([["ats"], ["domain"]]))).not.toBe(quote(entry));
  // An input that every combination needs is required, and nothing else is left to choose.
  const always = await live([["domain"], ["ats", "domain"]]);
  expect(always.identity).toBeUndefined();
  expect(always.fields.filter((f) => f.required).map((f) => f.name)).toEqual(["domain"]);
  // A combination that names an unknown input falls back to the notes.
  expect((await live([["missing"]])).identity).toEqual(["ats", "board", "domain"]);
});

test.each([
  ["text/csv; charset=utf-8", "ok"],
  ["text/html", "unknown"],
])("a treg reply of type %s is %s", async (type, status) => {
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () =>
      fetcher.mockImplementationOnce(
        async () => new Response("a,b\n1,2\n", { headers: { "X-Treg-Call-Id": "c1", "Content-Type": type } }),
      ),
  );
  expect(result.status).toBe(status);
  if (status === "ok") expect(result).toMatchObject({ data: "a,b\n1,2\n" });
});

test("an empty search lists the whole catalog, connected platforms first", async () => {
  const route = (path: string) => monid({ ...metered, endpoint: path });
  const model = (id: string) => fal({ endpoint_id: "acme/" + id });
  upsert(db(), [
    route("/one"),
    model("a"),
    model("b"),
    treg(listTool),
    treg({ ...listTool, id: "acme.old", status: "retired" }),
  ]);
  setAccount(db(), "treg", "mock-provider-test-only", true);
  setAccount(db(), "fal", "mock-provider-test-only", true);
  const page = (args: object) =>
    search(db(), searchSchema.parse({ query: "", details: false, ...args }), decisions(db()));
  const first = await page({ limit: 3 });
  expect(first).toMatchObject({ total: 5, nextOffset: 3, limited: false });
  expect(first.corrected).toBeUndefined();
  expect(first.results.map((r) => r.routeId)).toEqual(["fal:acme/a", "treg:acme.serp", "fal:acme/b"]);
  const rest = await page({ limit: 3, offset: 3 });
  expect(rest.nextOffset).toBeNull();
  expect(rest.results.map((r) => r.routeId)).toEqual(["monid:acme:/one", "treg:acme.old"]);
  expect((await page({ filters: { gateway: "treg" } })).total).toBe(2);
  setAccount(db(), "fal", undefined, false);
  expect((await page({})).total).toBe(3);
});

test("a balance is shown as reported and never changes spending", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let micro = 1_000_000;
    let status = 200;
    fetcher.mockImplementation(async (url: string) =>
      Response.json(String(url).endsWith("/me") ? { org_id: 7 } : { balance_micro: micro }, { status }),
    );
    const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60000);
    const shown = () => balanceView(db())[0];
    setAccount(db(), "treg", "mock-provider-test-only", true);
    const before = budget(db());
    await readBalance(db(), "treg");
    const first = Date.now();
    expect(shown()).toEqual({ gateway: "treg", balanceUsd: 1, checked: first, error: null });
    micro = 25_000_000;
    later(4);
    await readBalance(db(), "treg");
    expect(shown()?.balanceUsd).toBe(1);
    later(2);
    await readBalance(db(), "treg");
    expect(shown()?.balanceUsd).toBe(25);
    // A failure keeps the last known balance and its time.
    const checked = shown()?.checked;
    status = 503;
    await readBalance(db(), "treg", true);
    expect(shown()).toEqual({ gateway: "treg", balanceUsd: 25, checked, error: "unavailable" });
    status = 403;
    await readBalance(db(), "treg", true);
    expect(shown()?.error).toBe("permission");
    // Another key can belong to another account.
    setAccount(db(), "treg", "another-provider-test-only", true);
    expect(shown()).toMatchObject({ balanceUsd: null, checked: null, error: null });
    expect(budget(db())).toEqual(before);
  } finally {
    vi.useRealTimers();
  }
});

test("a finished call without a receipt counts with its estimate and blocks nothing", async () => {
  const tool = {
    ...listTool,
    cost: { type: "per_success", unit: "call", per: 1, currency: "USD", usd: 0.01 },
  };
  const result = await run(
    treg(tool),
    () => reply({ endpoint: tool }),
    { keyword: "audi" },
    () => reply({ ok: true }, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(result).toMatchObject({ status: "ok", actualUsd: null });
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.01, heldUsd: 0, unconfirmed: 0 });
});

test("each platform's balance reply is read in full", async () => {
  reply({ balance: { currency: "USD", value: 1.5 }, held: { currency: "USD", value: 0.25 }, topup: {} });
  expect(await monidBalance("k")).toBe(1_500_000);
  expect(sent().url.pathname).toBe("/v1/wallet/balance");
  reply({ username: "u", credits: { current_balance: 24.5, currency: "USD" } });
  expect(await falBalance("k")).toBe(24_500_000);
  expect(sent().url.href).toContain("/v1/account/billing?expand=credits");
  reply({ username: "u" });
  await expect(falBalance("k")).rejects.toThrow();
});

test("an approval covers the providers and cap of a routed treg tool", async () => {
  const tool = { ...listTool, kind: "routed" };
  upsert(db(), [treg(tool)]);
  expect(treg(tool).detailed).toBe(false);
  const quote = async (usd: number, max: number, hit_rate: number, reverse = false) => {
    const plan = [
      { endpoint_id: "a.x", accepts: [["keyword"]], usd, cost: { usd }, hit_rate },
      { endpoint_id: "b.x", accepts: [["keyword"]], usd: 0.01, cost: { usd: 0.01 }, hit_rate },
    ];
    reply({ endpoint: tool, routing: { plan: reverse ? plan.reverse() : plan, max_cost_usd: max } });
    const { entry, pricing } = await inspect(db(), "treg:acme.serp");
    expect(entry.detailed).toBe(true);
    return quoteOf(entry, pricing);
  };
  const first = await quote(0.001, 1, 0.9);
  expect(await quote(0.001, 1, 0.5, true)).toBe(first);
  expect(await quote(0.15, 1, 0.9)).not.toBe(first);
  expect(await quote(0.001, 10, 0.9)).not.toBe(first);
});

test("a treg agent that is given a goal is not a declared read", () => {
  const effect = (id: string) => treg({ ...listTool, id }).effect;
  expect(effect("acme.web.agent.run")).toBe("unknown");
  expect(effect("acme.agents.list")).toBe("read");
});

test("a treg rate that is multiplied keeps its unit", () => {
  const cost = { type: "per_success", fallback: { value: 6 }, usd: 6, usd_min: 0.05 };
  const quoted = (extra: object) => {
    const { priceUsd, unit, startingPrice } = treg({ ...listTool, cost: { ...cost, ...extra } });
    return [priceUsd, unit, startingPrice];
  };
  expect(quoted({ rate_usd_min: 0.05, rate_unit: "s" })).toEqual([0.05, "second", true]);
  expect(quoted({ rate_usd_min: 0.016, rate_unit: "step" })).toEqual([0.016, "step", true]);
});

test("a result that needs another tool is part of the approved terms", () => {
  const task = (fetch?: string) => treg({ ...listTool, async: { result: { fetch } } });
  expect(task("acme.get").limitations.join()).toContain("acme.get");
  expect(quoteOf(task("acme.get"), null)).not.toBe(quoteOf(task(), null));
});

test("a direct treg POST refused by the rate limit costs nothing", async () => {
  const refusal = { error: "provider_rate_limited" };
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => reply(refusal, { status: 429, headers: { "X-Treg-Error": "1" } }),
  );
  expect(result).toMatchObject({ status: "failed", actualUsd: 0 });
});

test("a metered Monid call billed to another account pauses spending", async () => {
  const result = await run(
    monid(metered, true),
    () => reply(metered),
    { id: "u1" },
    () =>
      reply({
        provider: "acme",
        endpoint: metered.endpoint,
        runId: "m1",
        status: "COMPLETED",
        credentialSource: "workspace",
        vendorReportedCost: { value: 0.5, currency: "USD" },
        output: [],
      }),
  );
  expect(result.biller).toMatch(/workspace/);
  expect(budget(db()).policy.paused).toBe(true);
});

test("a treg tool that can return a link is always asked for one", () => {
  const tool = (response_format: object, summary = "Make an image") =>
    treg({ ...listTool, summary, input: { body: { response_format } } });
  const check = (entry: Endpoint, input: Input) => () => validate(entry.fields, undefined, input);
  const byDefault = tool({ type: "string", default: "url", example: "url" });
  expect(check(byDefault, {})).not.toThrow();
  expect(check(byDefault, { response_format: "base64" })).toThrow(/response_format/);
  // Inline is the default here, so the link has to be requested.
  const inline = "Images return inline as base64 or as links.";
  const choice = tool({ type: "string", enum: ["b64_json", "url"] }, inline);
  expect(choice.supported).toBe(true);
  expect(check(choice, {})).toThrow(/response_format/);
  expect(check(choice, { response_format: "url" })).not.toThrow();
  expect(tool({ type: "string", enum: ["png"] }, inline).unsupportedReason).toBe("output");
});

test("a whole body keeps its declared outer type", () => {
  const check = (type: string | undefined, body: unknown) => () => {
    const field = { ...readField("body", { type }, "body", true), type: "json", whole: true as const };
    validate([field], undefined, { body } as Input);
  };
  expect(check("object", [])).toThrow(/body/);
  expect(check("object", { a: 1 })).not.toThrow();
  expect(check("array", { a: 1 })).toThrow(/body/);
  expect(check("array", [1])).not.toThrow();
  expect(check(undefined, [1])).not.toThrow();
});

test("a higher amount that Monid reported replaces the estimate", () => {
  setAccount(db(), "treg", "mock-provider-test-only", true);
  const now = Date.now();
  sqlite.sqlite
    .prepare(
      `insert into api_hub__runs(id,request_id,digest,route_id,operation,gateway,provider,biller,revision,created,submitted,status,source,reserved,monid_reported_max)
       values('r','r','d','monid:a:/b','a.b','monid','a','Monid','v',?,?,'ok','agent',4000,9000)`,
    )
    .run(now, now);
  expect(budget(db()).daily).toMatchObject({ spentUsd: 0.009, heldUsd: 0, unconfirmed: 0 });
  expect(history(db()).recent[0]).toMatchObject({ estimateUsd: 0.004, actualUsd: null, countedUsd: 0.009 });
});

test("a treg overflow price is part of the displayed and approved terms", async () => {
  const at = async (overflow_price_usd?: number) => {
    const cost = { type: "free", unit: "call", currency: "USD", usd: 0 };
    const extra = { overflow_price_usd, overflow_price_unit: "call", overflow_via: "other" };
    const tool = { ...listTool, cost, ...(overflow_price_usd === undefined ? {} : extra) };
    upsert(db(), [treg(tool)]);
    reply({ endpoint: tool });
    const { entry, pricing } = await inspect(db(), "treg:acme.serp");
    return { entry, pricing, quote: quoteOf(entry, pricing) };
  };
  const low = await at(0.01);
  expect(low.entry).toMatchObject({ priceUsd: 0, startingPrice: true });
  expect(low.entry.limitations.join()).toContain("$0.01 / call");
  expect(low.pricing).toMatchObject({ overflow: { usd: 0.01, via: "other" } });
  expect((await at(0.5)).quote).not.toBe(low.quote);
  expect((await at()).entry).not.toHaveProperty("startingPrice");
});

test.each([
  ["100000", {}, 0],
  ["100000", { billed: "partial" }, null],
  [undefined, {}, null],
])("a failed treg task with reservation %s and %j costs %s", async (reserved, extra, actualUsd) => {
  const headers = { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}" };
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => reply({}, { headers: reserved ? { ...headers, "X-Treg-Reserved-Micro": reserved } : headers }),
  );
  sqlite.sqlite.exec("update api_hub__runs set poll_until=0");
  reply({ call_id: "c1", state: "failed", ...extra });
  expect(await getRun(db(), runId)).toMatchObject({ status: "failed", actualUsd });
});

test("an identity that is always required cannot be blank", () => {
  const field = { type: "string", required: false, note: "identity" };
  const tool = {
    ...listTool,
    kind: "routed",
    input: { body: { q: field, ai: { ...field, type: "boolean" } } },
  };
  const { fields, identity } = treg(tool, [["q"], ["ai", "q"]]);
  const check = (q: string) => () => validate(fields, identity, { q });
  expect(check("  ")).toThrow(/parameter q/);
  expect(check("audi")).not.toThrow();
});

test.each([
  ["application/x-ndjson", '{"a":1}\n', [{ a: 1 }]],
  ["text/csv", "42", "42"],
  ["application/json", '{"a":1}', { a: 1 }],
])("a declared %s reply keeps its shape", async (type, body, data) => {
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () =>
      fetcher.mockImplementationOnce(
        async () => new Response(body, { headers: { "X-Treg-Call-Id": "c1", "Content-Type": type } }),
      ),
  );
  expect(result).toMatchObject({ status: "ok" });
  expect((result as { data?: unknown }).data).toEqual(data);
});

test("Monid endpoints on owned resources are not public reads and show ongoing costs", async () => {
  const resource = (name: string, pricing: object, endpoints: [string, string[]][]) => ({
    provider: "acme",
    displayName: name,
    summary: "Free to hold.",
    pricing,
    endpoints: endpoints.map(([endpoint, effects]) => ({ endpoint, effects })),
  });
  owned.list = readResources([
    resource("Machine", { rent: null, rateCard: [{ label: "disk", ratePerUnit: 0.1, per: "GB" }] }, [
      ["/machines", ["create"]],
      ["/machines/{id}/screenshot", ["read"]],
    ]),
    {
      ...resource("Inbox", { rent: { amount: 1 }, rateCard: [] }, [
        ["/inboxes", ["create"]],
        ["/drafts", ["read"]],
      ]),
      summary: "Rent is $1 per month. Stored mail is also metered.",
    },
    resource("Number", { rent: { amount: 3 }, rateCard: [] }, [
      ["/numbers", ["create"]],
      ["/list-numbers", ["read"]],
    ]),
    resource("Voice", { rent: null, rateCard: [] }, [
      ["/voices", ["create"]],
      ["/list-messages", ["read"]],
    ]),
  ]);
  try {
    setAccount(db(), "monid", "mock-provider-test-only", true);
    const policy = { ...budget(db()).policy, allowReads: true, autoBelowUsd: 1 };
    sqlite.sqlite.prepare("insert into api_hub__settings(id,policy) values(1,?)").run(JSON.stringify(policy));
    const inspected = async (endpoint: string, extra: object = {}) => {
      const price = { type: "PER_CALL", amount: { value: 0, currency: "USD" } };
      const contract = { ...metered, method: "GET", input: {}, price, endpoint, ...extra };
      reply(contract);
      const { entry, pricing } = await inspectMonid(monid(contract), "mock-provider-test-only");
      return { entry, pricing, decision: check(entry, budget(db())) };
    };
    expect((await inspected("/posts", { provider: "other" })).decision.auto).toBe(true);
    for (const [endpoint, extra] of [
      ["/list-messages", {}],
      ["/list-inboxes", { description: "List the inboxes you own." }],
    ] as const)
      expect((await inspected(endpoint, extra)).decision).toMatchObject({
        auto: false,
        reason: "Confirm possible access to your own account",
      });
    const machine = await inspected("/machines", { method: "POST" });
    expect(machine.entry).toMatchObject({ effect: "write", fixed: false, startingPrice: true });
    expect(machine.decision.bounded).toBe(false);
    expect(machine.pricing).toMatchObject({ ongoing: [{ resource: "Machine" }] });
    expect((await inspected("/voices", { method: "POST" })).entry).toMatchObject({
      effect: "write",
      fixed: true,
    });
    // Using something metered has no ceiling, even if the call only reads.
    const screenshot = await inspected("/machines/{id}/screenshot");
    expect(screenshot.entry.effect).toBe("read");
    expect(screenshot.decision.bounded).toBe(false);
    expect(extraCharges(screenshot.entry.limitations)).toHaveLength(1);
    // A call that is missing from the list can start such charges again.
    owned.open = false;
    const start = await inspected("/machines/{id}/start", { method: "POST" });
    owned.open = true;
    expect(start.decision.bounded).toBe(false);
    expect(extraCharges(start.entry.limitations)).toHaveLength(1);
    // Nor does a missing resource hide what the call itself says.
    owned.open = false;
    const summary0 = "This call is free, but the machine meters itself from the moment it exists.";
    const unknown = await inspected("/machines", { provider: "other", method: "POST", summary: summary0 });
    for (const said of [
      "That video hosts free. Any other is billed for storage at $0.02 per GB per month until deleted.",
      "Browser lifetime usage is billed on the session resource, including failed executions.",
      "The domain becomes an owned resource renting at $1/month; renewal bills from month 2.",
      "Your workspace owns the new inbox (stateful resource).",
      "The number renews every 30 days until released.",
    ])
      expect(
        (await inspected("/things", { provider: "other", method: "POST", summary: said })).decision.bounded,
      ).toBe(false);
    owned.open = true;
    expect(unknown.decision.bounded).toBe(false);
    expect(extraCharges(unknown.entry.limitations)).toHaveLength(1);
    // The rent is listed, but the rate for its use is missing. Only the summary still names it.
    const draft = await inspected("/drafts", { method: "POST" });
    expect(draft.decision.bounded).toBe(false);
    expect(extraCharges(draft.entry.limitations)).toHaveLength(1);
    expect((await inspected("/drafts")).decision.bounded).toBe(true);
    expect((await inspected("/list-numbers", { method: "POST" })).decision.bounded).toBe(true);
    // Changing a setting of something that costs money can switch on paid use.
    const setting = await inspected("/list-numbers", { method: "PATCH" });
    expect(setting.decision.bounded).toBe(false);
    expect(extraCharges(setting.entry.limitations)).toHaveLength(1);
    // Nor does a missing provider hide how Monid describes it. Stopping something stays capped.
    owned.open = false;
    owned.about = "API calls are free; the machine accrues metered usage for as long as it exists.";
    const other = (path: string) => inspected("/vms/{id}" + path, { provider: "other", method: "POST" });
    expect((await other("/start")).decision.bounded).toBe(false);
    expect((await other("/stop")).decision.bounded).toBe(true);
    owned.about = "Give your agent a real phone number ($3 per 30 days) that answers its calls.";
    const calls = await inspected("/numbers/{id}/calls", { provider: "other", method: "PATCH" });
    expect(calls.decision.bounded).toBe(false);
    expect(extraCharges(calls.entry.limitations)).toHaveLength(1);
    owned.about = "Upscale a video, billed per second.";
    expect((await other("/start")).decision.bounded).toBe(true);
    owned.about = "";
    owned.open = true;
    // Something new that Monid does not list can keep costing money, even if nothing says so.
    owned.open = false;
    const make = (summary: string) =>
      inspected("/create-mailboxes", { provider: "other", method: "POST", summary });
    expect((await make("Returns the new address.")).decision.bounded).toBe(false);
    expect((await make("Returns the new address. Free to hold.")).decision.bounded).toBe(true);
    owned.open = true;
    // A lookup that only mentions the rent costs nothing by itself.
    owned.open = false;
    const said = "Lists your domains, each renting at $1/month.";
    expect((await inspected("/domains", { provider: "other", summary: said })).decision.bounded).toBe(true);
    owned.open = true;
    // Unlisted reads of such a provider, or of the workspace's own data, are private too.
    expect((await inspected("/videos/get")).decision.auto).toBe(false);
    const summary = "Status of a monitor in this workspace.";
    expect(
      (await inspected("/status", { provider: "other", displayDescription: "Status", summary })).decision
        .auto,
    ).toBe(false);
    // Only the public catalog can show that a read is public.
    owned.open = false;
    expect(await inspected("/trips/get", { provider: "other" })).toMatchObject({
      entry: { effect: "read" },
      decision: { allowed: true, auto: false, bounded: true },
    });
    // A free call can still cancel, buy or refund something.
    const cancel = {
      provider: "other",
      method: "POST",
      summary: "Refunds the payment minus the cancellation fee.",
    };
    const cancelled = await inspected("/cars/cancel-commit", cancel);
    expect(cancelled.decision).toMatchObject({ auto: false, bounded: false });
    expect(extraCharges(cancelled.entry.limitations)).toHaveLength(1);
    expect((await inspected("/cars/cancel-preview", cancel)).decision.bounded).toBe(true);
    owned.open = true;
    // Without the list, nothing runs automatically and no change has a ceiling.
    owned.list = undefined;
    expect((await inspected("/posts", { provider: "other" })).decision.auto).toBe(false);
    for (const method of ["GET", "POST"])
      expect((await inspected("/machines", { method })).decision.bounded).toBe(false);
  } finally {
    owned.open = true;
    owned.list = new Map();
  }
});

test("a resource without rates is free only if its summary says so", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/resources")>("../src/lib/resources");
  const ongoing = (summary: string) =>
    actual
      .readResources([
        {
          provider: "acme",
          summary,
          pricing: { rent: null, rateCard: [] },
          endpoints: [{ endpoint: "/things", effects: ["create"] }],
        },
      ])!
      .get("acme:/things")!.ongoing;
  for (const summary of [
    "Runs recurring checks. Usage is charged per final credit consumed. Management calls are free.",
    "Up to 3 free videos; every other video is billed for storage per GB per month.",
    "",
  ])
    expect(ongoing(summary)).toHaveLength(1);
  // Reading from something whose use is billed can cost something too.
  const reads = (summary: string) =>
    actual
      .readResources([
        {
          provider: "acme",
          summary,
          pricing: { rent: null, rateCard: [] },
          endpoints: [{ endpoint: "/things/execute", effects: ["read"] }],
        },
      ])!
      .get("acme:/things/execute")!.ongoing;
  expect(reads("Billed from final credits for the whole session lifetime.")).toHaveLength(1);
  expect(reads("A tip that was sent to a worker.")).toEqual([]);
  for (const summary of ["A private voice. Free to hold; delete it any time.", "Free, and permanent."])
    expect(ongoing(summary)).toEqual([]);
});

test("stopping a resource starts no new charges, and submissions read current rates", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/resources")>("../src/lib/resources");
  const items = (rate: number) => [
    {
      provider: "acme",
      displayName: "Machine",
      pricing: { rent: null, rateCard: [{ label: "uptime", ratePerUnit: rate, per: "hour" }] },
      endpoints: [
        { endpoint: "/machines", effects: ["create"] },
        { endpoint: "/machines/{id}/start", effects: ["read", "update"] },
        { endpoint: "/machines/{id}/stop", effects: ["read", "update"] },
      ],
    },
  ];
  const listed = actual.readResources(items(1))!;
  expect(listed.get("acme:/machines/{id}/stop")).toEqual({ changes: true, ongoing: [], kept: [] });
  expect(listed.get("acme:/machines/{id}/start")!.ongoing).toHaveLength(1);
  const rate = async (fresh: boolean) =>
    JSON.stringify((await actual.monidResources(fresh))?.get("acme:/machines/{id}/start"));
  reply({ items: items(1) });
  const first = await rate(true);
  expect(await rate(false)).toBe(first);
  reply({ items: items(2) });
  expect(await rate(true)).not.toBe(first);
  // A failed fresh read never falls back to the old rates.
  expect(await actual.monidResources(true)).toBeUndefined();
});

test("incomplete resource prices are not read as free", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/resources")>("../src/lib/resources");
  const endpoints = [{ endpoint: "/inboxes", effects: ["create"] }];
  const pricing = { rent: { amount: 1 }, rateCard: [], firstPeriodChargedAtCreation: true };
  const read = (item: object) => actual.readResources([{ provider: "acme", endpoints, pricing, ...item }]);
  for (const item of [
    { pricing: undefined },
    { pricing: { rent: null } },
    { endpoints: [{ endpoint: "/a" }] },
  ])
    expect(read(item)).toBeUndefined();
  // Rates that cannot be matched to a call must not disappear.
  expect(read({ provider: " " })).toBeUndefined();
  // A price that belongs to no call would be lost. A free resource can have no calls.
  expect(actual.readResources([])).toBeUndefined();
  expect(read({ endpoints: [], pricing: { rent: null, rateCard: [{ label: "uptime" }] } })).toBeUndefined();
  expect(read({ endpoints: [], pricing: { rent: null, rateCard: [] } })).toBeDefined();
  // The same goes if only the call that starts them is missing.
  const release = [{ endpoint: "/inboxes/release", effects: ["delete"] }];
  expect(
    read({ endpoints: release, pricing: { rent: null, rateCard: [{ label: "uptime" }] } }),
  ).toBeUndefined();
  expect(read({ endpoints: release, pricing: { rent: null, rateCard: [] } })).toBeDefined();
  for (const effects of [[], ["other"]])
    expect(read({ endpoints: [{ endpoint: "/inboxes", effects }] })).toBeUndefined();
  expect(read({ endpoints: [{ effects: ["create"] }] })).toBeUndefined();
  const terms = (item: object) => JSON.stringify(read(item)?.get("acme:/inboxes"));
  expect(terms({})).not.toBe(terms({ pricing: { ...pricing, firstPeriodChargedAtCreation: false } }));
  expect(terms({ summary: "Calls cost $0.10." })).not.toBe(terms({ summary: "Calls cost $0.80." }));
});

test("a detailed search reads terms that a treg listing leaves out", async () => {
  const cost = { type: "free", unit: "call", currency: "USD", usd: 0 };
  setAccount(db(), "treg", "mock-provider-test-only", true);
  upsert(db(), [treg({ ...listTool, cost })]);
  fetcher.mockImplementation(async () =>
    Response.json({ endpoint: { ...listTool, cost, overflow_price_usd: 0.01, overflow_via: "other" } }),
  );
  const find = async (details: boolean) =>
    (await search(db(), searchSchema.parse({ query: "acme serp", details }), decisions(db()))).results[0];
  expect(await find(false)).not.toHaveProperty("startingPrice");
  expect(fetcher).not.toHaveBeenCalled();
  expect(await find(true)).toMatchObject({ startingPrice: true });
});

test("a Monid endpoint that returns a file as base64 is not offered", () => {
  const reason = (summary: string) => monid({ ...metered, summary }, true).unsupportedReason;
  expect(reason("Read a finished download as base64. Up to 25 MiB.")).toBe("output");
  expect(reason("Returns the name and contentBase64.")).toBe("output");
  expect(reason("Output is MP3 base64 (audio_base64).")).toBe("output");
  expect(reason("Clean speech from a recording (MP3, base64).")).toBe("output");
  expect(reason("Upload a file, inline (base64) or from a URL.")).toBeUndefined();
});

test("a treg schedule shows its later charges where it is confirmed", () => {
  const note = "Resuming consumes no credits; subsequent ticks are billable.";
  const tool = { ...listTool, cost: { type: "free", usd: 0, unit: "call", currency: "USD", note } };
  const extra = (scope: string) => extraCharges(treg({ ...tool, scope }).limitations);
  expect(extra("own_account").join()).toContain(note);
  expect(extra("any_account")).toEqual([]);
  for (const note of [
    "Updating consumes no credits; later ticks remain billable.",
    "Creating a monitor is free. Its checks (1 credit each) are paid from the watch budget.",
  ])
    expect(
      extraCharges(treg({ ...tool, kind: "action", cost: { ...tool.cost, note } }).limitations),
    ).toHaveLength(1);
});

test("a treg tool that passes on an answer is not a declared read", () => {
  const field = { type: "string", required: false };
  const effect = (body: object) => treg({ ...listTool, input: { bodyType: "json", body } }).effect;
  expect(effect({ cursor: field, answer_to: field, answer: field })).toBe("unknown");
  expect(effect({ cursor: field })).toBe("read");
});

test("a higher amount first reported on the final Monid receipt counts", async () => {
  const price = { type: "PER_CALL", amount: { value: 0.004, currency: "USD" } };
  const contract = { ...metered, price };
  const { runId } = await run(
    monid(contract, true),
    () => reply(contract),
    { id: "u1" },
    () =>
      reply({
        provider: "acme",
        endpoint: metered.endpoint,
        runId: "m1",
        status: "COMPLETED",
        price,
        cost: { value: 0.0090001, currency: "USD" },
        billing: { actualCost: { value: 0.004, currency: "USD" } },
        output: [],
      }),
  );
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, countedUsd: 0.009001 });
  expect(budget(db()).daily.spentUsd).toBe(0.009001);
});

test("an unreadable Monid amount does not hide a readable one", async () => {
  const price = { type: "PER_CALL", amount: { value: 0.004, currency: "USD" } };
  const contract = { ...metered, price };
  const receipt = { provider: "acme", endpoint: metered.endpoint, runId: "m1", price };
  const { runId } = await run(
    monid(contract, true),
    () => reply(contract),
    { id: "u1" },
    () =>
      reply({
        ...receipt,
        status: "RUNNING",
        cost: { value: 0.009, currency: "USD" },
        billing: { actualCost: null },
      }),
  );
  expect(budget(db()).daily.heldUsd).toBe(0.009);
  reply({ ...receipt, status: "COMPLETED", cost: null, output: [] });
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, countedUsd: 0.009 });
});

test("a treg tool that can save or forward its results is not a plain read", () => {
  const effect = (name: string) =>
    treg({
      ...agentTool,
      kind: "data",
      method: "POST",
      id: "acme.people.lookup",
      scope: "any_account",
      input: { bodyType: "json", body: { [name]: { type: "string" } } },
    }).effect;
  for (const name of ["saveToList", "webhookURL", "callback_url", "webhookUrl", "notifyEmail"])
    expect(effect(name)).toBe("unknown");
  expect(effect("hostVideo")).toBe("unknown");
  for (const name of ["store", "callback", "upload_date", "hostname"]) expect(effect(name)).toBe("read");
});

test("a routed tool that forwards its result is not a plain read", () => {
  const effect = (name: string) => {
    const input = { bodyType: "json", body: { [name]: { type: "string" } } };
    return treg({ ...agentTool, kind: "routed", method: "POST", id: "acme.people.lookup", input }).effect;
  };
  expect(effect("callback_url")).toBe("unknown");
  expect(effect("domain")).toBe("read");
});

test("a query that names a callback is not a plain read either", () => {
  const effect = (name: string, note: string) => {
    const input = { queryParams: { [name]: { type: "string", note } } };
    return treg({ ...agentTool, kind: "data", method: ["G", "ET"].join(""), id: "acme.people.lookup", input })
      .effect;
  };
  expect(effect("callback_url", "called when done")).toBe("unknown");
  expect(effect("url", "webhook that receives the result")).toBe("unknown");
  expect(effect("url", "page to read")).toBe("read");
});

test("a task that posts its results back is not a plain read", () => {
  const effect = (name: string) => {
    const items = { type: "object", properties: { keyword: { type: "string" }, [name]: { type: "string" } } };
    const input = { bodyType: "json", body: { type: "array", items } };
    return treg({ ...agentTool, kind: "data", method: "POST", id: "acme.jobs.task-post", input }).effect;
  };
  for (const name of ["postback_url", "pingback_url"]) expect(effect(name)).toBe("unknown");
  expect(effect("language")).toBe("read");
});

test("an input that persists results is not part of a read", () => {
  const effect = (note: string) => {
    const body = { tableId: { type: "string", note } };
    return treg({
      ...agentTool,
      kind: "data",
      method: "POST",
      id: "acme.contacts.enrich",
      input: { bodyType: "json", body },
    }).effect;
  };
  expect(effect("persist results into an Acme Table")).toBe("unknown");
  expect(effect("quality when saving the output image")).toBe("read");
});

test("a treg tool that answers with a redirect is unavailable", () => {
  const reason = (note: string) =>
    treg({ ...agentTool, input: { ...agentTool.input, note } }).unsupportedReason;
  expect(reason("Answers a 302 to the results host, so a client must follow redirects")).toBe("output");
  expect(reason("the trailing slash is required; without it Acme 307-redirects")).toBeUndefined();
});

test("a page tool that encodes PDFs refuses a PDF address before the call", () => {
  const tool = (note: string) =>
    treg({
      ...agentTool,
      kind: "data",
      method: "POST",
      id: "acme.web.scrape",
      input: { bodyType: "json", note, body: { url: { type: "string" }, urls: { type: "array" } } },
    });
  const page = tool("Pass parsers: []; PDF content is then returned as base64.");
  expect(page.supported).toBe(true);
  const check =
    (input: object, entry = page) =>
    () =>
      validate(entry.fields, entry.identity, input as never);
  expect(check({ url: "https://example.com/a" })).not.toThrow();
  for (const input of [
    { url: "https://example.com/a.PDF?x=1" },
    { url: "example.com/a.pdf" },
    { urls: ["https://example.com", "https://example.com/a.pdf#p2"] },
  ])
    expect(check(input)).toThrow("PDF");
  expect(check({ url: "https://example.com/a.pdf" }, tool("Reads PDFs as text."))).not.toThrow();
});

test.each(
  ["TIMED_OUT", "BLOCKED"].flatMap((status) => ["cost", "vendorReportedCost"].map((name) => [status, name])),
)("a %s Monid receipt keeps the amount it reported as %s", async (status, name) => {
  const price = { type: "PER_CALL", amount: { value: 0.004, currency: "USD" } };
  const contract = { ...metered, price };
  const cost = { value: 0.009, currency: "USD" };
  const { runId } = await run(
    monid(contract, true),
    () => reply(contract),
    { id: "u1" },
    () => reply({ provider: "acme", endpoint: metered.endpoint, runId: "m1", price, status, [name]: cost }),
  );
  expect(await getRun(db(), runId)).toMatchObject({ actualUsd: null, countedUsd: 0.009 });
});

test("a change in a definition that is too long to show still changes the terms", () => {
  const digest = (maxItems: number, note = "x".repeat(9000)) =>
    readField("to", { $ref: "#/defs/To" }, "body", true, {
      defs: {
        To: { type: "array", items: { $ref: "#/defs/Person" }, description: note },
        Person: { type: "object", properties: { tags: { type: "array", maxItems } } },
      },
    });
  expect(digest(1).schema).toBeUndefined();
  expect(digest(1).schemaDigest).toBe(digest(1).schemaDigest);
  expect(digest(1).schemaDigest).not.toBe(digest(1000).schemaDigest);
  expect(digest(1, "short")).not.toHaveProperty("schemaDigest");
});

test("a paid overflow price is shown where the call is confirmed", () => {
  const tool = {
    ...agentTool,
    cost: { type: "per_call", usd: 0, currency: "USD" },
    overflow_price_usd: 0.01,
  };
  expect(extraCharges(treg(tool).limitations).join()).toContain("$0.01 / call");
});

test("a Monid endpoint is public only if the catalog lets anyone pay for it", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/resources")>("../src/lib/resources");
  const row = { provider: "acme", endpoint: "/trips/get" };
  const open = async () => (await actual.publicCard("acme", "/trips/get")).open;
  reply({ ...row, supportedX402Networks: ["eip155:8453"] });
  expect(await open()).toBe(true);
  const asked = String(fetcher.mock.calls.at(-1)![0]);
  expect(
    asked.endsWith(
      ["", "public", "v1", "providers", "acme", "endpoints", encodeURIComponent(row.endpoint)].join("/"),
    ),
  ).toBe(true);
  for (const body of [
    { ...row, supportedX402Networks: [] },
    row,
    { ...row, endpoint: "/other", supportedX402Networks: ["eip155:8453"] },
  ]) {
    reply(body);
    expect(await open()).toBe(false);
  }
});

test("a callback that is nested or only named in a note is not part of a read", () => {
  const effect = (custom: object) =>
    treg({
      ...agentTool,
      kind: "data",
      method: "POST",
      id: "acme.bulk.search",
      input: { bodyType: "json", body: { custom: { type: "object", ...custom } } },
    }).effect;
  expect(effect({ note: "{webhookUrlItem, externalIds}: callbacks" })).toBe("unknown");
  expect(effect({ properties: { webhookUrl: { type: "string" } } })).toBe("unknown");
  expect(effect({ note: "{externalIds}" })).toBe("read");
});

test("the default route of a treg tool and all of its billing terms are part of the quote", async () => {
  const base = { ...agentTool, id: "treg.people.find", provider: "treg", kind: "routed", method: "POST" };
  const at = async (variant: string, fee: string) => {
    const note = "x".repeat(700) + fee;
    const endpoint = {
      ...base,
      input: { ...base.input, note },
      route_default: { variant, note: variant + " route" },
    };
    reply({ endpoint, routing: { plan: [], max_cost_usd: 1 } });
    const { entry, pricing } = await inspectTreg(treg(base));
    expect(extraCharges(entry.limitations).join()).toContain(variant + " route");
    expect(entry.startingPrice).toBe(true);
    return quoteOf(entry, pricing);
  };
  const quote = await at("pro", "checks cost $0.01");
  expect(await at("pro", "checks cost $0.01")).toBe(quote);
  expect(await at("flash", "checks cost $0.01")).not.toBe(quote);
  expect(await at("pro", "checks cost $0.02")).not.toBe(quote);
});

test("a Monid receipt keeps the reference to what the call started", async () => {
  const price = { type: "PER_CALL", amount: { value: 0, currency: "USD" } };
  const contract = { ...metered, price };
  const resource = {
    action: "PROVISIONED",
    resourceId: "01TESTRESOURCE",
    resourceType: "browser_session",
    identifier: "test-session-1",
  };
  const start = (id: string, resources: unknown) =>
    run(
      monid(contract, true),
      () => reply(contract),
      { id },
      () =>
        reply({
          provider: "acme",
          endpoint: metered.endpoint,
          runId: id,
          price,
          status: "COMPLETED",
          cost: { value: 0, currency: "USD" },
          output: { sessionId: "test-session-1", state: "open" },
          resources,
        }),
    );
  const { runId } = await start("u1", [resource]);
  expect(JSON.stringify(await getRun(db(), runId))).toContain('"identifier":"test-session-1"');
  // The general redaction stays.
  expect(JSON.stringify(await getRun(db(), runId))).toContain('"sessionId":"[redacted]"');
});

test("a default that is too long to show still changes the terms", () => {
  const digest = (value: string) => readField("message", { type: "string", default: value }, "body", false);
  const long = "x".repeat(3000);
  expect(digest(long)).not.toHaveProperty("default");
  expect(digest(long).schemaDigest).not.toBe(digest(long + "y").schemaDigest);
  expect(digest("short")).not.toHaveProperty("schemaDigest");
});

test("exclusive bounds apply to numbers that are not integers", () => {
  const spec = { type: "number", exclusiveMinimum: 1, exclusiveMaximum: 10 };
  const fields = [readField("guidance_scale", spec, "body", true)];
  const check = (guidance_scale: number) => () => validate(fields, undefined, { guidance_scale });
  for (const value of [0, 1, 10, 11]) expect(check(value)).toThrow(/guidance_scale/);
  for (const value of [1.5, 9.99]) expect(check(value)).not.toThrow();
});

test("a treg price that is settled later says so where the call is confirmed", () => {
  const priced = (cost: object) => {
    const entry = treg({
      ...agentTool,
      cost: { type: "per_success", unit: "call", currency: "USD", ...cost },
    });
    return { from: entry.startingPrice, notes: extraCharges(entry.limitations) };
  };
  const differs = "The final cost can differ from the price shown";
  // Usage can also cost less, so the price shown is no minimum.
  const call = priced({ value: 0.12, usd: 0.12, worst_case: 0.6, settle: "usage", note: "$0.12 a minute." });
  expect(call).toEqual({ from: undefined, notes: [differs + ", up to $0.6. $0.12 a minute."] });
  // The published maximum can be in credits.
  expect(priced({ value: 5, usd: 0.05, currency: "credit", worst_case: 15 })).toEqual({
    from: true,
    notes: [differs + ", up to $0.15."],
  });
  // A fallback says nothing about these inputs.
  const table = { usd: 3.21, usd_min: 0.004, fallback: { value: 3.21 }, settle: "usage" };
  expect(priced(table).notes).toEqual([differs + "."]);
  expect(priced({ value: 0.1, usd: 0.1, settle: "usage" })).toEqual({
    from: undefined,
    notes: [differs + "."],
  });
  expect(priced({ value: 3, usd: 0.15, worst_case: 3 })).toEqual({ from: undefined, notes: [] });
  // Pages, segments and options that add to a base price.
  const pages = "3 base, for one page. Each page past the first adds 2, so 21 is the ceiling.";
  expect(priced({ value: 3, usd: 0.0012, currency: "credit", note: pages })).toEqual({
    from: true,
    notes: ["The platform says this about the price: " + pages],
  });
});

test("ongoing storage and hourly charges of a treg tool are shown at confirmation", () => {
  const notes = (note: string, kind = "action") =>
    extraCharges(
      treg({
        ...agentTool,
        kind,
        method: "POST",
        cost: { type: "per_success", currency: "USD", usd: 0, note },
      }).limitations,
    );
  // Resuming and pausing a sandbox.
  expect(notes("Your account pays the storage used while it was paused, then its hourly rate.")).toHaveLength(
    1,
  );
  expect(notes("Your account pays storage while it is paused.")).toHaveLength(1);
  expect(notes("no per-call charge; billed against the API's daily quota")).toEqual([]);
});

test("a cost note is shown at confirmation when the price can vary or is unknown", () => {
  const notes = (cost: object) =>
    extraCharges(
      treg({
        ...agentTool,
        kind: "data",
        method: "POST",
        cost: { type: "per_call", currency: "USD", ...cost },
      }).limitations,
    );
  const retry = "A failed attempt retries on the next, up to $0.036.";
  expect(notes({ usd: 0.0012, note: retry })).toEqual(["The platform says this about the price: " + retry]);
  expect(notes({ usd: 0.006, note: "A floor: every call pays for tokens with no cap." })).toHaveLength(1);
  expect(notes({ usd: 0.01, reported_charge: { path: "cost" }, note: "The answer states it." })).toHaveLength(
    1,
  );
  expect(notes({ usd: null, note: "Set by the provider." })).toHaveLength(1);
  // Other prices for other inputs.
  expect(notes({ usd: 0.015, display: { variable: true }, note: "$0.2 with a link." })).toHaveLength(1);
  expect(
    notes({ usd: 0.0995, usd_min: 0.095, fallback: { value: 0.0995 }, note: "Hosting is extra." }),
  ).toHaveLength(1);
  const credits = { usd: 0.0015, value: 1.5, currency: "credit" };
  expect(notes({ ...credits, note: "1.5 credits per answer, 3 when a catch-all is resolved." })).toHaveLength(
    1,
  );
  expect(notes({ ...credits, note: "1.5 credits per answer; a 404 when nothing is found is free." })).toEqual(
    [],
  );
  expect(notes({ usd: 0.01, note: "One credit per call." })).toEqual([]);
  expect(notes({ type: "free", usd: 0, note: "Free, plus nothing else." })).toEqual([]);
});

test("a treg tool with an upload address needs a file", () => {
  const reason = (...path: string[]) =>
    treg({ ...agentTool, path: ["", ...path].join("/") }).unsupportedReason;
  expect(reason("upload", "v3", "captions")).toBe("files");
  expect(reason("upload-from-url")).toBeUndefined();
});

test("a treg tool that downloads a file itself is unavailable", () => {
  const reason = (summary: string) => treg({ ...agentTool, summary }).unsupportedReason;
  expect(reason("captions.download — Downloads a caption track.")).toBe("output");
  expect(reason("Download DM Media")).toBe("output");
  expect(reason("Download the PNG of an earlier screenshot")).toBe("output");
  expect(reason("Retrieve the JPEG screenshot captured for one step of a run.")).toBe("output");
  expect(reason("Retrieve a link to the PNG screenshot")).toBeUndefined();
  expect(reason("Capture a public page as a PNG")).toBeUndefined();
  expect(reason("Download bulk enrichment results as JSON or CSV")).toBeUndefined();
  expect(reason("Download a video as a temporary URL")).toBeUndefined();
});

test("a fal model that can run remote tools is not a plain read", async () => {
  const effect = async (tools: object) => {
    const id = "acme/voice";
    const ref = (name: string) => ({ $ref: ["#", "components", "schemas", name].join("/") });
    const schemas = {
      In: { type: "object", properties: { prompt: { type: "string" }, tools: ref("Tools") } },
      Tools: { type: "object", properties: tools },
    };
    const post = { requestBody: { content: { "application/json": { schema: ref("In") } } } };
    const raw = {
      endpoint_id: id,
      metadata: { display_name: "Voice", category: "speech-to-speech", status: "active" },
      openapi: { paths: { ["/" + id]: { post } }, components: { schemas } },
    };
    reply({ models: [raw] });
    return (await inspectFal(fal(raw))).entry.effect;
  };
  expect(await effect({ mcp_servers: { type: "array" } })).toBe("unknown");
  expect(await effect({ web_search: { type: "boolean" } })).toBe("read");
});

// Drizzle applies every migration that is dated after the last one it applied.
test.each([
  ["the published version", "0010_monid_workspace_failures", []],
  ["#49", "0011_late_requests", []],
  ["an early build of 0.3.0", "0015_display_balances", ["0011_late_requests"]],
])("an upgrade from %s keeps the data and ends with the same tables", (_, last, missing) => {
  const tables = (db: typeof sqlite.sqlite) =>
    (
      db.prepare("select name from sqlite_master where type in ('table', 'index') order by name").all() as {
        name: string;
      }[]
    )
      .filter(({ name }) => !name.startsWith("api_hub__search_"))
      .map(({ name }) => [
        name,
        (
          db.prepare("select name, type, dflt_value, pk from pragma_table_info(?)").all(name) as {
            name: string;
          }[]
        )
          .map((column) => JSON.stringify(column))
          .sort(),
      ]);
  const all = journal();
  const from = all.find(({ tag }) => tag === last)!.when;
  const old = testDb(":memory:", false);
  try {
    for (const { tag, when } of all)
      if (when <= from && !missing.includes(tag)) applyMigration(old.sqlite, tag);
    const accounts = ["api", "hub", "", "accounts"].join("_");
    old.sqlite.exec(
      `insert into ${accounts}(gateway, encrypted, revision, enabled) values('treg', 'sealed', 'r1', 0)`,
    );
    // #49 already records the last change of a connection.
    if (last === "0011_late_requests") old.sqlite.exec(`update ${accounts} set change = 'seen'`);
    for (const { tag, when } of all) if (when > from) applyMigration(old.sqlite, tag);
    expect(tables(old.sqlite)).toEqual(tables(sqlite.sqlite));
    expect({ ...old.sqlite.prepare(`select * from ${accounts}`).get() }).toEqual({
      gateway: "treg",
      encrypted: "sealed",
      revision: "r1",
      enabled: 0,
      // A request from before the upgrade must not match any more.
      change: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  } finally {
    old.close();
  }
});

test("a tool that appends to an existing one is not a plain read", () => {
  const effect = (summary: string, note = "") =>
    treg({
      ...agentTool,
      kind: "data",
      method: "POST",
      id: "acme.segment.mark_domains",
      summary,
      input: { bodyType: "json", note, body: { domains: { type: "array" } } },
    }).effect;
  expect(effect("Appends domains to the positive or negative set")).toBe("unknown");
  expect(effect("Mark domains", "Adds them to an existing segmentation")).toBe("unknown");
  expect(effect("Find similar domains", "true adds the questions")).toBe("read");
});

test("a rate for thousands of units is not counted as the cost of one request", async () => {
  const cost = { type: "per_result", unit: "character", currency: "USD", usd: 0.0001, per: 10000 };
  const tool = { ...listTool, cost: { ...cost, display_usd: 1, display_unit: "10000 characters" } };
  const entry = treg(tool);
  expect(entry).toMatchObject({ priceUsd: 1, unit: "10000 characters" });
  const { runId } = await run(
    entry,
    () => reply({ endpoint: tool }),
    { keyword: "audi" },
    () => reply({ ok: true }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "0" } }),
  );
  expect(await getRun(db(), runId)).toMatchObject({ estimateUsd: null, actualUsd: null, countedUsd: 0 });
  expect(["10,000 characters", "1M UTF-8 bytes", "1,000 records"].every(quotesBulk)).toBe(true);
  expect(["call", "10 results", "started 10 emails"].some(quotesBulk)).toBe(false);
  // A started block is the least that one request costs, however large it is.
  const block = { type: "per_result", unit: "character", currency: "USD", usd: 0.00000012, per: 10000 };
  const started = treg({
    ...listTool,
    cost: { ...block, note: "One credit per started 10,000 characters." },
  });
  expect(started).toMatchObject({ priceUsd: 0.0012, unit: "started 10,000 characters" });
  expect(quotesBulk(started.unit)).toBe(false);
});

test("a flat fee per call is shown beside the rate", () => {
  const notes = (cost: object) =>
    extraCharges(treg({ ...agentTool, cost: { type: "per_result", unit: "result", ...cost } }).limitations);
  const note = "Each call also costs a flat fee: $0.004";
  expect(notes({ value: 0.008, usd: 0.008, call_fee: 0.004, currency: "USD" })).toEqual([note]);
  expect(notes({ value: 2, usd: 0.02, call_fee: 0.4, currency: "credit" })).toEqual([note]);
  expect(notes({ value: 2, usd: 0.02, call_fee: 0, currency: "credit" })).toEqual([]);
});

test("a price per call that already holds the flat fee says so", () => {
  const cost = { type: "per_result", unit: "row", currency: "USD", per: 1, value: 0.000036, usd: 0.000036 };
  const display = { display_usd: 0.0276, display_unit: "call", display_suffix: "+" };
  const entry = treg({ ...agentTool, cost: { ...cost, ...display, call_fee: 0.024 } });
  expect(entry).toMatchObject({ priceUsd: 0.0276, unit: "call" });
  expect(entry).not.toHaveProperty("startingPrice");
  expect(extraCharges(entry.limitations)).toEqual([
    "The price shown is an estimate that already includes a flat fee: $0.024",
  ]);
});

test("streams that never end and two-step purchases are unavailable", () => {
  const reason = (path: string[], note = "") =>
    treg({ ...agentTool, path: ["", ...path].join("/"), input: { ...agentTool.input, note } })
      .unsupportedReason;
  expect(reason(["tweets", "search", "stream"])).toBe("output");
  expect(reason(["tweets", "firehose", "stream", "lang", "en"])).toBe("output");
  expect(reason(["tweets", "search", "stream", "rules"])).toBeUndefined();
  expect(reason(["customers", "ads:searchStream"])).toBeUndefined();
  expect(reason(["purchase"], "Without it, answers 409 with requiresConfirmation")).toBe("output");
  expect(reason(["purchase"], "A finished job answers 409")).toBeUndefined();
});

test("a free launch of a paid job has no price and says so", () => {
  const note = "starting a run costs nothing; the run itself bills per result";
  const job = treg({
    ...agentTool,
    cost: { type: "free", usd: 0, value: 0, currency: "USD", unit: "call", note },
  });
  expect(job.priceUsd).toBeNull();
  expect(extraCharges(job.limitations)).toEqual(["The platform says this about the price: " + note]);
  const status = { type: "free", usd: 0, currency: "USD", unit: "call", note: "Polling is not billed." };
  expect(treg({ ...agentTool, cost: status }).priceUsd).toBe(0);
});

test("a body that only the note describes is supplied as a whole", async () => {
  const input = { bodyType: "json", note: "the whole request body IS the actor's input object" };
  const tool = { ...listTool, input };
  const entry = treg(tool);
  expect(entry).toMatchObject({ supported: true, fields: [{ name: "body", whole: true, required: true }] });
  const body = { search: "phone case", limit: 1 };
  await run(
    entry,
    () => reply({ endpoint: tool }),
    { body },
    () => reply({ ok: true }, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().body).toEqual(body);
});

test("an input that raises the price is named at confirmation", () => {
  const priced = (note: string) => {
    const input = { bodyType: "json", body: { state: { type: "string", note } } };
    const cost = { type: "per_success", unit: "call", currency: "USD", usd: 0.0016 };
    const entry = treg({ ...listTool, input, cost });
    return { from: entry.startingPrice, notes: extraCharges(entry.limitations) };
  };
  expect(priced("US state code; adds 2 credits")).toEqual({
    from: true,
    notes: ["The platform says this input changes the price: state (US state code; adds 2 credits)"],
  });
  // Another rate is no surcharge, and it can be lower.
  expect(priced("job-wide; 100 credits per record instead of 25")).toMatchObject({
    from: undefined,
    notes: [expect.any(String)],
  });
  expect(priced("US state code; no extra credits")).toEqual({ from: undefined, notes: [] });
});

test("a published maximum does not turn into a minimum", () => {
  const body = { hostVideo: { type: "boolean", note: "Adds $0.0045 to the charge." } };
  const cost = {
    type: "per_call",
    unit: "call",
    currency: "USD",
    usd: 0.0995,
    usd_min: 0.095,
    fallback: { value: 0.0995 },
  };
  const display = { display: { maximum: true }, display_usd: 0.095, display_unit: "call" };
  const entry = treg({ ...listTool, input: { bodyType: "json", body }, cost: { ...cost, ...display } });
  expect(entry.priceUsd).toBe(0.095);
  expect(entry).not.toHaveProperty("startingPrice");
  expect(extraCharges(entry.limitations).join()).toContain("hostVideo");
});

test("inputs that only a note describes make a tool unavailable", () => {
  const reason = (note: string) => treg({ ...listTool, path: "", input: { note } }).unsupportedReason;
  expect(reason("Send the target URL that receives opt-outs")).toBe("inputs");
  expect(reason("no parameters; destructive")).toBeUndefined();
});

test("an input that resumes paid checks is named at confirmation", () => {
  const body = { paused: { type: "boolean", note: "false resumes the checks, paid from the budget" } };
  const cost = { type: "free", usd: 0, currency: "USD", unit: "call" };
  const entry = treg({ ...agentTool, input: { bodyType: "json", body }, cost });
  expect(extraCharges(entry.limitations).join()).toContain("paused");
});

test("a fee inside a per-call display price is not added again", () => {
  const cost = {
    type: "per_success",
    unit: "call",
    currency: "USD",
    value: 0.0006,
    usd: 0.0006,
    call_fee: 0.0006,
  };
  const notes = (display: object) =>
    extraCharges(treg({ ...agentTool, cost: { ...cost, ...display } }).limitations);
  expect(notes({ display_usd: 0.0012, display_unit: "call" })).toEqual([
    "The price shown is an estimate that already includes a flat fee: $0.0006",
  ]);
  expect(notes({ display_usd: 0.0006, display_unit: "call" })).toEqual([
    "Each call also costs a flat fee: $0.0006",
  ]);
});

test("result formats that cannot be read back are not offered", () => {
  const field = (spec: object) =>
    treg({ ...agentTool, input: { queryParams: { format: { type: "string", ...spec } } } }).fields.find(
      (f) => f.name === "format",
    )!;
  const listed = field({ note: "json (default) | jsonl | csv | xlsx | xml | rss" });
  expect(listed.enum).toEqual(["json", "jsonl", "csv"]);
  expect(() => validate([listed], undefined, { format: "xml" })).toThrow(/format/);
  expect(() => validate([listed], undefined, {})).not.toThrow();
  expect(field({ enum: ["csv", "xlsx"], default: "xlsx" })).toMatchObject({ enum: ["csv"], required: true });
  const linked = treg({
    ...agentTool,
    summary: "Get a signed link to the finished file",
    input: { queryParams: { format: { type: "string", enum: ["csv", "xlsx"] } } },
  });
  expect(linked.fields[0]!.enum).toEqual(["csv", "xlsx"]);
  const only = (summary: string) =>
    treg({
      ...agentTool,
      summary,
      input: { queryParams: { format: { type: "string", enum: ["xlsx", "pdf"] } } },
    }).unsupportedReason;
  expect(only("Export the report")).toBe("output");
  expect(only("Get a link to the report")).toBeUndefined();
  expect(field({ enum: ["png", "jpeg"] }).enum).toEqual(["png", "jpeg"]);
  expect(field({ note: "json (default) | csv" })).not.toHaveProperty("enum");
});

test("inputs for one way of connecting an account are alternatives", () => {
  const only = (method: string) => ({ type: "string", required: true, authorization_methods: [method] });
  const input = {
    pathParams: { ig_user_id: only("instagram-login"), page_id: only("facebook-page") },
    queryParams: { platform: only("facebook-page"), limit: { type: "integer", required: true } },
  };
  const { fields, identity } = treg({ ...agentTool, input });
  const check = (values: Input) => () => validate(fields, identity, values);
  expect(identity).toEqual(["ig_user_id", ["page_id", "platform"]]);
  expect(check({ limit: 1, ig_user_id: "1" })).not.toThrow();
  expect(check({ limit: 1, page_id: "2", platform: "instagram" })).not.toThrow();
  expect(check({ limit: 1, page_id: "2" })).toThrow(/Provide one of/);
  expect(check({ ig_user_id: "1" })).toThrow(/limit/);
  // With only one way, its inputs are simply required.
  const single = treg({ ...agentTool, input: { queryParams: { platform: only("facebook-page") } } });
  expect(single.identity).toBeUndefined();
  expect(single.fields[0]!.required).toBe(true);
});

test("the range of a price table is shown at confirmation", () => {
  const range = (cost: object) =>
    extraCharges(treg({ ...agentTool, cost: { type: "per_success", unit: "call", ...cost } }).limitations)
      .filter((note) => note.startsWith("The inputs set the price: "))
      .map((note) => note.slice(26));
  const usd = { currency: "USD", usd: 2.4, usd_min: 0.005, fallback: { value: 2.4 } };
  expect(range({ ...usd, table: [{ value: 0.005 }, { value: 0.3 }, { value: 2.4 }] })).toEqual([
    "$0.005 – $2.4",
  ]);
  const seconds = [
    { value: 0.05, times: "body.duration" },
    { value: 0.2, times: "body.duration" },
    { value: 3 },
  ];
  expect(range({ ...usd, table: seconds })).toEqual(["$0.05 – $0.2 × duration, $3"]);
  const credits = { currency: "credit", usd: 0.05, usd_min: 0.025, fallback: { value: 2 } };
  expect(range({ ...credits, table: [{ value: 1 }, { value: 2 }] })).toEqual(["$0.025 – $0.05"]);
  expect(range({ ...credits, table: [{ value: 2 }] })).toEqual([]);
});

test("a list body keeps the price notes of its items", () => {
  const note =
    "<p><em>parsing depth</em><p>max value: <code>200</code></p><br><strong>Your account will be billed per each SERP containing up to 10 results;</strong><p>Setting depth above 10 may result in additional charges";
  const body = { keyword: { type: "string", required: true }, depth: { type: "integer", note } };
  const tool = { ...listTool, input: { bodyType: "json", body }, test_request: { body: [{ keyword: "a" }] } };
  const entry = treg(tool);
  expect(entry.fields).toMatchObject([{ name: "body", whole: true }]);
  const [said, ...others] = extraCharges(entry.limitations);
  expect(others).toEqual([]);
  expect(said).toContain("depth (");
  expect(said).toContain("billed per each SERP");
  expect(said).not.toContain("<");
});

test("plan-dependent rates and extra events are shown at confirmation", () => {
  const cost = { type: "per_result", unit: "ad", currency: "USD", value: 0.005, usd: 0.005 };
  const note = "pay-per-event, TIERED by the caller's plan: FREE 0.0058, BRONZE 0.005.";
  const body = {
    enrich: { type: "boolean", note: "true follows pages and bills an extra enrichment event per ad" },
  };
  const entry = treg({ ...listTool, input: { bodyType: "json", body }, cost: { ...cost, note } });
  expect(extraCharges(entry.limitations)).toEqual([
    "The platform says this about the price: " + note,
    "The platform says this input changes the price: enrich (true follows pages and bills an extra enrichment event per ad)",
  ]);
});

test("a JSONP selector is not offered", () => {
  const input = {
    queryParams: {
      url: { type: "string", required: true },
      callback: { type: "string", note: "JSONP callback for cross-domain AJAX" },
    },
  };
  expect(treg({ ...agentTool, input }).fields.map((f) => f.name)).toEqual(["url"]);
});

test("an explicit null is sent, and is not the same as no value", async () => {
  const relevant = { type: "boolean", anyOf: [{ type: "boolean" }, { type: "null" }], required: true };
  const tool = { ...listTool, input: { bodyType: "json", body: { relevant, plain: { type: "string" } } } };
  const entry = treg(tool);
  expect(entry.fields).toMatchObject([
    { name: "relevant", type: "boolean", nullable: true },
    { name: "plain" },
  ]);
  const check = (input: Input) => () => validate(entry.fields, undefined, input);
  expect(check({})).toThrow(/relevant/);
  expect(check({ relevant: true, plain: null })).toThrow(/plain/);
  await run(
    entry,
    () => reply({ endpoint: tool }),
    { relevant: null },
    () => reply({ ok: true }, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().body).toEqual({ relevant: null });
  // In an address, null would be sent as the word.
  expect(readField("a", { type: ["string", "null"] }, "query", false)).not.toHaveProperty("nullable");
  const behind = (x: object) => readField("a", { $ref: "#/x" }, "body", false, { x }).nullable;
  const list = [{ type: "array", items: { type: "string" } }, { type: "null" }];
  for (const x of [{ type: ["string", "null"] }, { anyOf: list }, { oneOf: list }])
    expect(behind(x)).toBe(true);
  expect(behind({ type: "array" })).toBeUndefined();
  expect(behind({ $ref: "#/x" })).toBeUndefined();
});

test("a creation that is named only in a header keeps that name", async () => {
  const note = "Success is HTTP 201 with the post URN in the x-restli-id response header, not in the body.";
  const tool = { ...listTool, input: { ...listTool.input, note } };
  const publish = (id: string, headers: Record<string, string>) =>
    run(
      treg(tool),
      () => reply({ endpoint: tool }),
      { keyword: id },
      () =>
        fetcher.mockResolvedValueOnce(
          new Response(null, { status: 201, headers: { "X-Treg-Call-Id": id, ...headers } }),
        ),
    );
  expect(await publish("c1", { "x-restli-id": "urn:li:share:1" })).toMatchObject({
    status: "ok",
    data: { "x-restli-id": "urn:li:share:1" },
  });
});

test("a purchase is estimated from the requested quantity", async () => {
  const cost = { type: "per_result", unit: "credit", currency: "credit", value: 1, usd: 0.001, per: 1 };
  const tool = {
    ...listTool,
    kind: "action",
    input: {
      bodyType: "json",
      body: { credits: { type: "integer", required: true }, ref: { type: "string" } },
    },
    cost: { ...cost, reserve: { rows: { param: "body.credits" } } },
  };
  const entry = treg(tool);
  expect(entry).toMatchObject({ priceUsd: 0.001, purchase: { usd: 0.001, field: "credits" } });
  setAccount(db(), "treg", "mock-provider-test-only", true);
  upsert(db(), [entry]);
  reply({ endpoint: tool });
  const args = { routeId: entry.routeId, input: { credits: 100000 }, requestId: "buy", dryRun: false };
  const { runId } = await call(db(), args, "ui");
  const [pending] = history(db()).pending;
  expect(approvalPrice(pending!, (_, en) => en)).toBe("Est. $100.00 ($1.00 / 1K credit)");
  reply({ endpoint: tool });
  reply({ added: true }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Cost-Micro": "0" } });
  await resolveApproval(db(), runId, true);
  expect(await getRun(db(), runId)).toMatchObject({ estimateUsd: 100, actualUsd: null, countedUsd: 100 });
  // Without a declared quantity, the only required number is it. Otherwise the total is unknown.
  const plain = treg({ ...tool, cost });
  expect(purchaseTotal(plain, { credits: 5 })).toBe(0.005);
  const vague = treg({ ...tool, cost, input: { bodyType: "json", body: { ref: { type: "string" } } } });
  expect(purchaseTotal(vague, { ref: "a" })).toBeNull();
  expect(purchaseTotal(treg({ ...tool, kind: "data" }), { credits: 5 })).toBeUndefined();
  // Here the number is a new total, and only the added part is charged.
  for (const extra of [{ display: { maximum: true } }, { reported_charge: { path: "added" } }])
    expect(treg({ ...tool, cost: { ...tool.cost, ...extra } })).not.toHaveProperty("purchase");
});

test.each([
  // The provider started no job, so the first answer is the final one.
  ["succeeded", { "X-Treg-Cost-Micro": "26000" }, { status: "ok", actualUsd: 0.026, data: { id: "x" } }],
  ["failed", { "X-Treg-Reserved-Micro": "100000" }, { status: "failed", actualUsd: 0 }],
  // Nothing can be polled, and nobody knows what happened.
  ["error", { "X-Treg-Reserved-Micro": "100000" }, { status: "unknown", actualUsd: null }],
  ["pending", { "X-Treg-Reserved-Micro": "100000" }, { status: "pending", actualUsd: null }],
])("a treg task whose first answer is %s is recorded as such", async (state, headers, expected) => {
  const result = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => {
      fetcher.mockResolvedValueOnce(
        new Response('{ "id":  "x" }', {
          headers: {
            "Content-Type": "application/json",
            "X-Treg-Call-Id": "c1",
            "X-Treg-Async": "{}",
            ...headers,
          },
        }),
      );
      reply({ call_id: "c1", state, billed: state === "failed" ? false : null });
    },
  );
  expect(result).toMatchObject(expected);
  // The answer is sent back byte for byte, or treg would refuse to read it.
  const [url, init] = fetcher.mock.calls.at(-1)!;
  expect(String(url).split("/").slice(-2)).toEqual(["tasks", "c1"]);
  expect(init).toMatchObject({ method: "POST", body: '{ "id":  "x" }' });
});

test.each([
  [false, 0],
  [null, 0],
  [true, null],
])("a failed treg task with billed %s counts accordingly", async (billed, actualUsd) => {
  const headers = { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}", "X-Treg-Reserved-Micro": "100000" };
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => {
      reply({ id: "x" }, { headers });
      reply({ call_id: "c1", state: "pending" });
    },
  );
  reply({ call_id: "c1", state: "failed", billed });
  sqlite.sqlite.exec("update api_hub__runs set poll_until = 0");
  expect(await getRun(db(), runId)).toMatchObject({ status: "failed", actualUsd });
});

test("a treg task that can never be polled stops being pending", async () => {
  const headers = { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}", "X-Treg-Reserved-Micro": "100000" };
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => reply({ id: "x" }, { headers }),
  );
  const check = async (body: object, status: number) => {
    reply(body, { status });
    sqlite.sqlite.exec("update api_hub__runs set poll_until = 0");
    return getRun(db(), runId).catch(() => getRun(db(), runId));
  };
  // Any other refusal can pass.
  expect(await check({ error: "busy" }, 409)).toMatchObject({ status: "pending" });
  expect(await check({ error: "task_not_pollable" }, 409)).toMatchObject({
    status: "unknown",
    actualUsd: null,
    countedUsd: 0.1,
  });
});

test("a long polling delay from treg is kept", async () => {
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => reply({ id: "x" }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Async": '{"interval":7200}' } }),
  );
  const [row] = sqlite.sqlite
    .prepare("select poll_until - submitted as wait from api_hub__runs where id = ?")
    .all(runId);
  expect(Number((row as { wait: number }).wait)).toBeGreaterThanOrEqual(7200 * 1000);
});

test("fields that belong inside a declared object are sent inside it", async () => {
  const body = {
    method: { type: "string", required: true },
    params: { type: "object", required: true, note: "see the fields below" },
    "params.domains": { type: "array", required: true, example: ["a.com"] },
    "params.size": { type: "integer", note: "COST DIAL - rows per page" },
    "loose.name": { type: "string" },
  };
  const tool = { ...listTool, input: { bodyType: "json", body } };
  const entry = treg(tool);
  expect(entry.fields.map((f) => f.name)).toEqual(["method", "params", "loose.name"]);
  expect(entry.fields[1]).toMatchObject({
    type: "json",
    required: true,
    example: { domains: ["a.com"] },
    schema: { properties: { domains: { type: "array" }, size: { type: "integer" } } },
  });
  // What the fields say about the price is still shown.
  expect(extraCharges(entry.limitations).join()).toContain("params.size");
  const input = { method: "info", params: { domains: ["a.com"], size: 5 } };
  await run(
    entry,
    () => reply({ endpoint: tool }),
    input,
    () => reply({ ok: true }, { headers: { "X-Treg-Call-Id": "c1" } }),
  );
  expect(sent().body).toEqual(input);
});

test("paid checks stay counted when a failed treg task is refunded", async () => {
  const headers = { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}", "X-Treg-Reserved-Micro": "100000" };
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => {
      reply({ id: "x" }, { headers });
      reply({ call_id: "c1", state: "pending" });
    },
  );
  const check = (body: object) => {
    reply({ call_id: "c1", ...body });
    sqlite.sqlite.exec("update api_hub__runs set poll_until = 0");
    return getRun(db(), runId);
  };
  expect(await check({ state: "pending", response: { cost_micro: 2000 } })).toMatchObject({
    countedUsd: 0.102,
  });
  expect(budget(db()).daily.heldUsd).toBe(0.102);
  // Checks of this job cost money, so they stop while spending is paused or a limit is reached.
  const policy = budget(db()).policy;
  const use = (change: object) =>
    sqlite.sqlite
      .prepare("insert or replace into api_hub__settings(id, policy) values(1, ?)")
      .run(JSON.stringify({ ...policy, ...change }));
  for (const change of [{ paused: true }, { dailyUsd: 0 }]) {
    use(change);
    sqlite.sqlite.exec("update api_hub__runs set poll_until = 0");
    const before = fetcher.mock.calls.length;
    expect(await getRun(db(), runId)).toMatchObject({ status: "pending" });
    expect(fetcher.mock.calls.length).toBe(before);
  }
  use({});
  expect(await check({ state: "failed", billed: false, response: { cost_micro: 500 } })).toMatchObject({
    status: "failed",
    actualUsd: 0.0025,
  });
  expect(budget(db()).daily).toMatchObject({ heldUsd: 0, spentUsd: 0.0025 });
});

test("a large task result is read, and one that is too large ends the checks", async () => {
  const headers = { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}", "X-Treg-Reserved-Micro": "100000" };
  const finished = async (size: number) => {
    const { runId } = await run(
      treg(listTool),
      () => reply({ endpoint: listTool }),
      { keyword: "audi" },
      () => {
        reply({ id: "x" }, { headers });
        reply({ call_id: "c1", state: "pending" });
      },
    );
    const result = "x".repeat(size);
    reply({ call_id: "c1", state: "succeeded", result, result_text: result, response: { body: result } });
    sqlite.sqlite.exec("update api_hub__runs set poll_until = 0");
    const seen = await getRun(db(), runId);
    sqlite.sqlite.exec("delete from api_hub__runs");
    return seen;
  };
  expect(await finished(1500000)).toMatchObject({ status: "ok", data: { truncated: true } });
  expect(await finished(9000000)).toMatchObject({ status: "unknown", remoteId: "c1", countedUsd: 0.1 });
});

test("the delay from reading a first treg answer is used before the first check", async () => {
  const { runId } = await run(
    treg(listTool),
    () => reply({ endpoint: listTool }),
    { keyword: "audi" },
    () => {
      reply({ id: "x" }, { headers: { "X-Treg-Call-Id": "c1", "X-Treg-Async": "{}" } });
      reply({ call_id: "c1", state: "pending", retry_after: 60 });
    },
  );
  const row = sqlite.sqlite.prepare("select poll_until - submitted as wait from api_hub__runs where id = ?");
  expect(Number((row.all(runId)[0] as { wait: number }).wait)).toBeGreaterThanOrEqual(60000);
});
