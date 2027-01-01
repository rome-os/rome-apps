import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { inlineImages } from "./inline.js";
import { saveResearch } from "./save.js";
import { readMeta } from "./store.js";
import { noisePng } from "./testing.js";

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "cr-save-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const page = (body: string) => `<!doctype html><html><body><h1>T</h1>${body}</body></html>`;

function start(): { id: string; folder: string } {
  const r = saveResearch(root, { title: "Working title" }, { sessionId: "sess-1" });
  mkdirSync(join(r.folder, "shots"), { recursive: true });
  writeFileSync(join(r.folder, "shots", "a.png"), noisePng());
  writeFileSync(join(r.folder, "shots", "tiny.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  return r;
}

describe("save_research: create and progress", () => {
  it("creates, returns id and folder, and records the session", () => {
    const r = saveResearch(root, { title: "Docs search" }, { sessionId: "sess-9" });
    assert.match(r.id, /^\d{8}-[0-9a-f]{6}$/);
    assert.equal(r.folder, join(root, r.id));
    assert.ok(existsSync(join(r.folder, "shots")) && existsSync(join(r.folder, "notes.md")));
    assert.equal(readMeta(root, r.id)!.sessionId, "sess-9");
    assert.equal(readMeta(root, r.id)!.status, "running");
  });
  it("needs a title to create, and creates only as running", () => {
    assert.throws(() => saveResearch(root, {}), /title is required/);
    assert.throws(() => saveResearch(root, { title: "x", status: "done" }), /starts as running/);
  });
  it("updates the status line, and waiting must say what the user does", () => {
    const { id } = start();
    saveResearch(root, { id, status: "running", statusLine: "Opening the first site" });
    assert.equal(readMeta(root, id)!.statusLine, "Opening the first site");
    assert.throws(() => saveResearch(root, { id, status: "waiting" }), /statusLine is required/);
    saveResearch(root, { id, status: "waiting", statusLine: "Solve the CAPTCHA on the Browser page" });
    assert.equal(readMeta(root, id)!.status, "waiting");
    saveResearch(root, { id, status: "running", statusLine: "Back to work" });
    assert.equal(readMeta(root, id)!.status, "running");
  });
  it("refuses unknown and malformed ids", () => {
    assert.throws(() => saveResearch(root, { id: "20261222-ffffff", status: "running" }), /No research with id/);
    assert.throws(() => saveResearch(root, { id: "../x", status: "running" }), /Invalid research id/);
  });
});

describe("save_research: done", () => {
  const done = (id: string, extra: Record<string, string> = {}) => ({
    id, status: "done" as const, title: "Final title", conclusion: "One sentence.", cover: "shots/a.png", reportPath: "source.html", ...extra,
  });

  it("asks for the report's own title the first time it is finished, not on a later edit", () => {
    const { id } = start();
    writeFileSync(join(root, id, "source.html"), page('<img src="shots/a.png">'));
    assert.throws(() => saveResearch(root, { id, status: "done", conclusion: "x.", cover: "shots/a.png", reportPath: "source.html" }), /title/);
  });

  it("asks for what is missing", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<img src="shots/a.png">'));
    assert.throws(() => saveResearch(root, { id, status: "done" }), /conclusion.*cover.*reportPath|reportPath/);
    assert.throws(() => saveResearch(root, { id, status: "done", title: "T", conclusion: "c", cover: "shots/a.png", reportPath: "nope.html" }), /Report file not found/);
  });

  it("refuses a report that embeds no screenshot, and says what to do", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page("<p>Only words.</p>"));
    assert.throws(() => saveResearch(root, done(id)), (e: Error) => /embeds no screenshot/.test(e.message) && /shots\//.test(e.message) && /<img src="shots\/name\.png">/.test(e.message));
    assert.equal(readMeta(root, id)!.status, "running");
    assert.ok(!existsSync(join(folder, "report.html")));
  });

  it("does not count a tiny image as a screenshot", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<img src="shots/tiny.png">'));
    assert.throws(() => saveResearch(root, done(id)), /embeds no screenshot/);
  });

  it("saves a report with a screenshot as one self-contained file", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<figure><img src="shots/a.png" alt="x"></figure>'));
    const r = saveResearch(root, done(id));
    assert.equal(r.status, "done");
    const html = readFileSync(join(folder, "report.html"), "utf8");
    assert.match(html, /<img src="data:image\/png;base64,[A-Za-z0-9+/=]+" alt="x">/);
    assert.doesNotMatch(html, /shots\/a\.png/);
    assert.match(readFileSync(join(folder, "source.html"), "utf8"), /shots\/a\.png/); // source keeps relative paths
    const m = readMeta(root, id)!;
    assert.deepEqual([m.status, m.title, m.conclusion, m.cover, m.statusLine], ["done", "Final title", "One sentence.", "shots/a.png", ""]);
    assert.ok(m.doneAt);
  });

  it("overwrites the report when saved again, and never goes back to running", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<h2>v1</h2><img src="shots/a.png">'));
    saveResearch(root, done(id));
    writeFileSync(join(folder, "source.html"), page('<h2>v2</h2><img src="shots/a.png">'));
    saveResearch(root, { id, status: "done", conclusion: "Changed.", reportPath: "source.html" });
    assert.match(readFileSync(join(folder, "report.html"), "utf8"), /v2/);
    const saved = readFileSync(join(folder, "report.html"), "utf8");
    assert.equal(saved.match(/Content-Security-Policy/g)?.length, 1, "one policy in the saved report");
    assert.ok(!readFileSync(join(folder, "source.html"), "utf8").includes("Content-Security-Policy"), "the source stays as the agent wrote it");
    assert.equal(readMeta(root, id)!.conclusion, "Changed.");
    assert.equal(readMeta(root, id)!.cover, "shots/a.png");
    assert.throws(() => saveResearch(root, { id, status: "running" }), /already has a saved report/);
  });

  it("accepts a report that is already inline (saved again from report.html)", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<img src="shots/a.png">'));
    saveResearch(root, done(id));
    saveResearch(root, done(id, { reportPath: "report.html" }));
    assert.match(readFileSync(join(folder, "report.html"), "utf8"), /data:image\/png/);
  });

  it("refuses paths that leave the research folder", () => {
    const { id, folder } = start();
    writeFileSync(join(folder, "source.html"), page('<img src="shots/a.png">'));
    writeFileSync(join(root, "outside.html"), page("x"));
    assert.throws(() => saveResearch(root, done(id, { reportPath: "../outside.html" })), /outside the research folder/);
    assert.throws(() => saveResearch(root, done(id, { reportPath: "/etc/passwd" })), /outside the research folder/);
    assert.throws(() => saveResearch(root, done(id, { cover: "../../../etc/passwd" })), /outside the research folder/);
  });

  it("refuses a symlink that points outside", () => {
    const { id, folder } = start();
    const secret = join(root, "secret.png");
    writeFileSync(secret, noisePng());
    symlinkSync(secret, join(folder, "shots", "link.png"));
    writeFileSync(join(folder, "source.html"), page('<img src="shots/link.png">'));
    assert.throws(() => saveResearch(root, done(id)), /outside the research folder|cannot be embedded/);
  });
});

describe("inlineImages", () => {
  it("decodes entities in a src once, not twice", () => {
    const { folder } = start();
    writeFileSync(join(folder, "shots", "a&quot;b&c.png"), noisePng());
    const r = inlineImages('<img src="shots/a&amp;quot;b&amp;c.png">', folder);
    assert.equal(r.images, 1);
  });
  it("embeds local images, keeps data URIs, handles quotes and url encoding", () => {
    const { folder } = start();
    writeFileSync(join(folder, "shots", "with space.png"), noisePng());
    const r = inlineImages(`<img src='shots/with%20space.png'><img src=shots/a.png alt=x><img src="${"data:image/png;base64," + noisePng().toString("base64")}">`, folder);
    assert.equal(r.images, 3);
    assert.equal(r.screenshots, 3);
    assert.doesNotMatch(r.html, /shots\//);
  });
  it("refuses web addresses, missing files and non-image data", () => {
    const { folder } = start();
    assert.throws(() => inlineImages('<img src="https://example.com/a.png">', folder), /web address/);
    assert.throws(() => inlineImages('<img src="shots/missing.png">', folder), /Image not found/);
    assert.throws(() => inlineImages('<img src="data:text/html;base64,AAAA">', folder), /not an image/);
    assert.throws(() => inlineImages('<img src="">', folder), /empty src/);
    assert.throws(() => inlineImages('<img src="../../etc/hosts">', folder), /outside the research folder/);
  });
  it("leaves reports without images alone", () => {
    const { folder } = start();
    assert.deepEqual(inlineImages("<p>x</p>", folder).images, 0);
  });
});
