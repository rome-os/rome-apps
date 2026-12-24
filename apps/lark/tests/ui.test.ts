import { afterEach, expect, it, vi } from "vitest";
import { createElement, useEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { InfiniteQueryObserver, QueryClient, QueryClientProvider, useInfiniteQuery } from "@tanstack/react-query";
import { ConnectionInspector } from "../src/web/connection-inspector.js";
import { useManagedConnections } from "../src/web/managed-connections.js";
import { formatError } from "../src/web/i18n.js";
import {
  createSubmissionGate,
  createWriteIntentStore,
  writeResult,
} from "../src/web/write-result.js";
import { ApiResponseError } from "../src/web/api.js";
import { emptyReadSubmission, readSubmission } from "../src/web/read-submission.js";
import {
  coreAccessIssue,
  type CoreConnection,
} from "../src/shared/core-access.js";
import { findCommand, SCOPE_OPERATION } from "../src/shared/catalog.js";
import { commandDetails } from "../src/lib/command-details.js";
import {
  projectGrantedConnections,
  shouldLoadMoreConnections,
} from "../src/shared/managed-connections.js";

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: vi.fn(),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useInfiniteQuery: vi.fn(),
}));

const granted = {
  act: { state: "available" },
  operations: [],
  grantedOperations: ["feishu.wiki.spaces"],
} as unknown as CoreConnection;

afterEach(() => vi.unstubAllGlobals());

function mockSessionStorage() {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  return values;
}

it.each(["pending_approval", "outcome_unknown", "duplicate", "request_in_progress"])(
  "retains the original write ID and %s receipt when returning to a command",
  (status) => {
    const storage = mockSessionStorage();
    const store = createWriteIntentStore();
    const get = () => store.get("conn_A", "docs.create");
    const listener = vi.fn();
    const unmount = store.subscribe(listener);
    const requestId = store.begin("conn_A", "docs.create")!;
    expect(listener).toHaveBeenCalledTimes(1);
    unmount();

    expect(store.get("conn_B", "docs.create")).toBeUndefined();
    expect(store.get("conn_A", "calendar.create")).toBeUndefined();
    expect(store.connectionFor("docs.create")).toBe("conn_A");
    expect(get()).toMatchObject({ requestId, inFlight: true, receipt: null });
    expect(store.begin("conn_A", "docs.create")).toBeUndefined();
    expect(store.reset("conn_A", "docs.create", true)).toBe(false);
    expect(createWriteIntentStore().get("conn_A", "docs.create")).toMatchObject({
      requestId,
      inFlight: false,
      receipt: { status: "outcome_unknown", requestId },
    });

    store.finish("conn_A", "docs.create", requestId, {
      status,
      approvalId: "approval-A",
      executionId: "execution-A",
      data: { content: "private write contents", ...(status === "duplicate" && { outcome: "succeeded" }) },
    });
    expect(get()).toMatchObject({ requestId, inFlight: false, receipt: { status } });
    expect(listener).toHaveBeenCalledTimes(1);
    expect([...storage.values()].join("")).not.toContain("private write contents");

    const restored = createWriteIntentStore();
    expect(restored.connectionFor("docs.create")).toBe("conn_A");
    expect(restored.get("conn_A", "docs.create")).toMatchObject({
      requestId,
      inFlight: false,
      receipt: { status, requestId, approvalId: "approval-A", executionId: "execution-A" },
    });
    if (status === "duplicate") {
      expect(restored.get("conn_A", "docs.create")).toHaveProperty("receipt.outcome", "succeeded");
    }
    expect(restored.begin("conn_A", "docs.create")).toBeUndefined();
    expect(restored.reset("conn_A", "docs.create")).toBe(false);
    expect(restored.reset("conn_A", "docs.create", true)).toBe(true);
    expect(createWriteIntentStore().get("conn_A", "docs.create")).toBeUndefined();
    expect(restored.begin("conn_A", "docs.create")).not.toBe(requestId);
  },
);

it("unlocks an in-progress Core receipt only after the fetch and an explicit reset", () => {
  mockSessionStorage();
  const store = createWriteIntentStore();
  const id = store.begin("conn_A", "calendar.create")!;
  expect(store.reset("conn_A", "calendar.create", true)).toBe(false);
  store.finish("conn_A", "calendar.create", id, { status: "request_in_progress" });
  expect(store.reset("conn_A", "calendar.create")).toBe(false);
  expect(store.get("conn_A", "calendar.create")?.requestId).toBe(id);
  expect(store.reset("conn_A", "calendar.create", true)).toBe(true);
  expect(store.begin("conn_A", "calendar.create")).not.toBe(id);
});

it("keeps write receipts and submission locks when sessionStorage is blocked", () => {
  const blocked = () => { throw new Error("storage is disabled"); };
  vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked });
  const store = createWriteIntentStore();
  const requestId = store.begin("local-cli", "docs.create")!;
  expect(store.begin("local-cli", "docs.create")).toBeUndefined();
  store.finish("local-cli", "docs.create", requestId, { status: "pending_approval" });
  expect(store.get("local-cli", "docs.create")).toMatchObject({
    requestId,
    receipt: { status: "pending_approval", requestId },
  });
  expect(store.begin("local-cli", "docs.create")).toBeUndefined();
});

it("clears the prior read result during a rerun and shows only the localized failure", () => {
  const previous = readSubmission(emptyReadSubmission, {
    type: "success",
    result: { status: "ok", data: "previous document" },
  });
  expect(previous.result).toHaveProperty("data", "previous document");
  const pending = readSubmission(previous, { type: "start" });
  expect(pending).toEqual({ result: null, error: null });

  for (const [error, localized] of [
    [new ApiResponseError("authorization_required", 403), "授权"],
    [new ApiResponseError("http_502", 502), "暂时无法完成"],
    [new TypeError("Failed to fetch"), "暂时无法完成"],
  ] as const) {
    const failed = readSubmission(pending, { type: "failure", error });
    expect(failed.result).toBeNull();
    expect(formatError(failed.error!.message, 0)).toContain(localized);
    expect(readSubmission(failed, { type: "start" })).toEqual(pending);
  }

  const rejected = readSubmission(pending, {
    type: "success",
    result: { status: "error", error: "provider_scope_required" },
  });
  expect(rejected.result).toBeNull();
  expect(formatError(rejected.error!.message, 0)).toContain("应用权限");
  expect(readSubmission(previous, { type: "revoke" })).toEqual(pending);
});

it("keeps the read approval receipt without a previous document or an error", () => {
  const previous = readSubmission(emptyReadSubmission, {
    type: "success",
    result: { status: "ok", data: "previous document" },
  });
  const approval = {
    status: "pending_approval",
    approvalId: "approval-A",
    executionId: "execution-A",
  };
  expect(readSubmission(previous, { type: "success", result: approval })).toEqual({
    result: approval,
    error: null,
  });
});

it("sends the guardian to Concierge instead of offering another scope query while approval is pending", () => {
  const client = new QueryClient();
  const connectionId = "conn_A";
  client.setQueryData(["core-connection", connectionId], {
    ...granted,
    grantedOperations: [SCOPE_OPERATION],
    operations: [{ name: SCOPE_OPERATION, approval: "required" }],
  });
  const render = () => renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client },
    createElement(ConnectionInspector, { connectionId }),
  ));

  expect(render()).toContain("请求审批以查询权限");
  client.setQueryData(["scopes", connectionId, true], {
    status: "pending_approval",
    approvalId: "approval-A",
  });

  const pending = render();
  expect(pending).toContain("审批通过后，结果会发送到礼宾对话");
  expect(pending).toContain('href="/message"');
  expect(pending).toContain("approval-A");
  expect(pending).not.toMatch(/请求审批以查询权限|重新查询|刷新权限/);
  client.clear();
});

it("gates exact operations, selected identity, missing descriptors and revoked Act state", () => {
  const wiki = findCommand("wiki.spaces");
  expect(coreAccessIssue(wiki, "bot", granted)).toBeUndefined();
  expect(coreAccessIssue(wiki, "bot")).toBe("connection_unavailable");
  expect(coreAccessIssue(wiki, "user", granted)).toBe(
    "core_user_identity_unsupported",
  );
  expect(
    coreAccessIssue(wiki, "bot", { ...granted, grantedOperations: [] }),
  ).toBe("core_operation_not_granted");
  expect(
    coreAccessIssue(wiki, "bot", { ...granted, act: { state: "unsupported" } }),
  ).toBe("connection_unavailable");
  expect(coreAccessIssue(findCommand("docs.fetch"), "bot", granted)).toBe(
    "core_operation_not_granted",
  );
  expect(coreAccessIssue(findCommand("im.search"), "bot", granted)).toBe(
    "core_user_identity_unsupported",
  );
});

it("renders broker receipts and outer action approvals with the original identifiers", () => {
  const ids = { approvalId: "A", requestId: "R", executionId: "E" };
  expect(
    writeResult({ status: "ok", data: { status: "pending_approval", ...ids } }),
  ).toMatchObject({ waiting: true, unknown: false, ...ids });
  expect(writeResult({ status: "pending_approval", ...ids })).toMatchObject({
    waiting: true,
    ...ids,
  });
  expect(
    writeResult({ status: "outcome_unknown", requestId: "R" }),
  ).toMatchObject({ unknown: true, requestId: "R" });
  expect(writeResult({ data: { outcomeUnknown: true } }).unknown).toBe(true);
  expect(
    writeResult({ data: { status: "request_in_progress" } }).inProgress,
  ).toBe(true);
  expect(writeResult({ data: { status: "duplicate" } }).duplicate).toBe(true);
  expect(
    writeResult({ status: "error", error: "outcome_unknown_do_not_retry" })
      .unknown,
  ).toBe(true);
  expect(
    writeResult({ status: "error", error: "request_in_progress" }).inProgress,
  ).toBe(true);
  expect(writeResult(null)).toMatchObject({
    waiting: false,
    unknown: false,
    inProgress: false,
    duplicate: false,
  });
});

it.each(["ok", "pending_approval", "outcome_unknown"])(
  "allocates one ID per write intent and waits for a new intent after %s",
  (status) => {
    const gate = createSubmissionGate();
    expect(gate.begin(true, true)?.requestId).toBeUndefined();
    gate.finish();

    const first = gate.begin(false, true);
    expect(first?.requestId).toMatch(/^lark-ui-[a-f0-9-]{36}$/);
    expect(gate.begin(false, true)).toBeUndefined();
    expect(gate.newIntent()).toBe(false);

    const receipt = writeResult({ status, requestId: first?.requestId });
    gate.finish(true);
    expect(receipt.requestId).toBe(first?.requestId);
    expect(gate.begin(true, true)?.requestId).toBeUndefined();
    gate.finish();
    expect(gate.begin(false, true)).toBeUndefined();

    expect(gate.newIntent()).toBe(true);
    const next = gate.begin(false, true);
    expect(next?.requestId).toMatch(/^lark-ui-[a-f0-9-]{36}$/);
    expect(next?.requestId).not.toBe(first?.requestId);
  },
);

it("localizes errors and preserves the distinction between grants, scope errors and transport errors", () => {
  expect(formatError("core_operation_not_granted", 0)).toContain(
    "Rome 设置 → 对应飞书连接详情页",
  );
  expect(formatError("core_user_identity_unsupported", 1)).toMatch(
    /local-cli.*OAuth/,
  );
  expect(formatError("outcome_unknown", 0)).toContain("不要直接重试");
  expect(formatError("provider_scope_required", 0)).toContain("应用权限");
  expect(formatError("provider_unavailable", 0)).not.toContain("权限");
  expect(formatError("provider_response_invalid", 1)).toContain(
    "valid response",
  );
});

it("reports separate Core and CLI input schemas, including actual cell/Docx display shapes and Core write receipts", () => {
  const records = commandDetails("base.records");
  expect(records.inputSchema.properties).toHaveProperty("offset");
  expect(records).toHaveProperty(
    "coreInputSchema.properties.page-size.maximum",
    200,
  );
  expect(records).not.toHaveProperty("coreInputSchema.properties.offset");
  const agenda = commandDetails("calendar.agenda");
  expect(agenda).toHaveProperty("coreInputSchema.properties.page-size", {
    type: "integer",
    description: "Page size",
    minimum: 50,
    maximum: 200,
    default: 50,
  });
  expect(agenda.inputSchema.properties).not.toHaveProperty("page-size");
  expect(JSON.stringify(commandDetails("sheets.cells"))).toContain(
    "valuesPreview",
  );
  expect(JSON.stringify(commandDetails("docs.fetch"))).toContain("complete");
  expect(JSON.stringify(commandDetails("calendar.create"))).toContain(
    "pending_approval",
  );
  expect(commandDetails("calendar.create")).toMatchObject({
    coreReceiptSchema: {
      anyOf: expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({
            status: { type: "string", const: "pending_approval" },
            approval: expect.objectContaining({
              required: expect.arrayContaining(["approvalId"]),
            }),
          }),
        }),
      ]),
    },
  });
  expect(commandDetails("im.search")).not.toHaveProperty("coreAction");
});

it("rejects a reserved local-cli identity from the Core directory", () => {
  expect(() =>
    projectGrantedConnections({
      connections: [
        {
          connectionKind: "feishu",
          identity: "app",
          connectionId: "local-cli",
        },
      ],
    }),
  ).toThrow();
});

it("auto-pages past filtered connection pages until a Feishu connection is found", () => {
  const other = projectGrantedConnections({
    connections: [{ connectionKind: "other", identity: "app", connectionId: "other-A" }],
  });
  const feishu = projectGrantedConnections({
    connections: [{ connectionKind: "feishu", identity: "app", connectionId: "bot-A" }],
  });
  const state = {
    connectionCount: other.length,
    pageCount: 1,
    hasNextPage: true,
    isFetching: false,
    isError: false,
  };
  expect(shouldLoadMoreConnections(state)).toBe(true);
  expect(shouldLoadMoreConnections({ ...state, pageCount: 4 })).toBe(true);
  for (const stop of [
    { connectionCount: feishu.length },
    { connectionCount: undefined },
    { pageCount: 5 },
    { hasNextPage: false },
    { isFetching: true },
    { isError: true },
  ]) {
    expect(shouldLoadMoreConnections({ ...state, ...stop })).toBe(false);
  }
});

it.each([
  { feishuPage: 3, lastPage: 8, expected: [1, 2, 3] },
  { feishuPage: 8, lastPage: 8, expected: [1, 2, 3, 4, 5] },
  { feishuPage: 8, lastPage: 2, expected: [1, 2] },
])("auto-pages from settled renders through $expected", async ({ feishuPage, lastPage, expected }) => {
  const client = new QueryClient();
  const visited: number[] = [];
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["managed-connections"],
    initialPageParam: 1,
    queryFn: async ({ pageParam }) => {
      visited.push(pageParam);
      return { items: projectGrantedConnections({
        connections: [{
          connectionKind: pageParam === feishuPage ? "feishu" : "other",
          identity: "app",
          connectionId: `bot-${pageParam}`,
        }],
      }) };
    },
    getNextPageParam: (_last, pages) => pages.length < lastPage ? pages.length + 1 : undefined,
  });
  const fetchNextPage = vi.fn(observer.fetchNextPage);
  vi.mocked(useInfiniteQuery).mockImplementation(() => ({
    ...observer.getCurrentResult(),
    fetchNextPage,
  }) as ReturnType<typeof useInfiniteQuery>);
  let previous: readonly unknown[] = [];
  vi.mocked(useEffect).mockImplementation((effect, deps) => {
    // Each render observes a settled page, so isFetching never toggles.
    if (deps?.some((dep, index) => !Object.is(dep, previous[index]))) effect();
    previous = deps ?? [];
  });
  try {
    await observer.refetch();
    for (let render = 0; render < expected.length; render++) {
      useManagedConnections(true);
      await fetchNextPage.mock.results.at(-1)?.value;
    }
    expect(visited).toEqual(expected);
    expect(fetchNextPage).toHaveBeenCalledTimes(expected.length - 1);
  } finally {
    vi.mocked(useEffect).mockReset();
    vi.mocked(useInfiniteQuery).mockReset();
    client.clear();
  }
});
