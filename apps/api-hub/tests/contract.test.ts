import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyMigration, testDb } from "./sqlite";
import { setAccount } from "../src/lib/accounts";
import { budget, decisions } from "../src/lib/budget";
import { search, searchSchema, upsert } from "../src/lib/catalog";
import { objectFields, readField, validate } from "../src/lib/contract";
import { fal } from "../src/lib/fal";
import { monid } from "../src/lib/monid";
import { call, getRun, resolveApproval } from "../src/lib/runs";
import { treg } from "../src/lib/treg";
import type { Endpoint, Input } from "../src/lib/types";
import { endpoints, sync } from "../src/db/schema";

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
  reply({ call_id: "c1", state: "pending" });
  expect((await getRun(db(), runId)).status).toBe("pending");
  expect(sent().url.pathname).toBe("/tasks/c1");
  reply({ call_id: "other", state: "succeeded" });
  await expect(getRun(db(), runId)).rejects.toThrow(/identity/);
  reply({ call_id: "c1", state: "error", error: { retryable: true } });
  expect((await getRun(db(), runId)).status).toBe("pending");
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
  const effect = (kind: string, method: string) => treg({ ...agentTool, kind, method }).effect;
  expect(effect("data", "POST")).toBe("read");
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
    { url: "x", extra: { nested: ["api_key=abc"] } },
    { url: "x", other: 1 },
  ] as Input[])
    expect(check(input)).toThrow();
});

test("search lists live inputs without nested shapes and skips them on request", async () => {
  setAccount(db(), "monid", "mock-provider-test-only", true);
  upsert(db(), [monid(metered)]);
  const find = (details: boolean) =>
    search(db(), searchSchema.parse({ query: "acme users", details }), decisions(db()));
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
  applyMigration(sqlite.sqlite, "0011_generic_contracts");
  const rows = db().select().from(endpoints).all();
  expect(rows.map((r) => r.entry.supported)).toEqual([true, false]);
  expect(db().select().from(sync).get()).toMatchObject({ updated: null, checkpoint: null, cursor: null });
});
