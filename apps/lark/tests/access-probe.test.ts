import { expect, test, vi } from "vitest";
import assert from "node:assert/strict";
import { setCurrentActionContextResolver } from "@rome-os/app-runtime";
import { createAction } from "../src/actions/check-access/index.js";
import { checkDocumentAccess } from "../src/lib/access-probe.js";
import type { LarkService } from "../src/lib/service.js";
import { testContext, webchatGuardian } from "./helpers.js";
const input = {
  connectionId: "fixture-A",
  identity: "bot" as const,
  doc: "https://example.feishu.cn/docx/fixture",
};
test("access probe confirms one read without returning document content or implying write access", async () => {
  let called: unknown;
  const service = {
    invoke: async (value: unknown, risk: unknown) => {
      called = { value, risk };
      return { ok: true, data: { body: "SYNTHETIC_DOCUMENT_BODY" } };
    },
  } as unknown as LarkService;
  const result = await checkDocumentAccess(service, input);
  assert.equal(result.access, "confirmed");
  assert(!JSON.stringify(result).includes("SYNTHETIC_DOCUMENT_BODY"));
  assert.deepEqual(called, {
    value: {
      connectionId: input.connectionId,
      identity: "bot",
      command: "docs.fetch",
      parameters: { doc: input.doc, scope: "full" },
    },
    risk: "check_access",
  });
});
test("only explicit permission failures are denied; transport and not-found errors stay unknown", async () => {
  for (const [error, access] of [
    ["api.permission_denied", "denied"],
    ["api.not_found", "unknown"],
    ["timeout", "unknown"],
  ]) {
    const service = {
      invoke: async () => ({ ok: false, error }),
    } as unknown as LarkService;
    assert.equal((await checkDocumentAccess(service, input)).access, access);
  }
});

test("an approval required for a document probe stays pending", async () => {
  const approval = { approvalId: "approval-probe" };
  const receipt = {
    ok: false,
    status: "pending_approval",
    approval,
    approvalId: approval.approvalId,
    executionId: "execution-probe",
    retryAllowed: false,
  };
  const service = { invoke: async () => receipt } as unknown as LarkService;
  assert.deepEqual(await checkDocumentAccess(service, input), {
    ...receipt,
    access: "pending_approval",
  });
});

test.each(["required", "not_required"] as const)(
  "document probe checks the Core policy before invoking a read (%s)",
  async (approval) => {
    const { ctx, native } = testContext();
    const body = "SYNTHETIC_DOCUMENT_BODY";
    const invoke = vi.fn(async () => ({
      status: "ok",
      executionId: "execution-probe",
      data: { documentId: "fixture", content: body, format: "plain_text", complete: true },
    }));
    ctx.connections = {
      describe: async () => ({
        connection: { connectionId: input.connectionId, connectionKind: "feishu", label: "Fixture" },
        identity: { name: "app" },
        act: { state: "available" },
      }),
      operations: async () => ({
        operations: [{ name: "feishu.document.read", access: "granted", approval }],
      }),
      invoke,
    } as unknown as typeof ctx.connections;
    setCurrentActionContextResolver(() => webchatGuardian);
    try {
      const action = createAction({ name: "check_access" } as never, { appContext: ctx });
      const result = await action.execute(input);
      expect(JSON.stringify(result)).not.toContain(body);
      if (approval === "required") {
        expect(invoke).toHaveBeenCalledTimes(0);
        expect(result).toMatchObject({
          status: "ok",
          data: {
            access: "unknown",
            status: "approval_required",
            operation: "feishu.document.read",
            instruction: expect.stringMatching(/skipped.*approval replay.*Use docs\.fetch/),
          },
        });
        expect(result).not.toHaveProperty("data.approvalId");
      } else {
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ status: "ok", data: { access: "confirmed" } });
      }
    } finally {
      setCurrentActionContextResolver(null);
      native.close();
    }
  },
);
