// Turns a report that points at local screenshots into one self-contained file.
// The report is shown in a sandboxed iframe with an opaque origin, which cannot
// load files from the app, so every image has to travel inside the HTML.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname } from "node:path";
import { StoreError, insideFolder } from "./store.js";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_REPORT_BYTES = 60 * 1024 * 1024;
/** Smaller than this is an icon or a spacer, not a screenshot. */
export const MIN_SCREENSHOT_BYTES = 4 * 1024;

export interface InlineResult {
  html: string;
  /** Images embedded in the finished file, counting those that were already inline. */
  images: number;
  /** Of those, the ones large enough to be a screenshot. */
  screenshots: number;
  bytes: number;
}

const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /(\bsrc\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

function decodeBase64Length(dataUri: string): number {
  const comma = dataUri.indexOf(",");
  if (comma < 0) return 0;
  const body = dataUri.slice(comma + 1);
  return dataUri.slice(0, comma).includes(";base64") ? Math.floor((body.length * 3) / 4) : body.length;
}

function unescapeAttr(s: string): string {
  // In one pass, so text that decodes to an entity is not decoded a second time.
  return s.replace(/&(amp|quot|#39);/g, (_all, name: string) => (name === "amp" ? "&" : name === "quot" ? '"' : "'"));
}

/** Reads one local image, which must sit inside the research folder (symlinks included). */
function localImage(folder: string, ref: string): string {
  const lexical = insideFolder(folder, decodeLocal(ref));
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    throw new StoreError(`Image not found: ${ref}. Save the screenshot under ${folder}/shots/ and use a path relative to the research folder, such as shots/home.png.`);
  }
  insideFolder(realpathSync(folder), real);
  const mime = MIME[extname(real).toLowerCase()];
  if (!mime) throw new StoreError(`Image ${ref} is not a png, jpg, gif, webp or svg file.`);
  const size = statSync(real).size;
  if (size > MAX_IMAGE_BYTES) {
    throw new StoreError(`Image ${ref} is ${(size / 1048576).toFixed(1)} MB, over the ${MAX_IMAGE_BYTES / 1048576} MB limit. Take the screenshot again with a smaller window or without --full-page.`);
  }
  return `data:${mime};base64,${readFileSync(real).toString("base64")}`;
}

function decodeLocal(ref: string): string {
  const noQuery = ref.split(/[?#]/)[0] ?? ref;
  try {
    return decodeURIComponent(noQuery);
  } catch {
    return noQuery;
  }
}

export function inlineImages(html: string, folder: string): InlineResult {
  let images = 0;
  let screenshots = 0;
  const problems: string[] = [];
  const out = html.replace(IMG_TAG, (tag) => {
    const m = SRC_ATTR.exec(tag);
    if (!m) return tag;
    const ref = unescapeAttr(m[3] ?? m[4] ?? m[5] ?? "");
    let uri = ref;
    if (/^data:/i.test(ref)) {
      if (!/^data:image\//i.test(ref)) {
        problems.push(`an <img> carries a data: URI that is not an image`);
        return tag;
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(ref) && !/^file:/i.test(ref)) {
      problems.push(`${ref.slice(0, 80)} is a web address; download the picture into shots/ (the screenshot you took) and point at that file`);
      return tag;
    } else if (ref === "") {
      problems.push("an <img> has an empty src");
      return tag;
    } else {
      try {
        uri = localImage(folder, ref);
      } catch (err) {
        problems.push(err instanceof StoreError ? err.message : String(err));
        return tag;
      }
    }
    images += 1;
    if (decodeBase64Length(uri) >= MIN_SCREENSHOT_BYTES) screenshots += 1;
    return tag.replace(SRC_ATTR, (_all, pre: string) => `${pre}"${uri}"`);
  });
  if (problems.length) throw new StoreError(`The report has images that cannot be embedded:\n- ${problems.join("\n- ")}`);
  const bytes = Buffer.byteLength(out);
  if (bytes > MAX_REPORT_BYTES) {
    throw new StoreError(`The finished report is ${(bytes / 1048576).toFixed(0)} MB, over the ${MAX_REPORT_BYTES / 1048576} MB limit. Use fewer or smaller screenshots.`);
  }
  return { html: out, images, screenshots, bytes };
}
