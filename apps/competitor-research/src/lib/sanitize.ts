// Rebuilds a report as inert HTML before it is printed to PDF. The report is
// untrusted: it may come from, or quote, web pages. Nothing from the original
// markup is passed through unchecked. The output is written from tokens, with a
// short list of tags and attributes, so what Chrome prints is only text, tables,
// figures, inline images and styles. Scripts, frames, forms, links to files and
// anything that loads from the network are dropped here, and a Content-Security-Policy
// and Chrome flags (see pdf.ts) say the same thing a second time.

// Inline SVG: shapes, paint servers, clipping, masks, markers, filters. No script, no foreignObject,
// no <image> (a picture comes in through <img> with a data: URL), <use> only with a #fragment.
const SVG_LIST =
  "svg g path rect circle ellipse line polyline polygon text tspan textpath defs lineargradient radialgradient stop pattern clippath mask marker symbol use " +
  "filter fegaussianblur feoffset feblend fecolormatrix fecomposite feflood femerge femergenode fedropshadow fecomponenttransfer fefunca fefuncb fefuncg fefuncr femorphology feturbulence fedisplacementmap " +
  "title desc";

const TAGS = new Set(
  ("a abbr article aside b blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer " +
    "h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q s samp section small span strong sub summary sup table " +
    "tbody td tfoot th thead time tr u ul var wbr address bdi bdo data hgroup meter progress rp rt ruby " +
    SVG_LIST).split(" "),
);
const VOID = new Set(["br", "hr", "img", "col", "wbr"]);
/** Elements whose content is not markup. The content is dropped, except style, which is collected. */
const RAW = new Set(["script", "style", "textarea", "title", "iframe", "xmp", "noembed", "noframes", "plaintext", "template", "object", "applet"]);

const GLOBAL_ATTRS = new Set(["class", "id", "lang", "dir", "title", "style", "role", "hidden", "translate", "tabindex"]);
const TAG_ATTRS: Record<string, string[]> = {
  a: ["href"],
  img: ["src", "alt", "width", "height", "decoding"],
  th: ["colspan", "rowspan", "align", "valign", "scope"],
  col: ["span"],
  colgroup: ["span"],
  ol: ["start", "reversed", "type"],
  li: ["value"],
  details: ["open", "name"],
  meter: ["value", "min", "max", "low", "high", "optimum"],
  progress: ["value", "max"],
  data: ["value"],
  td: ["colspan", "rowspan", "align", "valign", "headers"],
  time: ["datetime"],
};
const SVG_ATTRS = new Set(
  ("viewbox xmlns width height d fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray opacity fill-opacity stroke-opacity " +
    "x y cx cy r rx ry x1 x2 y1 y2 points transform font-size font-family font-weight text-anchor dominant-baseline offset stop-color stop-opacity " +
    "preserveaspectratio fill-rule clip-rule clip-path mask filter gradientunits gradienttransform fx fy fr spreadmethod patternunits patterncontentunits patterntransform " +
    "maskunits maskcontentunits clippathunits markerwidth markerheight markerunits refx refy orient marker-start marker-mid marker-end stroke-miterlimit stroke-dashoffset " +
    "letter-spacing word-spacing text-decoration rotate dx dy textlength lengthadjust startoffset vector-effect paint-order mix-blend-mode version " +
    "stddeviation in in2 result mode values type operator k1 k2 k3 k4 flood-color flood-opacity tablevalues slope intercept amplitude exponent offsetx basefrequency numoctaves seed scale " +
    "xchannelselector ychannelselector filterunits primitiveunits radius edgemode order kernelmatrix divisor bias targetx targety").split(" "),
);
const SVG_TAGS = new Set(SVG_LIST.split(" ").filter((t) => t !== "title" && t !== "desc"));

export const PRINT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'none'; connect-src 'none'; " +
  "frame-src 'none'; object-src 'none'; media-src 'none'; base-uri 'none'; form-action 'none'";

const ATTR = /[\s/]*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;

interface Tag {
  name: string;
  attrs: Map<string, string>;
  end: number;
  selfClosing: boolean;
}

function readTag(src: string, from: number): Tag | null {
  // from points at "<", followed by a letter.
  const m = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(src.slice(from, from + 40));
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  let i = from + m[0].length;
  const attrs = new Map<string, string>();
  for (;;) {
    let slash = false;
    while (i < src.length && /[\s/]/.test(src[i]!)) {
      slash = src[i] === "/";
      i++;
    }
    if (i >= src.length) return { name, attrs, end: src.length, selfClosing: false };
    if (src[i] === ">") return { name, attrs, end: i + 1, selfClosing: slash };
    ATTR.lastIndex = i;
    const a = ATTR.exec(src);
    if (!a || a.index !== i) {
      i++;
      continue;
    }
    const key = a[1]!.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, a[2] ?? a[3] ?? a[4] ?? "");
    i = ATTR.lastIndex;
  }
}

export function cleanCss(css: string): string {
  return css
    // Only the end of the style element could break out of it; markup inside a data: URL is data.
    .replace(/<\/(style)/gi, "<\\/$1")
    .replace(/@import[^;{]*;?/gi, "")
    .replace(/expression\s*\(/gi, "(")
    .replace(/-moz-binding\s*:/gi, "x:")
    .replace(/behavior\s*:/gi, "x:")
    // Only data: images and fonts can load. Dropping other urls makes the intent plain.
    // A #fragment points into the same page (SVG paint, clip-path, filter) and loads nothing.
    .replace(/url\(\s*(?!['"]?\s*(?:data:|#))(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, "none");
}

function escAttr(v: string): string {
  return v.replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function safeAttr(tag: string, key: string, value: string): string | null {
  if (key === "style") return cleanCss(value);
  if (GLOBAL_ATTRS.has(key) || /^(aria|data)-[a-z0-9_.-]+$/.test(key)) return value;
  if ((key === "href" || key === "xlink:href") && (tag === "use" || tag === "textpath")) return /^\s*#/.test(value) ? value : null;
  if (tag === "svg" && key.startsWith("xmlns")) return /^http:\/\/www\.w3\.org\//.test(value) ? value : null;
  if (tag === "a" && key === "href") return /^\s*(https?:|mailto:|#)/i.test(value) ? value : null;
  if (tag === "img" && key === "src") return /^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i.test(value) ? value : null;
  if (SVG_TAGS.has(tag) && SVG_ATTRS.has(key)) return value;
  if (TAG_ATTRS[tag]?.includes(key)) return value;
  return null;
}

export function sanitizeForPrint(src: string): string {
  const css: string[] = [];
  let title = "";
  const body: string[] = [];
  let htmlAttrs = "";
  let bodyAttrs = "";
  let i = 0;
  const n = src.length;

  const styleAttr = (attrs: Map<string, string>): string => (attrs.has("style") ? ` style="${escAttr(cleanCss(attrs.get("style")!))}"` : "");
  const pick = (attrs: Map<string, string>, allowed: string[]): string => {
    let s = "";
    for (const [k, v] of attrs) if (allowed.includes(k)) s += ` ${k}="${escAttr(v)}"`;
    return s;
  };

  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      body.push(src.slice(i));
      break;
    }
    if (lt > i) body.push(src.slice(i, lt));
    const next = src[lt + 1] ?? "";
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    if (next === "!" || next === "?") {
      const e = src.indexOf(">", lt);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (next === "/") {
      const m = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)[^>]*>?/.exec(src.slice(lt, lt + 200));
      if (!m) {
        body.push("&lt;");
        i = lt + 1;
        continue;
      }
      const name = m[1]!.toLowerCase();
      if (TAGS.has(name) && !VOID.has(name)) body.push(`</${name}>`);
      i = lt + m[0].length;
      continue;
    }
    if (!/[a-zA-Z]/.test(next)) {
      body.push("&lt;");
      i = lt + 1;
      continue;
    }
    const tag = readTag(src, lt);
    if (!tag) {
      body.push("&lt;");
      i = lt + 1;
      continue;
    }
    i = tag.end;
    if (tag.name === "html") {
      htmlAttrs = pick(tag.attrs, ["lang", "dir", "class", "id"]) + styleAttr(tag.attrs);
      continue;
    }
    if (tag.name === "body") {
      bodyAttrs = pick(tag.attrs, ["class", "lang", "dir", "id"]) + styleAttr(tag.attrs);
      continue;
    }
    if (RAW.has(tag.name)) {
      const close = new RegExp(`</${tag.name}[\\s/>]`, "i");
      const rest = src.slice(i);
      const m = close.exec(rest);
      const content = m ? rest.slice(0, m.index) : rest;
      if (tag.name === "style") css.push(cleanCss(content));
      if (tag.name === "title" && !title) title = content.trim().slice(0, 300).replaceAll("<", "&lt;"); // a title holds text only
      if (!m) {
        i = n;
      } else {
        const e = src.indexOf(">", i + m.index);
        i = e < 0 ? n : e + 1;
      }
      continue;
    }
    if (!TAGS.has(tag.name)) continue; // unknown tag: drop the tag, keep what it wraps (which is filtered the same way)
    let out = `<${tag.name}`;
    let drop = false;
    for (const [k, v] of tag.attrs) {
      const s = safeAttr(tag.name, k, v);
      if (s === null) {
        if (tag.name === "img" && k === "src") drop = true;
        continue;
      }
      out += ` ${k}="${escAttr(s)}"`;
    }
    if (drop) continue; // an image that is not an inline picture is removed
    // <stop/> and <rect/> only end where they say in SVG; without the slash the next sibling would nest inside.
    body.push(out + (tag.selfClosing && SVG_TAGS.has(tag.name) ? "/>" : ">"));
  }

  return (
    `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}">` +
    (title ? `<title>${title}</title>` : "") +
    `<style>*{-webkit-print-color-adjust:exact;print-color-adjust:exact}\n${css.join("\n")}</style></head><body${bodyAttrs}>${body.join("")}</body></html>`
  );
}

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${PRINT_CSP}">`;

/**
 * Puts the same policy into a saved report, so the page in the app's frame cannot load anything from the
 * network either (scripts are already off there). The meta goes right after the opening head, html or doctype
 * tag, which puts it in the head whatever the report looks like. Nothing else of the report is changed.
 */
export function withCsp(html: string): string {
  if (html.includes(CSP_META)) return html;
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + CSP_META + html.slice(m.index + m[0].length);
  }
  return CSP_META + html;
}
