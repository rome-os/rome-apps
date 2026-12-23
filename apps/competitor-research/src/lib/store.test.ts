import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  StoreError,
  STALE_AFTER_MS,
  checkId,
  checkTransition,
  createResearch,
  deleteResearch,
  display,
  folderOf,
  insideFolder,
  listResearch,
  newId,
  readMeta,
  writeMeta,
} from "./store.js";

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "cr-store-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ids", () => {
  it("accepts generated ids", () => {
    assert.match(newId(new Date("2026-12-22T10:00:00Z")), /^20261222-[0-9a-f]{6}$/);
    assert.equal(checkId("20261222-abc123"), "20261222-abc123");
  });
  it("refuses anything that could be a path", () => {
    for (const bad of ["", "..", "../x", "a/b", "/etc/passwd", "a\\b", "A-B-C", "ab", "-abc", "a b c", "abc\u0000", "x".repeat(70), ".hidden", "abc/../../etc", undefined, null, 5, {}]) {
      assert.throws(() => checkId(bad), StoreError, String(bad));
    }
  });
  it("keeps folders inside the data root", () => {
    assert.equal(folderOf(root, "20261222-abc123"), join(root, "20261222-abc123"));
    assert.throws(() => folderOf(root, "../escape"), StoreError);
  });
});

describe("paths inside a research folder", () => {
  it("allows relative and absolute paths that stay inside", () => {
    const f = join(root, "20261222-aaaaaa");
    assert.equal(insideFolder(f, "shots/a.png"), join(f, "shots/a.png"));
    assert.equal(insideFolder(f, join(f, "shots/a.png")), join(f, "shots/a.png"));
    assert.equal(insideFolder(f, `file://${join(f, "shots/a.png")}`), join(f, "shots/a.png"));
  });
  it("refuses paths that leave it", () => {
    const f = join(root, "20261222-aaaaaa");
    for (const bad of ["../x.png", "shots/../../x.png", "/etc/passwd", "file:///etc/passwd", ".", "", "shots/../.."]) {
      assert.throws(() => insideFolder(f, bad), StoreError, bad);
    }
  });
});

describe("status rules", () => {
  it("moves freely between running and waiting, and ends as done", () => {
    checkTransition("running", "waiting");
    checkTransition("waiting", "running");
    checkTransition("running", "done");
    checkTransition("waiting", "done");
    checkTransition("done", "done");
  });
  it("never puts a finished research back", () => {
    assert.throws(() => checkTransition("done", "running"), /already has a saved report/);
    assert.throws(() => checkTransition("done", "waiting"), StoreError);
  });
});

describe("history", () => {
  it("creates a folder with notes and shots, and lists live items first", () => {
    const a = createResearch(root, { title: "First" }, new Date("2026-12-20T10:00:00Z"));
    const b = createResearch(root, { title: "Second" }, new Date("2026-12-21T10:00:00Z"));
    const c = createResearch(root, { title: "Third", statusLine: "Waiting for you" }, new Date("2026-12-22T10:00:00Z"));
    writeMeta(root, { ...a, status: "done", doneAt: "2026-12-20T11:00:00Z", conclusion: "x", cover: "shots/a.png" });
    writeMeta(root, { ...b, status: "done", doneAt: "2026-12-21T11:00:00Z", conclusion: "y", cover: "shots/a.png" });
    const items = listResearch(root, Date.parse("2026-12-22T10:05:00Z"));
    assert.deepEqual(items.map((i) => i.title), ["Third", "Second", "First"]);
    assert.equal(items[0]!.state, "running");
    assert.equal(items[1]!.cover, true);
  });
  it("shows a running research that went quiet as stopped, and never a waiting one", () => {
    const m = createResearch(root, { title: "Quiet" }, new Date("2026-12-22T00:00:00Z"));
    assert.equal(display(m, Date.parse(m.updatedAt) + STALE_AFTER_MS - 1000).state, "running");
    assert.equal(display(m, Date.parse(m.updatedAt) + STALE_AFTER_MS + 1000).state, "stopped");
    const w = { ...m, status: "waiting" as const };
    assert.equal(display(w, Date.parse(m.updatedAt) + 10 * STALE_AFTER_MS).state, "waiting");
  });
  it("ignores stray folders and deletes only valid ids", () => {
    mkdirSync(join(root, "not an id"), { recursive: true });
    writeFileSync(join(root, "stray.txt"), "x");
    assert.ok(listResearch(root).every((i) => /^\d{8}-/.test(i.id)));
    const m = createResearch(root, { title: "Gone" });
    assert.equal(deleteResearch(root, m.id), true);
    assert.equal(readMeta(root, m.id), null);
    assert.equal(deleteResearch(root, m.id), false);
    assert.throws(() => deleteResearch(root, "../../etc"), StoreError);
  });
  it("needs a title", () => {
    assert.throws(() => createResearch(root, { title: "  " }), /title is required/);
  });
  it("deleting a symlinked folder removes the link, never what it points at", () => {
    const outside = mkdtempSync(join(tmpdir(), "cr-outside-"));
    writeFileSync(join(outside, "keep.txt"), "keep");
    symlinkSync(outside, join(root, "20261222-bbbbbb"));
    assert.equal(deleteResearch(root, "20261222-bbbbbb"), true);
    assert.ok(existsSync(join(outside, "keep.txt")));
    rmSync(outside, { recursive: true, force: true });
  });
});
