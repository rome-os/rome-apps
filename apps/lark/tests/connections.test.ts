import { test } from "vitest";
import assert from "node:assert/strict";
import { resolveConnection } from "../src/lib/connection-policy.js";
import { CoreBrokerClient } from "../src/lib/core-broker.js";
import { LarkService } from "../src/lib/service.js";
import { invocationSchema } from "../src/actions/input.js";
import { testContext, guardian } from "./helpers.js";

test("schema preserves an explicit connection and never silently strips a misspelled selector", async () => {
  const value = invocationSchema.parse({
    connectionId: "core-one",
    command: "calendar.agenda",
    identity: "bot",
    parameters: {},
  });
  assert.equal(value.connectionId, "core-one");
  assert.equal(
    invocationSchema.safeParse({
      connectionID: "core-one",
      command: "calendar.agenda",
      identity: "bot",
      parameters: {},
    }).success,
    false,
  );
  assert.equal(await resolveConnection({ identity: "bot" }, "read"), undefined);
  assert.equal(
    await resolveConnection(
      { identity: "bot", connectionId: "local-cli" },
      "read",
    ),
    undefined,
  );
});

test("a selected Core connection cannot fall back to the independent CLI", async () => {
  const { ctx, native } = testContext();
  let calls = 0;
  const service = new LarkService(ctx, async () => {
    calls++;
    throw new Error("must not run");
  });
  await assert.rejects(
    service.invoke(
      {
        connectionId: "core-one",
        command: "docs.fetch",
        identity: "bot",
        parameters: { doc: "DocumentA" },
      },
      "read",
      guardian,
    ),
    /core_gateway_unavailable/,
  );
  assert.equal(calls, 0);
  assert.equal(service.repo.activity().length, 0);
  native.close();
});
