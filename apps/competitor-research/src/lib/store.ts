// One folder per research under the app's data dir. No database.
//   <id>/meta.json   title, status, one-sentence conclusion, cover, session id
//   <id>/report.html the finished report, a single self-contained file
//   <id>/source.html the report as the agent wrote it, with relative image paths (what edits start from)
//   <id>/notes.md    raw observations
//   <id>/shots/      screenshots
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep, relative, isAbsolute } from "node:path";

export type Status = "running" | "waiting" | "done";

export interface Meta {
  id: string;
  title: string;
  status: Status;
  statusLine: string;
  conclusion: string;
  /** Path of the cover image inside the research folder, e.g. shots/home.png. */
  cover: string;
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string;
}

/** A research that says "running" but has not reported for this long is shown as stopped. */
export const STALE_AFTER_MS = 30 * 60 * 1000;

export class StoreError extends Error {}

export const ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;

export function dataRoot(): string {
  const profile = process.env.ROME_PROFILE || "default";
  return join(homedir(), ".rome", profile, "apps", "data", "competitor-research");
}

export function checkId(id: unknown): string {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new StoreError("Invalid research id.");
  return id;
}

/** The folder of a research. The id is validated, so the path cannot leave the data root. */
export function folderOf(root: string, id: string): string {
  const dir = resolve(root, checkId(id));
  if (relative(root, dir).startsWith("..") || isAbsolute(relative(root, dir))) throw new StoreError("Invalid research id.");
  return dir;
}

/**
 * A path inside a research folder, given relative to it or absolute. Anything that
 * resolves outside the folder (.., absolute elsewhere, file: URLs to elsewhere) is refused.
 */
export function insideFolder(folder: string, p: string): string {
  const raw = p.startsWith("file://") ? decodeURIComponent(new URL(p).pathname) : p;
  const full = resolve(folder, raw);
  const rel = relative(folder, full);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
    throw new StoreError(`Path ${p} is outside the research folder ${folder}. Keep files under that folder.`);
  }
  return full;
}

export function newId(now = new Date()): string {
  const d = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `${d}-${randomBytes(3).toString("hex")}`;
}

export function readMeta(root: string, id: string): Meta | null {
  try {
    const m = JSON.parse(readFileSync(join(folderOf(root, id), "meta.json"), "utf8")) as Meta;
    return m && m.id === id ? m : null;
  } catch {
    return null;
  }
}

export function writeMeta(root: string, meta: Meta): void {
  const dir = folderOf(root, meta.id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, "meta.json.tmp");
  writeFileSync(tmp, JSON.stringify(meta, null, 2));
  renameSync(tmp, join(dir, "meta.json"));
}

export function createResearch(root: string, input: { title: string; statusLine?: string; sessionId?: string }, now = new Date()): Meta {
  const title = input.title.trim();
  if (!title) throw new StoreError("title is required to create a research.");
  const id = newId(now);
  const iso = now.toISOString();
  const meta: Meta = {
    id,
    title: title.slice(0, 200),
    status: "running",
    statusLine: (input.statusLine ?? "").trim().slice(0, 300),
    conclusion: "",
    cover: "",
    sessionId: input.sessionId ?? "",
    createdAt: iso,
    updatedAt: iso,
    doneAt: "",
  };
  mkdirSync(join(folderOf(root, id), "shots"), { recursive: true });
  writeFileSync(join(folderOf(root, id), "notes.md"), `# ${meta.title}\n\n`);
  writeMeta(root, meta);
  return meta;
}

/**
 * Status rules. A research starts running. It moves freely between running and
 * waiting, and ends as done. A done research can be saved as done again (an edit
 * overwrites its report) but is never put back to running or waiting.
 */
export function checkTransition(from: Status, to: Status): void {
  if (from === "done" && to !== "done") {
    throw new StoreError("This research already has a saved report. To change it, edit source.html and save again with status done; it overwrites the report.");
  }
}

export interface DisplayItem {
  id: string;
  title: string;
  /** What the history shows: stopped is a running research that has gone quiet. */
  state: "running" | "waiting" | "stopped" | "done";
  statusLine: string;
  conclusion: string;
  cover: boolean;
  sessionId: string;
  /** Where the research lives on disk, so a chat can be pointed at it. */
  folder: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string;
}

export function display(meta: Meta, now = Date.now(), root = ""): DisplayItem {
  const quiet = now - Date.parse(meta.updatedAt) > STALE_AFTER_MS;
  const state = meta.status === "running" && quiet ? "stopped" : meta.status;
  return {
    id: meta.id,
    title: meta.title,
    state,
    statusLine: meta.statusLine,
    conclusion: meta.conclusion,
    cover: !!meta.cover && meta.status === "done",
    sessionId: meta.sessionId,
    folder: root ? join(root, meta.id) : "",
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    doneAt: meta.doneAt,
  };
}

/** Running and waiting items first (newest activity first), then finished ones, newest first. */
export function listResearch(root: string, now = Date.now()): DisplayItem[] {
  if (!existsSync(root)) return [];
  const items: DisplayItem[] = [];
  for (const name of readdirSync(root)) {
    if (!ID_RE.test(name)) continue;
    const meta = readMeta(root, name);
    if (meta) items.push(display(meta, now, root));
  }
  const live = (i: DisplayItem) => i.state !== "done";
  return items.sort((a, b) => {
    if (live(a) !== live(b)) return live(a) ? -1 : 1;
    const ka = live(a) ? a.updatedAt : a.doneAt || a.updatedAt;
    const kb = live(b) ? b.updatedAt : b.doneAt || b.updatedAt;
    return kb.localeCompare(ka);
  });
}

export function deleteResearch(root: string, id: string): boolean {
  const dir = folderOf(root, id);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}
