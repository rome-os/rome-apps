type Json = Record<string, unknown>;
export type Media = { kind: "video" | "audio" | "image"; url: string };
export type Summary = {
  title?: string;
  author?: string;
  stats: { name: "plays" | "likes" | "comments" | "shares" | "saves"; value: number }[];
  media: Media[];
};
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

// API Hub stores the first part of a very large response. Close the cut JSON so that
// its complete fields stay readable. Returns undefined if nothing can be recovered.
export function repairJson(text: string): unknown {
  const stack: string[] = [];
  const cuts: { at: number; close: string }[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") {
      stack.push(c === "{" ? "}" : "]");
      cuts.push({ at: i + 1, close: [...stack].reverse().join("") });
    } else if (c === "}" || c === "]") stack.pop();
    else if (c === ",") cuts.push({ at: i, close: [...stack].reverse().join("") });
    if (cuts.length > 8) cuts.shift();
  }
  for (const { at, close } of cuts.reverse()) {
    try {
      return JSON.parse(text.slice(0, at) + close);
    } catch {
      /* Try the previous complete value. */
    }
  }
  return undefined;
}
export function unwrap(data: unknown): { value: unknown; truncated: boolean } {
  if (!isObject(data) || data.truncated !== true || typeof data.preview !== "string")
    return { value: data, truncated: false };
  return { value: repairJson(data.preview) ?? data.preview, truncated: true };
}

// Provider content is untrusted. Only plain web links may become clickable, always over HTTPS.
export function webUrl(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    url.protocol = "https:";
    return url.href;
  } catch {
    return;
  }
}
function firstUrl(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const v of value) {
      const url = firstUrl(v);
      if (url) return url;
    }
    return;
  }
  return isObject(value) ? (firstUrl(value.url_list) ?? webUrl(value.url)) : webUrl(value);
}

// Lists have no single subject. Follow objects only, so a search page is never
// summarized as if its first row were the whole answer.
function* objects(root: unknown): Generator<Json> {
  const queue = [root];
  for (let i = 0; i < queue.length && i < 400; i++) {
    const value = queue[i];
    if (!isObject(value)) continue;
    yield value;
    queue.push(...Object.values(value));
  }
}
const pick = <T>(row: Json, keys: string[], read: (v: unknown) => T | undefined) => {
  for (const key of keys) {
    const value = read(row[key]);
    if (value !== undefined) return value;
  }
};
const string = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const count = (v: unknown) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};
const statKeys = [
  ["plays", ["play_count", "playCount", "view_count", "viewCount", "views"]],
  ["likes", ["digg_count", "diggCount", "like_count", "likeCount", "liked_count", "likes"]],
  ["comments", ["comment_count", "commentCount", "comments_count", "comments"]],
  ["shares", ["share_count", "shareCount", "shares"]],
  ["saves", ["collect_count", "collectCount", "collected_count", "saves"]],
] as const;

export function summarize(data: unknown): Summary | null {
  const { value } = unwrap(data);
  const title = ["title", "desc", "caption"];
  const people = ["author", "user", "owner", "channel"];
  const media: Media[] = [];
  let subject: Json | undefined;
  for (const row of objects(value)) {
    const described = pick(row, title, string);
    const detailed = ["video", "statistics", "stats", ...people].some((k) => isObject(row[k]));
    if (!subject && described && detailed) subject = row;
  }
  const add = (kind: Media["kind"], url: string | undefined) => {
    if (url && !media.some((m) => m.url === url)) media.push({ kind, url });
  };
  for (const row of objects(subject ?? value)) {
    // One playable link is enough. Alternate bitrates repeat the same video.
    if (!media.some((m) => m.kind === "video"))
      add(
        "video",
        pick(
          isObject(row.video) ? row.video : row,
          ["play_addr", "playAddr", "video_url", "videoUrl", "download_addr", "downloadAddr"],
          firstUrl,
        ) ??
          (typeof row.video === "string" ? webUrl(row.video) : undefined) ??
          (isObject(row.video) ? webUrl(row.video.url) : undefined),
      );
    if (Array.isArray(row.images)) for (const image of row.images.slice(0, 12)) add("image", firstUrl(image));
    if (isObject(row.audio)) add("audio", webUrl(row.audio.url));
  }
  if (!subject) return media.length ? { stats: [], media } : null;
  const author = pick(subject, people, (v) =>
    isObject(v) ? pick(v, ["nickname", "name", "username", "unique_id", "title"], string) : string(v),
  );
  const numbers = pick(subject, ["statistics", "stats"], (v) => (isObject(v) ? v : undefined)) ?? subject;
  return {
    title: pick(subject, title, string),
    author,
    stats: statKeys.flatMap(([name, keys]) => {
      const n = pick(numbers, [...keys], count);
      // Several platforms report zero plays when they withhold the number.
      return n === undefined || (name === "plays" && !n) ? [] : [{ name, value: n }];
    }),
    media,
  };
}

// The published input contract may carry a sample value. Show it as a hint only.
export function exampleInput(schema: unknown, name: string) {
  if (!isObject(schema)) return;
  for (const part of [schema.queryParams, schema.body, schema.properties, schema]) {
    const field = isObject(part) ? part[name] : undefined;
    const example = isObject(field) ? field.example : undefined;
    if (typeof example === "string" || typeof example === "number") return String(example).slice(0, 120);
  }
}
