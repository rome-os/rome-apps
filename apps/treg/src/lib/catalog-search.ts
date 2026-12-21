// Match Latin aliases as whole words, including next to Chinese text.
// Keep this small vocabulary local to each independently packaged app.
const terms: [RegExp, string][] = [
  [/国际版抖音|抖音国际版|海外版抖音|\b(?:tik[ -]?tok|tt)\b/gi, "tiktok"],
  [/抖音|\b(?:dou[ -]?yin|dy)\b/gi, "douyin"],
  [/小[红紅][书書薯]|\b(?:xiao[ -]?hong[ -]?shu|xhs|(?:little[ -]?)?red[ -]?(?:note|node|book))\b/gi, "xiaohongshu"],
  [/哔哩哔哩|嗶哩嗶哩|b站|\bbili\b/gi, "bilibili"],
  [/油管|\b(?:yt|ytb)\b/gi, "youtube"],
  [/推特|\bx\b/gi, "twitter"],
  [/谷歌/g, "google"],
  [/快手|\bks\b/gi, "kuaishou"],
  [/\b(?:ig|ins)\b/gi, "instagram"],
  [/视频|視頻|影片/g, "video"],
  [/笔记|筆記/g, "note"],
  [/评论|評論/g, "comments"],
  [/帖子|贴文|推文/g, "posts"],
  [/详情|詳情/g, "detail"],
  [/字幕|逐字稿|文案提取/g, "transcript"],
  [/用户资料|用户主页|个人主页|主页/g, "profile"],
  [/用户|作者/g, "user"],
  [/搜索|搜寻|搜尋|搜/g, "search"],
];

export function catalogQuery(query: string) {
  let text = query.normalize("NFKC");
  for (const [pattern, term] of terms) text = text.replace(pattern, " " + term + " ");
  // Strip common filler only as standalone tokens after splitting known terms.
  return (
    text
      .replace(/(?:^|\s)(?:的|获取|查询|查找|查看|查|提取|的相关)(?=\s|$)/g, " ")
      .replace(/\s+/g, " ")
      .trim() || query
  );
}

export async function searchCatalog<T extends { id: string; supported: boolean }>(
  query: string,
  limit: number,
  lookup: (text: string, count: number) => Promise<T[]>,
) {
  const text = catalogQuery(query);
  const douyin = /\bdouyin\b/.test(text);
  const tiktok = /\btiktok\b/.test(text);
  const related = douyin === tiktok ? undefined : douyin ? "tiktok" : "douyin";
  const alternate = related && text.replace(/\b(douyin|tiktok)\b/g, related);
  // A second catalog lookup is optional. Never replace or retry the primary one.
  const [primary, extra] = await Promise.all([
    lookup(text, Math.max(limit, 8)),
    alternate && limit > 1 ? lookup(alternate, 8).catch(() => []) : [],
  ]);
  const seen = new Set<string>();
  const direct: T[] = [];
  const suggestions: (T & { relatedPlatform: string })[] = [];
  for (const [index, item] of [...primary, ...extra].entries()) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const platform = item.id.match(/(?:^|[./-])(douyin|tiktok)(?=[./-]|$)/i)?.[1]?.toLowerCase();
    if (related && platform === related) suggestions.push({ ...item, relatedPlatform: related });
    else if (index < primary.length) direct.push(item);
  }
  // Keep provider ranking within each group. Always leave room for the requested platform.
  const supportedFirst = (a: T, b: T) => Number(b.supported) - Number(a.supported);
  const reserved = Math.min(3, Math.floor(limit / 2));
  const count = Math.min(suggestions.length, Math.max(limit - direct.length, reserved));
  return [...direct.sort(supportedFirst).slice(0, limit - count), ...suggestions.sort(supportedFirst).slice(0, count)];
}
