import type { RomeAppApiHandler, RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { PdfError, renderPdf } from "../lib/pdf.js";
import { StoreError, checkId, dataRoot, deleteResearch, display, folderOf, insideFolder, listResearch, readMeta } from "../lib/store.js";

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function pdfName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "research";
  return base;
}

class ResearchApiHandler implements RomeAppApiHandler {
  constructor(private readonly ctx: RomeAppContext) {}

  async handle(request: RomeAppApiRequest): Promise<Response> {
    const [head, id, part] = request.path;
    const root = dataRoot();
    try {
      if (head !== "research") return json({ error: "not_found" }, 404);

      if (!id) {
        if (request.method === "GET") return json({ items: listResearch(root) });
        return json({ error: "method_not_allowed" }, 405);
      }
      checkId(id);
      const meta = readMeta(root, id);
      if (!meta) return json({ error: "No such research." }, 404);

      if (!part && request.method === "GET") return json(display(meta, Date.now(), root));
      if (!part && request.method === "DELETE") {
        deleteResearch(root, id);
        return json({ ok: true });
      }

      if (part === "report" && request.method === "GET") {
        const file = join(folderOf(root, id), "report.html");
        if (meta.status !== "done" || !existsSync(file)) return json({ error: "This research has no finished report yet." }, 404);
        return new Response(new Uint8Array(readFileSync(file)), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }

      if (part === "cover" && request.method === "GET") {
        if (!meta.cover) return json({ error: "no cover" }, 404);
        const file = insideFolder(folderOf(root, id), meta.cover);
        const type = IMAGE_TYPES[extname(file).toLowerCase()];
        if (!type || !existsSync(file)) return json({ error: "no cover" }, 404);
        return new Response(new Uint8Array(readFileSync(file)), { headers: { "content-type": type, "cache-control": "private, max-age=300" } });
      }

      if (part === "pdf" && request.method === "POST") {
        const file = join(folderOf(root, id), "report.html");
        if (meta.status !== "done" || !existsSync(file)) return json({ error: "This research has no finished report yet." }, 404);
        const pdf = await renderPdf(readFileSync(file, "utf8"));
        return new Response(new Uint8Array(pdf), {
          headers: {
            "content-type": "application/pdf",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(pdfName(meta.title))}.pdf`,
            "cache-control": "no-store",
          },
        });
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      if (err instanceof StoreError) return json({ error: err.message }, 400);
      if (err instanceof PdfError) return json({ error: err.message, code: err.code }, err.code === "chrome_missing" ? 501 : err.code === "timeout" ? 504 : 500);
      this.ctx.log.error("competitor-research api failed", { error: String(err) });
      return json({ error: "Something went wrong." }, 500);
    }
  }
}

export function createApiHandler(ctx: RomeAppContext): RomeAppApiHandler {
  return new ResearchApiHandler(ctx);
}
