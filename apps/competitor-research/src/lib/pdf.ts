// Prints a saved report to PDF with the machine's Chrome.
// The report is treated as untrusted: it is rebuilt by sanitizeForPrint (no scripts, frames,
// forms or outside links), carries a restrictive Content-Security-Policy, and Chrome runs
// with every request sent to a dead proxy (loopback included), a throwaway profile, and a time limit.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { sanitizeForPrint } from "./sanitize.js";

export class PdfError extends Error {
  constructor(
    readonly code: "chrome_missing" | "timeout" | "failed",
    message: string,
  ) {
    super(message);
  }
}

const NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
const MAC = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];

export function findChrome(path = process.env.PATH ?? ""): string | null {
  for (const dir of path.split(delimiter)) {
    for (const name of NAMES) {
      const p = join(dir, name);
      try {
        accessSync(p, constants.X_OK);
        return p;
      } catch {
        /* next */
      }
    }
  }
  return MAC.find((p) => existsSync(p)) ?? null;
}

export const HARDENING = [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-component-update",
  "--disable-features=Translate,MediaRouter",
  "--hide-scrollbars",
  // No network: every request, loopback addresses too, goes to a proxy that is not there.
  // (Scripts are removed by sanitizeForPrint and refused by the page's CSP. Turning scripting
  // off in Chrome itself stops it from printing.)
  "--proxy-server=http://127.0.0.1:9",
  "--proxy-bypass-list=<-loopback>",
];

// One print at a time keeps the machine light.
let queue: Promise<unknown> = Promise.resolve();

export interface ChromeRun {
  stdout: string;
  pdf?: Buffer;
}

async function run(html: string, mode: "pdf" | "dom", opts: { timeoutMs?: number; chrome?: string | null } = {}): Promise<ChromeRun> {
  const chrome = opts.chrome === undefined ? findChrome() : opts.chrome;
  if (!chrome) throw new PdfError("chrome_missing", "Google Chrome is not installed on this machine, so the PDF cannot be made. Install Google Chrome and try again.");
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const dir = mkdtempSync(join(tmpdir(), "cr-pdf-"));
  try {
    const input = join(dir, "in.html");
    const out = join(dir, "out.pdf");
    writeFileSync(input, sanitizeForPrint(html));
    const args = [
      ...HARDENING,
      `--user-data-dir=${join(dir, "profile")}`,
      ...(mode === "pdf" ? ["--no-pdf-header-footer", `--print-to-pdf=${out}`] : ["--dump-dom"]),
      `file://${input}`,
    ];
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
      const child = spawn(chrome, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.on("data", (d: Buffer) => { if (stdout.length < 8_000_000) stdout += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      }, timeoutMs);
      child.on("error", (e) => { clearTimeout(timer); reject(new PdfError("failed", `Could not start Chrome: ${e.message}`)); });
      child.on("close", (code) => {
        clearTimeout(timer);
        try { process.kill(-child.pid!, "SIGKILL"); } catch { /* group already gone */ }
        resolve({ code, stdout, stderr, timedOut });
      });
    });
    if (res.timedOut) throw new PdfError("timeout", `Making the PDF took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`);
    if (mode === "dom") return { stdout: res.stdout };
    if (!existsSync(out)) throw new PdfError("failed", `Chrome did not produce a PDF (exit ${res.code}). ${res.stderr.split("\n").filter((l) => !/dbus|bus\.cc/i.test(l)).slice(-2).join(" ").trim()}`);
    const pdf = readFileSync(out);
    if (pdf.subarray(0, 4).toString() !== "%PDF") throw new PdfError("failed", "Chrome produced a file that is not a PDF.");
    return { stdout: "", pdf };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function renderPdf(html: string, opts?: { timeoutMs?: number; chrome?: string | null }): Promise<Buffer> {
  const job = queue.then(() => run(html, "pdf", opts));
  queue = job.catch(() => undefined);
  return job.then((r) => r.pdf!);
}

/** The DOM Chrome ends up with for this report under the same restrictions. Used by the tests. */
export function renderDom(html: string, opts?: { timeoutMs?: number; chrome?: string | null }): Promise<string> {
  const job = queue.then(() => run(html, "dom", opts));
  queue = job.catch(() => undefined);
  return job.then((r) => r.stdout);
}
