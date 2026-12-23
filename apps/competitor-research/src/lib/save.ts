// The save_research rules, kept apart from the action wrapper so they can be tested.
import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { inlineImages } from "./inline.js";
import { withCsp } from "./sanitize.js";
import {
  StoreError,
  checkId,
  checkTransition,
  createResearch,
  folderOf,
  insideFolder,
  readMeta,
  writeMeta,
  type Meta,
  type Status,
} from "./store.js";

export interface SaveInput {
  id?: string;
  status?: Status;
  statusLine?: string;
  title?: string;
  conclusion?: string;
  cover?: string;
  reportPath?: string;
}

export interface SaveResult {
  id: string;
  folder: string;
  status: Status;
  reportSaved?: boolean;
  images?: number;
  bytes?: number;
}

const COVER_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export function saveResearch(root: string, input: SaveInput, ctx: { sessionId?: string; now?: Date } = {}): SaveResult {
  const now = ctx.now ?? new Date();
  const statusLine = input.statusLine?.trim().slice(0, 300);

  // Create.
  if (!input.id) {
    if (input.status && input.status !== "running") throw new StoreError("A new research starts as running. Call save_research without an id and with a title first.");
    if (!input.title?.trim()) throw new StoreError("title is required to create a research. Give a short working title; you can change it when you save the report.");
    const meta = createResearch(root, { title: input.title, statusLine, sessionId: ctx.sessionId }, now);
    return { id: meta.id, folder: folderOf(root, meta.id), status: "running" };
  }

  const id = checkId(input.id);
  const meta = readMeta(root, id);
  if (!meta) throw new StoreError(`No research with id ${id}. Create one first by calling save_research without an id.`);
  const folder = folderOf(root, id);
  const status: Status = input.status ?? meta.status;
  checkTransition(meta.status, status);

  const next: Meta = { ...meta, updatedAt: now.toISOString() };
  if (ctx.sessionId) next.sessionId = ctx.sessionId; // the chat the work is in now, so "Ask or edit" reopens the latest one
  if (input.title?.trim()) next.title = input.title.trim().slice(0, 200);

  if (status === "running" || status === "waiting") {
    if (status === "waiting" && !statusLine) throw new StoreError("statusLine is required when waiting: say in one sentence what the user needs to do.");
    next.status = status;
    if (statusLine !== undefined) next.statusLine = statusLine;
    writeMeta(root, next);
    return { id, folder, status };
  }

  // Done: the finished report.
  const missing: string[] = [];
  if (!input.title?.trim() && meta.status !== "done") missing.push("title (the report's own title, as the history shows it)");
  if (!input.conclusion?.trim()) missing.push("conclusion (one sentence)");
  if (!input.cover?.trim() && !next.cover) missing.push("cover (path of one screenshot)");
  if (!input.reportPath?.trim()) missing.push("reportPath (the HTML file you wrote)");
  if (missing.length) throw new StoreError(`To save a finished report, also give: ${missing.join(", ")}.`);

  const reportFile = insideFolder(folder, input.reportPath!);
  if (!existsSync(reportFile) || !statSync(reportFile).isFile()) throw new StoreError(`Report file not found: ${input.reportPath}. Write the report HTML inside ${folder} first.`);
  insideFolder(realpathSync(folder), realpathSync(reportFile));
  if (![".html", ".htm"].includes(extname(reportFile).toLowerCase())) throw new StoreError("reportPath must be an .html file.");

  const coverRel = input.cover?.trim() || next.cover;
  const coverFile = insideFolder(folder, coverRel);
  if (!COVER_EXT.has(extname(coverFile).toLowerCase()) || !existsSync(coverFile)) {
    throw new StoreError(`cover must be an existing png, jpg, webp or gif file inside ${folder}, such as shots/home.png.`);
  }
  insideFolder(realpathSync(folder), realpathSync(coverFile));

  const source = readFileSync(reportFile, "utf8");
  const inlined = inlineImages(source, folder);
  if (inlined.screenshots === 0) {
    throw new StoreError(
      "The report embeds no screenshot, so it cannot be saved as done. Take screenshots of the product yourself, save them under shots/, " +
        'put each in the report as <img src="shots/name.png"> next to the finding it shows, then save again.',
    );
  }

  // The original (relative paths) stays as source.html, so an edit never has to open the heavy file.
  const sourceCopy = join(folder, "source.html");
  if (reportFile !== sourceCopy && reportFile !== join(folder, "report.html")) copyFileSync(reportFile, sourceCopy);
  writeFileSync(join(folder, "report.html.tmp"), withCsp(inlined.html));
  renameSync(join(folder, "report.html.tmp"), join(folder, "report.html"));

  next.status = "done";
  next.statusLine = "";
  next.conclusion = input.conclusion!.trim().slice(0, 400);
  next.cover = coverRel;
  next.title = (input.title?.trim() || next.title).slice(0, 200);
  next.doneAt = now.toISOString();
  writeMeta(root, next);
  return { id, folder, status: "done", reportSaved: true, images: inlined.images, bytes: inlined.bytes };
}
