import type { Candidate } from "../lib/catalog";
import type { Translate } from "./helpers";

// Keys come from external catalogs, so never resolve them through the prototype.
const own = <T>(table: Record<string, T>, key: string) =>
  Object.hasOwn(table, key) ? table[key] : undefined;

const brands: Record<string, string> = {
  monid: "Monid",
  tikhub: "TikHub",
  justoneapi: "JustOneAPI",
  scrapecreators: "ScrapeCreators",
  anyapi: "AnyAPI",
};
export const brand = (name: string) => own(brands, name.toLowerCase()) ?? name;

type Route = { gateway: string; provider: string };
// The account that pays comes first, then the service behind it when it is known and different.
export function brandLabel({ gateway, provider }: Route) {
  const hidden = ["unknown", "dynamic", gateway].includes(provider.toLowerCase());
  return hidden ? brand(gateway) : brand(gateway) + " & " + brand(provider);
}

const platforms: Record<string, [zh: string, en: string]> = {
  douyin: ["抖音", "Douyin"],
  tiktok: ["TikTok", "TikTok"],
  xiaohongshu: ["小红书", "Xiaohongshu"],
  bilibili: ["B 站", "Bilibili"],
  youtube: ["YouTube", "YouTube"],
  instagram: ["Instagram", "Instagram"],
  reddit: ["Reddit", "Reddit"],
  x: ["X", "X"],
  twitter: ["X", "X"],
  google: ["Google", "Google"],
  kuaishou: ["快手", "Kuaishou"],
};
const tasks: Record<string, [zh: string, en: string]> = {
  "video.detail": ["视频详情", "video details"],
  "post.detail": ["帖子详情", "post details"],
  "note.detail": ["笔记详情", "note details"],
  "video.comments": ["视频评论", "video comments"],
  "post.comments": ["帖子评论", "post comments"],
  "note.comments": ["笔记评论", "note comments"],
  "video.transcript": ["视频字幕", "video transcript"],
  "search.videos": ["视频搜索", "video search"],
  "search.posts": ["帖子搜索", "post search"],
  "search.notes": ["笔记搜索", "note search"],
  "search.users": ["用户搜索", "user search"],
  "user.profile": ["用户资料", "user profile"],
  "user.videos": ["用户视频", "user videos"],
  "user.posts": ["用户帖子", "user posts"],
  "user.notes": ["用户笔记", "user notes"],
  "user.reels": ["用户 Reels", "user Reels"],
  "channel.videos": ["频道视频", "channel videos"],
  "hashtag.posts": ["话题帖子", "hashtag posts"],
  "serp.organic": ["网页搜索", "web search"],
};
export function taskLabel(operation: string, t: Translate) {
  const [head, ...rest] = operation.split(".");
  const platform = own(platforms, head!),
    task = own(tasks, rest.join("."));
  if (!platform || !task) return null;
  return t(platform[0] + (/[\w]$/.test(platform[0]) ? " " : "") + task[0], platform[1] + " " + task[1]);
}

// The catalog describes a routed tool as "routed: best of N providers". Say what that means instead.
function routedLabel(e: Pick<Candidate, "gateway" | "provider" | "name">, t: Translate) {
  if (e.provider !== "dynamic") return null;
  const count = e.name.match(/best of (\d+) providers/i)?.[1];
  return count
    ? t(
        `${brand(e.gateway)} 从 ${count} 家提供方中自动选择`,
        `${brand(e.gateway)} picks from ${count} providers`,
      )
    : t(`${brand(e.gateway)} 自动选择提供方`, `${brand(e.gateway)} picks the provider`);
}
// One title and one line of explanation. The catalog often words its name and summary almost alike.
export function headings(e: Candidate, t: Translate) {
  const task = taskLabel(e.operation, t),
    routed = routedLabel(e, t);
  if (task) return { title: task, subtitle: routed ?? e.name };
  if (routed) return { title: e.operation, subtitle: routed };
  // Some listings have no display name and fall back to their URL path.
  if (e.name.startsWith("/")) return { title: e.operation, subtitle: e.description };
  return { title: e.name, subtitle: e.description === e.name ? "" : e.description };
}

export function access(e: Candidate, t: Translate) {
  switch (e.availability) {
    case "callable":
      return {
        variant: "success",
        label: t("可运行", "Ready"),
        hint: t("已接入平台，可以直接运行。", "The platform is connected. You can run this now."),
      } as const;
    case "connect":
      return {
        variant: "info",
        label: t("需接入 ", "Connect ") + brand(e.gateway),
        hint: t("填入该平台的密钥后即可运行。", "Add a key for this platform to run it."),
      } as const;
    case "blocked":
      return {
        variant: "warning",
        label: t("预算拦截", "Blocked by budget"),
        hint: t("当前预算设置不允许这次调用。", "Your budget settings do not allow this call."),
      } as const;
    default:
      return {
        variant: "muted",
        label: t("仅供查阅", "Reference only"),
        hint: t(
          "API Hub 尚未核实它的参数和计费，暂不能在这里运行。",
          "API Hub has not verified its inputs and billing, so it cannot run here yet.",
        ),
      } as const;
  }
}

const fields: Record<string, [zh: string, en: string]> = {
  url: ["链接", "Link"],
  share_url: ["分享链接", "Share link"],
  limit: ["数量", "Limit"],
  username: ["用户名", "Username"],
  user_id: ["用户 ID", "User ID"],
  sec_uid: ["用户 sec_uid", "User sec_uid"],
  channel_id: ["频道 ID", "Channel ID"],
  note_id: ["笔记 ID", "Note ID"],
  post_id: ["帖子 ID", "Post ID"],
  hashtag: ["话题", "Hashtag"],
  country: ["国家或地区", "Country"],
  region: ["地区", "Region"],
  language: ["语言", "Language"],
  sort: ["排序", "Sort"],
  search_type: ["搜索类型", "Search type"],
  prompt: ["提示词", "Prompt"],
};
for (const name of ["video_id", "aweme_id", "itemId", "bv_id", "bvid"])
  fields[name] = ["视频 ID", "Video ID"];
for (const name of ["q", "query", "keyword"]) fields[name] = ["关键词", "Keywords"];
for (const name of ["cursor", "after", "continuation_token"])
  fields[name] = ["翻页标记（首页留空）", "Page cursor (blank for the first page)"];
export function fieldLabel(name: string, t: Translate) {
  const label = own(fields, name);
  return label ? t(...label) : name;
}

// What the caller must have at hand. This is what tells otherwise similar routes apart.
export function inputHint(e: Pick<Candidate, "fields" | "identity">, t: Translate) {
  const names = e.identity?.length ? e.identity : e.fields.filter((f) => f.required).map((f) => f.name);
  const labels = [...new Set(names.map((name) => fieldLabel(name, t)))];
  if (!labels.length || labels.length > 3) return "";
  return t("需要：", "Needs: ") + labels.join(e.identity?.length ? t(" 或 ", " or ") : t("、", ", "));
}

// Notes written by API Hub itself. Catalog text stays in the provider's own words.
const notes: Record<string, string> = {
  "treg may try multiple providers. Result fields depend on the selected provider.":
    "treg 可能依次尝试多家提供方，返回字段取决于最终选中的一家。",
  "A team key may bill the upstream account. Fallback can charge treg. The gateway cap covers treg only.":
    "如果你在 treg 绑定了自己的上游密钥，上游账户可能另行扣费。treg 的限价只管 treg 自己的费用。",
  "Account prices are estimates. Generation requires confirmation without hard spending limits.":
    "账户报价仅为估算。生成前需要确认，设有日或周限额时不能运行。",
  "This workspace uses its own vendor key. The Monid price does not cap the vendor charge.":
    "此工作区使用自己的上游密钥，Monid 的价格不能限制上游扣费。",
  "Monid may bill a fallback if the vendor rejects the workspace key.":
    "上游拒绝工作区密钥时，Monid 可能改用自己的密钥并扣费。",
  "Paid fallback to Monid is disabled.": "已关闭 Monid 付费回退。",
  "The listed rate covers Monid only. A workspace key may bill the upstream account separately.":
    "标价只含 Monid 的费用。使用工作区密钥时，上游账户可能另行扣费。",
  "Listing unavailable at last check.": "上次检查时该接口已不可用。",
  "Unable to verify current contract.": "暂时无法核实该接口的最新参数和价格。",
};
export const noteText = (note: string, t: Translate) => t(own(notes, note) ?? note, note);

export function statusLabel(status: string, t: Translate) {
  const labels: Record<string, [zh: string, en: string]> = {
    approval: ["待批准", "Needs approval"],
    rejected: ["已拒绝", "Rejected"],
    submitting: ["提交中", "Submitting"],
    pending: ["处理中", "Running"],
    ok: ["成功", "Succeeded"],
    failed: ["失败", "Failed"],
    unknown: ["结果未知", "Unknown"],
    expired: ["已过期", "Expired"],
  };
  const label = own(labels, status);
  return label ? t(...label) : status;
}

export function unitLabel(unit: string, t: Translate) {
  const text = unit.toLowerCase().replaceAll("_", " ");
  return text === "call" ? t("次", "call") : text === "result" ? t("条结果", "result") : text;
}
