import { expect, test } from "vitest";
import { ApiError } from "../src/web/submit";
import { answered, change, type Change, type Write } from "../src/web/writes";

type Row = Parameters<typeof answered>[1];
// A dashboard with one connection. `server` is the truth, `shown` what the page last read.
function page() {
  const server = { gateway: "treg", configured: true, enabled: true, revision: "A" } as Row;
  let shown = { ...server },
    write: Write = { busy: false };
  const p = {
    server,
    sent: [] as object[],
    offline: false,
    get write() {
      return write;
    },
    async read() {
      if (p.offline) throw new Error("offline");
      shown = { ...server };
      write = answered(write, shown);
      return shown;
    },
    save: (body: Change, send: () => void) =>
      change(body, {
        shown,
        write,
        update: (next) => (write = next(write)),
        send: async (body) => {
          p.sent.push(body);
          send();
        },
        read: p.read,
        t: (_, en) => en,
      }),
  };
  return p;
}
const dropped = () => {
  throw new Error("Network error");
};
const refused = () => {
  throw new ApiError(400, "Bad key");
};

test("a toggle keeps the warning about an unconfirmed key", async () => {
  const p = page();
  await expect(p.save({ key: "b", enabled: true }, dropped)).rejects.toThrow(/key change/);
  for (const enabled of [false, true]) await p.save({ enabled }, () => (p.server.enabled = enabled));
  expect(p.write.key?.error).toMatch(/key change/);
  expect(p.write.toggle).toBeUndefined();
  // The delayed request arrives after all.
  p.server.revision = "B";
  await p.read();
  expect(p.write).toEqual({ busy: false });
});

test("a later refresh that shows the requested toggle clears its warning", async () => {
  const p = page();
  await expect(p.save({ enabled: false }, dropped)).rejects.toThrow(/enabled or disabled/);
  p.server.enabled = false;
  await p.read();
  expect(p.write).toEqual({ busy: false });
});

test("an earlier saved key is not mistaken for a later one that was lost", async () => {
  const p = page();
  await p.save({ key: "b", enabled: true }, () => {
    p.server.revision = "B";
    p.offline = true;
  });
  expect(p.write.key?.error).toMatch(/state shown is old/);
  let sent = false;
  await expect(p.save({ key: "c", enabled: true }, () => (sent = true))).rejects.toThrow(/not sent/);
  expect(sent).toBe(false);
  expect(p.write.key?.error).toMatch(/state shown is old/);
  await expect(p.save({ enabled: false }, () => (sent = true))).rejects.toThrow(/not sent/);
  expect(p.write).toMatchObject({ busy: false, toggle: { error: expect.stringMatching(/not sent/) } });
  p.offline = false;
  await expect(p.save({ key: "c", enabled: true }, dropped)).rejects.toThrow(/key change/);
  expect(p.write).toMatchObject({ busy: false, key: { error: expect.stringMatching(/key change/) } });
});

test("a refused key says so and unlocks the row", async () => {
  const p = page();
  await expect(p.save({ key: "b", enabled: true }, refused)).rejects.toThrow("Bad key");
  await p.read();
  expect(p.write).toMatchObject({ busy: false, key: { error: "The last change was not saved: Bad key" } });
  await p.save({ key: "c", enabled: true }, () => (p.server.revision = "C"));
  expect(p.write).toEqual({ busy: false });
});

test("removing a key keeps the current enabled state, and each change says what it expects", async () => {
  const p = page();
  await p.save({ enabled: false }, () => {
    p.server.enabled = false;
    p.offline = true;
  });
  p.offline = false;
  // The page still shows the connection as enabled.
  await p.save({ key: null, enabled: true }, () => (p.server.revision = "B"));
  expect(p.sent).toEqual([
    { enabled: false, expected: { revision: "A", enabled: true } },
    { key: null, enabled: false, expected: { revision: "A", enabled: false } },
  ]);
});
