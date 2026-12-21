// Match Latin aliases as whole words, including next to Chinese text.
// Keep this small vocabulary local to each independently packaged app.
const terms: [RegExp, string][] = [
  [/国际版抖音|抖音国际版|海外版抖音|\btik[ -]?tok\b/gi, "tiktok"],
  [/抖音|\bdou[ -]?yin\b/gi, "douyin"],
  [
    /小[红紅][书書薯]|\b(?:xiao[ -]?hong[ -]?shu|xhs|(?:little[ -]?)?red[ -]?(?:note|node|book))\b/gi,
    "xiaohongshu",
  ],
  [/哔哩哔哩|嗶哩嗶哩|b站|\bbili\b/gi, "bilibili"],
  [/即梦|即夢/g, "seedance seedream"],
  [/油管/g, "youtube"],
  [/推特/g, "twitter"],
  [/谷歌/g, "google"],
  [/快手/g, "kuaishou"],
  [/语音转文字|语音转写|語音轉文字|\b(?:speech to text|audio to text|asr|transcribe)\b/gi, "transcription"],
  [/视频统计|视频数据/g, "video stats"],
  [/视频|視頻|影片/g, "video"],
  [/笔记|筆記/g, "note"],
  [/评论|評論/g, "comments"],
  [/帖子|贴文|推文/g, "posts"],
  [/详情|詳情/g, "detail"],
  [/字幕|逐字稿|文案提取/g, "transcript"],
  [/用户资料|用户主页|个人主页|主页/g, "profile"],
  [/用户|作者/g, "user"],
  [/搜索|搜寻|搜尋|(?:^|\s)搜(?=\s|$)/g, "search"],
];

const shortNames = new Map([
  ["dy", "douyin"],
  ["tt", "tiktok"],
  ["yt", "youtube"],
  ["ytb", "youtube"],
  ["ks", "kuaishou"],
  ["ig", "instagram"],
  ["ins", "instagram"],
  ["x", "twitter"],
]);
const task =
  /^(?:videos?|notes?|comments?|posts?|details?|transcripts?|profiles?|users?|search|channels?|reels?|hashtags?)$/i;

export function catalogQuery(query: string) {
  let text = query.normalize("NFKC");
  for (const [pattern, term] of terms) text = text.replace(pattern, " " + term + " ");
  // Strip common filler only as standalone tokens after splitting known terms.
  const words = text
    .replace(/(?:^|\s)(?:的|获取|查询|查找|查看|查|提取|的相关)(?=\s|$)/g, " ")
    .trim()
    .split(/\s+/);
  // Keep ambiguous tokens literal outside a leading platform or "search <platform>".
  const index = words[0]?.toLowerCase() === "search" ? 1 : 0;
  const platform = shortNames.get(words[index]?.toLowerCase() ?? "");
  const next = words[index + 1];
  if (platform && (!next || task.test(next))) words[index] = platform;
  return words.join(" ") || query;
}

export function words(raw: string) {
  return [
    ...new Set(
      catalogQuery(raw.replace(/[._/-]+/g, " "))
        .toLowerCase()
        .replace(/\bcdance\b/g, "seedance")
        .replace(/\bcdream\b/g, "seedream")
        .replace(/文生图/g, " text image ")
        .replace(/图生视频/g, " image video ")
        .replace(/文生视频/g, " text video ")
        .replace(/文生\s*video/g, " text video ")
        .replace(/图生\s*video/g, " image video ")
        .replace(/统计|統計/g, " stats ")
        .replace(/播放量/g, " play count ")
        .replace(/完播率/g, " completion rate ")
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .map((x) => (/^(videos|notes|profiles|details|images|users)$/.test(x) ? x.slice(0, -1) : x)),
    ),
  ];
}
export function related(tokens: string[]) {
  if (tokens.includes("douyin") !== tokens.includes("tiktok"))
    return tokens.includes("douyin") ? "tiktok" : "douyin";
  return null;
}
