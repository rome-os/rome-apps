import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { PdfError, findChrome, renderDom, renderPdf } from "./pdf.js";
import { PRINT_CSP, sanitizeForPrint, withCsp } from "./sanitize.js";
import { noisePng } from "./testing.js";

const chrome = findChrome();

describe("sanitizeForPrint", () => {
  it("keeps text, tables, styles and inline images", () => {
    const png = "data:image/png;base64," + noisePng(8, 8).toString("base64");
    const out = sanitizeForPrint(`<!doctype html><html lang="zh-CN"><head><title>x</title><style>h1{color:red}@page{size:A4}</style></head><body class="brief"><h1 id="a">标题</h1><table><tr><td colspan="2">c</td></tr></table><figure><img src="${png}" alt="s"><figcaption>cap</figcaption></figure><a href="https://example.com/x">l</a><a href="#a">in</a></body></html>`);
    assert.match(out, /<title>x<\/title>/);
    assert.match(out, /<html lang="zh-CN">/);
    assert.match(out, /<body class="brief">/);
    assert.match(out, /<h1 id="a">标题<\/h1>/);
    assert.match(out, /h1\{color:red\}@page\{size:A4\}/);
    assert.match(out, /<td colspan="2">/);
    assert.ok(out.includes(`<img src="${png}" alt="s">`));
    assert.ok(out.includes('href="https://example.com/x"'));
    assert.ok(out.includes(PRINT_CSP));
  });
  it("removes everything that runs or loads", () => {
    const hostile = [
      "<script>alert(1)</script>", "<SCRIPT src=x>", "<scr<script>ipt>alert(1)</scr</script>ipt>",
      '<iframe src="file:///etc/passwd"></iframe>', '<object data="file:///etc/passwd"></object>', '<embed src="file:///etc/passwd">',
      '<meta http-equiv="refresh" content="0;url=file:///etc/passwd">', '<meta/http-equiv=refresh content="0;url=file:///etc/passwd">',
      '<link rel="stylesheet" href="http://127.0.0.1:1/x.css">', '<base href="file:///">', '<form action="http://127.0.0.1:1"><input name=a></form>',
      '<img src="file:///etc/passwd">', '<img src="http://127.0.0.1:1/x.png">', '<img src=x onerror="alert(1)">',
      '<a href="javascript:alert(1)">j</a>', '<a href="file:///etc/passwd">f</a>', '<div onclick="x()" style="background:url(file:///etc/passwd)">d</div>',
      '<svg onload="alert(1)"><script>alert(1)</script><image href="http://127.0.0.1:1/i"/><use href="http://127.0.0.1:1/x.svg#a"/><foreignObject><iframe src=x></iframe></foreignObject></svg>',
      "<style>@import url(http://127.0.0.1:1/a.css); p{background:url(http://127.0.0.1:1/b)}</style>", "<math><mi xlink:href=javascript:alert(1)>x</mi></math>",
      "<!-- <script>alert(1)</script> -->", "<?php echo 1 ?>", "<![CDATA[<script>]]>", "<textarea><script>alert(1)</script></textarea>",
    ].join("\n");
    const out = sanitizeForPrint(`<html><body>${hostile}<p>kept</p></body></html>`);
    const body = out.slice(out.indexOf("<body"));
    for (const bad of [/<script/i, /<iframe/i, /<object/i, /<embed/i, /<link\b/i, /<base\b/i, /<form/i, /<input/i, /<math/i, /foreignobject/i, /<image/i, /javascript:/i, /onerror|onclick|onload/i, /file:/i, /127\.0\.0\.1/, /@import/i, /http-equiv=["']?refresh/i]) {
      assert.doesNotMatch(body, bad, String(bad));
    }
    assert.doesNotMatch(out.slice(out.indexOf("<style>"), out.indexOf("</head>")), /127\.0\.0\.1|@import/);
    assert.match(body, /<p>kept<\/p>/);
    // the only meta that remains is ours
    assert.equal((out.match(/<meta\b/g) ?? []).length, 2);
  });
  it("keeps markup in the title as text", () => {
    const out = sanitizeForPrint("<title><scr<b>ipt>alert(1)</title><p>x</p>");
    assert.match(out, /<title>&lt;scr&lt;b>ipt>alert\(1\)<\/title>/);
    assert.doesNotMatch(out, /<script/i);
  });
  it("keeps what a designed report needs", () => {
    const png = "data:image/png;base64," + noisePng(8, 8).toString("base64");
    const svgImg = "data:image/svg+xml;base64," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>').toString("base64");
    const font = "data:font/woff2;base64,AAAA";
    const bg = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><circle r='3'/></svg>";
    const src = `<!doctype html><html lang="en" style="background:#111"><head><meta name="viewport" content="width=device-width"><title>t</title>
<style>
@font-face{font-family:F;src:url(${font}) format("woff2")}
:root{--a:#0a7;--b:oklch(70% .1 200)}
body{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:20px;background:linear-gradient(135deg,#fdf6ec,#e8f1ff);font-family:F,serif}
.card{background:var(--a) url("${bg}");box-shadow:0 2px 8px rgba(0,0,0,.2)}
.x>.y{outline:3px dashed red}
svg .g{fill:url(#grad)}
@media (max-width:600px){body{display:block}}
@media print{.card{break-inside:avoid}}
@page{size:A4;margin:12mm}
</style></head><body style="color:#eee" class="dark">
<main><section id="top"><h1>Title</h1><nav><a href="#end">to end</a></nav></section>
<details open><summary>More</summary><p>text</p></details>
<figure class="card"><img src="${png}" alt="a" width="400"><img src="${svgImg}" alt="b"><figcaption>c</figcaption></figure>
<svg viewBox="0 0 100 50" role="img" aria-label="chart" data-x="1"><defs><linearGradient id="grad" x1="0" x2="1"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient>
<radialGradient id="rg"><stop offset="0" stop-color="#fff"/></radialGradient><clipPath id="cp"><rect width="50" height="20"/></clipPath><marker id="m" markerWidth="4" markerHeight="4" refX="2" refY="2"><circle cx="2" cy="2" r="2"/></marker><symbol id="sym" viewBox="0 0 4 4"><rect width="4" height="4"/></symbol></defs>
<rect class="g" width="50" height="20" clip-path="url(#cp)"/><path d="M0 0L10 10" stroke="#000" marker-end="url(#m)" stroke-dasharray="2 2"/><use href="#sym" x="60"/><text x="5" y="40" font-size="8">label</text></svg>
<p id="end"><mark>marked</mark> <kbd>Ctrl</kbd> <abbr title="x">y</abbr></p></main></body></html>`;
    const out = sanitizeForPrint(src);
    for (const keep of [
      "@font-face", font, "--a:#0a7", "oklch(70% .1 200)", "linear-gradient(135deg,#fdf6ec,#e8f1ff)", "grid-template-columns:repeat(auto-fit,minmax(240px,1fr))",
      "box-shadow:0 2px 8px", ".x>.y{outline:3px dashed red}", "fill:url(#grad)", "@media (max-width:600px)", "@media print{", "@page{size:A4;margin:12mm}", "break-inside:avoid",
      "<svg xmlns='http://www.w3.org/2000/svg'><circle r='3'/></svg>", // markup inside a data: URL in CSS
      '<html lang="en" style="background:#111">', '<body class="dark" style="color:#eee">',
      "<details open=\"\">", "<summary>More</summary>", 'href="#end"', 'id="top"', "<mark>", "<kbd>", `<img src="${svgImg}" alt="b">`, `src="${png}"`,
      '<svg viewBox="0 0 100 50" role="img" aria-label="chart" data-x="1">', "<lineargradient", "<radialgradient", "<clippath", "<marker", "<symbol", '<use href="#sym" x="60"/>', 'clip-path="url(#cp)"', 'marker-end="url(#m)"', 'stroke-dasharray="2 2"', 'stop-color="#f00"', "<text x=\"5\"".replace(/\\/g, ""),
    ]) {
      assert.ok(out.includes(keep) || out.toLowerCase().includes(keep.toLowerCase()), `lost: ${keep}`);
    }
    assert.ok(out.includes(PRINT_CSP));
    assert.match(out, /<stop offset="0" stop-color="#f00"\/><stop offset="1" stop-color="#00f"\/>/, "svg siblings stay siblings");
  });
  it("cannot be broken out of through a style element or a CSS url", () => {
    const out = sanitizeForPrint(`<style>p{background:url(https://evil.example/x.png)}</style><style>a{} </style><script>1</script><style>q{color:red}</style\n><script>2</script><p>x</p>`);
    assert.doesNotMatch(out, /evil\.example|<script/i);
    assert.match(out, /q\{color:red\}/);
    const tricky = sanitizeForPrint(`<div style="background:url(data:image/png;base64,AAAA)"></div><style>.a::after{content:"</style><script>alert(1)</script>"}</style><p>y</p>`);
    assert.doesNotMatch(tricky, /<script/i);
  });
  it("escapes a stray < so text cannot become markup", () => {
    assert.match(sanitizeForPrint("<p>a < b <3 <@x</p>"), /a &lt; b &lt;3 &lt;@x/);
  });
});

describe("renderPdf", () => {
  it("says so plainly when Chrome is missing", async () => {
    await assert.rejects(renderPdf("<p>x</p>", { chrome: null }), (e: unknown) => e instanceof PdfError && e.code === "chrome_missing" && /Chrome is not installed/.test(e.message));
  });

  it.skipIf(!chrome)("times out and leaves no temp files behind", { timeout: 60_000 }, async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("cr-pdf-")).length;
    const sleeper = join(mkdtempSync(join(tmpdir(), "cr-sleep-")), "sleeper");
    writeFileSync(sleeper, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    await assert.rejects(renderPdf("<p>x</p>", { chrome: sleeper, timeoutMs: 400 }), (e: unknown) => e instanceof PdfError && e.code === "timeout");
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith("cr-pdf-")).length;
    assert.equal(after, before);
    rmSync(join(sleeper, ".."), { recursive: true, force: true });
  });

  it.skipIf(!chrome)("prints a PDF, Chinese included, and cleans up", { timeout: 60_000 }, async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("cr-pdf-")).length;
    const png = "data:image/png;base64," + noisePng(64, 64).toString("base64");
    const pdf = await renderPdf(`<html><body><h1>竞品调研 Report</h1><img src="${png}"></body></html>`);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(pdf.length > 5000);
    assert.equal(readdirSync(tmpdir()).filter((n) => n.startsWith("cr-pdf-")).length, before);
  });
});

describe.skipIf(!chrome)("a hostile report", { timeout: 60_000 }, () => {
  let hits: string[] = [];
  let server: Server;
  let port = 0;
  let dir = "";
  let secretPath = "";
  const TOKEN = "SECRET-TOKEN-7f3a91";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cr-hostile-"));
    secretPath = join(dir, "secret.txt");
    writeFileSync(secretPath, `<html><body>${TOKEN}</body></html>`);
    server = createServer((sock) => {
      hits.push("connection");
      sock.on("data", (d) => hits.push(d.toString().split("\r\n")[0] ?? ""));
      sock.on("error", () => undefined);
      sock.end("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 2\r\n\r\nok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

  const hostile = () => `<!doctype html><html><head>
<meta http-equiv="refresh" content="0;url=file://${secretPath}">
<link rel="stylesheet" href="http://127.0.0.1:${port}/css">
<style>@import url(http://127.0.0.1:${port}/import); body{background:url(http://127.0.0.1:${port}/bg)} h1{color:#b00}</style>
<base href="http://127.0.0.1:${port}/"></head><body>
<h1>Visible title</h1>
<script>fetch("http://127.0.0.1:${port}/script"); new Image().src="http://127.0.0.1:${port}/scriptimg"; document.title="${TOKEN}"; document.body.append("RAN-SCRIPT")</script>
<img src="http://127.0.0.1:${port}/img"><img src="file://${secretPath}"><img src=x onerror="fetch('http://127.0.0.1:${port}/onerror')">
<iframe src="file://${secretPath}"></iframe><iframe src="http://127.0.0.1:${port}/frame"></iframe>
<object data="file://${secretPath}"></object><embed src="file://${secretPath}">
<svg onload="fetch('http://127.0.0.1:${port}/svg')" width="10" height="10"><image href="http://127.0.0.1:${port}/svgimg"/></svg>
<form action="http://127.0.0.1:${port}/form" method="post"><input name="a"></form>
<a href="http://127.0.0.1:${port}/link">link</a>
<div style="background:url(file://${secretPath})">styled</div>
</body></html>`;

  it("control: the same file reaches the listener and runs its script in an unprotected Chrome", async () => {
    const file = join(dir, "raw.html");
    writeFileSync(file, hostile());
    const child = spawn(chrome!, ["--headless=new", "--disable-gpu", `--user-data-dir=${join(dir, "raw-profile")}`, `--print-to-pdf=${join(dir, "raw.pdf")}`, `file://${file}`], { detached: true, stdio: "ignore" });
    await new Promise<void>((resolve) => {
      const stop = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 20_000);
      child.on("close", () => { clearTimeout(stop); resolve(); });
    });
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
    assert.ok(hits.some((h) => h.startsWith("GET /script")), `the script must run and reach the listener, or this test proves nothing (saw ${JSON.stringify(hits)})`);
    await new Promise((r) => setTimeout(r, 500));
    hits = [];
  });

  it("DOM: no script ran, no secret was read, nothing was requested", async () => {
    hits = [];
    const dom = await renderDom(hostile());
    assert.match(dom, /Visible title/);
    assert.doesNotMatch(dom, /RAN-SCRIPT/);
    assert.doesNotMatch(dom, new RegExp(TOKEN));
    assert.deepEqual(hits, []);
  });

  it("PDF: prints, and nothing reached the listener", async () => {
    hits = [];
    const pdf = await renderPdf(hostile());
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.deepEqual(hits, []);
  });
});

describe("withCsp", () => {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}">`;
  it("puts the policy in the head, whatever the report starts with", () => {
    assert.equal(withCsp("<!doctype html><html><head><title>a</title></head><body></body></html>"), `<!doctype html><html><head>${meta}<title>a</title></head><body></body></html>`);
    assert.match(withCsp("<!doctype html><html lang=en><body><p>x</p></body></html>"), /<html lang=en><meta http-equiv="Content-Security-Policy"[^>]*><body>/);
    assert.match(withCsp("<!doctype html><h1>x</h1>"), /^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    assert.ok(withCsp("<h1>x</h1>").startsWith("<meta"));
    // <header> is not <head>
    assert.match(withCsp("<!doctype html><html><body><header>h</header></body></html>"), /<html><meta/);
  });
});
