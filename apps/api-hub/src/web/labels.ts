import {
  followUpNote,
  laterNote,
  overflowNote,
  paymentNote,
  feeNote,
  includedFeeNote,
  inputNote,
  priceNote,
  routeNote,
  tableNote,
  usageNote,
} from "../lib/types";
import type { Candidate } from "../lib/catalog";
import type { Translate } from "./helpers";

// Keys come from external catalogs, so never resolve them through the prototype.
const own = <T>(table: Record<string, T>, key: string) =>
  Object.hasOwn(table, key) ? table[key] : undefined;

export const gatewayName = (gateway: string) => (gateway === "monid" ? "Monid" : gateway);

type Route = { gateway: string; provider: string; providerName?: string };
// The account that pays comes first, then the service behind it when it is known and different.
export function brandLabel({ gateway, provider, providerName }: Route) {
  const hidden = ["unknown", "dynamic", gateway].includes(provider.toLowerCase());
  return hidden ? gatewayName(gateway) : gatewayName(gateway) + " & " + (providerName ?? provider);
}
export function providerText({ provider, providerName }: Route, t: Translate) {
  if (provider === "dynamic") return t("由平台自动选择", "Chosen by the platform");
  if (provider === "unknown") return t("平台未披露", "Not disclosed");
  return providerName ?? provider;
}
export const billerText = (biller: string, t: Translate) =>
  t(biller.replace("upstream key", "上游密钥账户").replace("workspace key", "工作区密钥账户"), biller);

// Titles are the catalog's own words. A route without a name of its own shows its operation.
export function headings(e: Pick<Candidate, "name" | "description" | "operation" | "provider">) {
  const unnamed = e.provider === "dynamic" || e.name.startsWith("/");
  const title = unnamed ? e.operation : e.name;
  return { title, subtitle: e.description === title ? "" : e.description };
}

export function unsupportedText(e: Pick<Candidate, "unsupportedReason">, t: Translate) {
  if (e.unsupportedReason === "retired")
    return t("平台已停用或下架这个接口。", "The platform has retired or disabled this endpoint.");
  if (e.unsupportedReason === "output")
    return t(
      "这个接口直接返回文件内容，API Hub 还不能完整保存，所以不支持。",
      "This endpoint returns the content of a file, which API Hub cannot keep in full yet.",
    );
  if (e.unsupportedReason === "files")
    return t(
      "这个接口需要上传文件，目前不支持。",
      "This endpoint needs a file upload, which is not supported.",
    );
  return t("平台没有公布可识别的参数定义。", "The platform does not publish a readable input definition.");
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
        label: t("需接入 ", "Connect ") + gatewayName(e.gateway),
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
        label: t("不能运行", "Unavailable"),
        hint: unsupportedText(e, t),
      } as const;
  }
}

// Notes written by API Hub itself. Catalog text stays in the provider's own words.
const notes: Record<string, string> = {
  "treg may try multiple providers. Result fields depend on the selected provider.":
    "treg 可能依次尝试多家提供方，返回字段取决于最终选中的一家。",
  "A team key may bill the upstream account. Fallback can charge treg. The gateway cap covers treg only.":
    "如果你在 treg 绑定了自己的上游密钥，上游账户可能另行扣费。treg 的限价只管 treg 自己的费用。",
  "fal bills by actual usage. Account prices are estimates.": "fal 按实际用量计费，账户报价仅为估算。",
  "This workspace uses its own vendor key. The Monid price does not cap the vendor charge.":
    "此工作区使用自己的上游密钥，Monid 的价格不能限制上游扣费。",
  "Monid may bill a fallback if the vendor rejects the workspace key.":
    "上游拒绝工作区密钥时，Monid 可能改用自己的密钥并扣费。",
  "treg needs your own key for this provider. Add it in treg first.":
    "treg 要求使用你自己的上游密钥，请先在 treg 里绑定。",
  "Paid fallback to Monid is disabled.": "已关闭 Monid 付费回退。",
  "The listed rate covers Monid only. A workspace key may bill the upstream account separately.":
    "标价只含 Monid 的费用。使用工作区密钥时，上游账户可能另行扣费。",
  "This works on data or resources in your own account.": "这个接口会访问你自己账户里的数据或资源。",
  "This can add rent or usage charges that the call price leaves out.":
    "除了单次价格，还可能产生租金或持续的用量费用。",
  "Monid's resource prices could not be read, so later charges are unknown.":
    "暂时读不到 Monid 的资源价格，后续是否持续计费未知。",
  [paymentNote]: "这个操作涉及付款、退款或手续费，单次价格不包含这些费用。",
  "Monid does not show that this is public, so it may read from your own account.":
    "Monid 没有标明这是公开内容，它可能会读取你自己账户里的数据。",
  "Listing unavailable at last check.": "上次检查时该接口已不可用。",
};
// These notes end with a value from the catalog.
const openNotes = [
  [inputNote, "平台说明，这个参数会影响价格："],
  [includedFeeNote, "标价是估算，已包含每次调用的固定费用："],
  [tableNote, "价格取决于参数："],
  [feeNote, "每次调用另收固定费用："],
  [priceNote, "平台对价格的说明："],
  [laterNote, "平台对后续扣费的说明："],
  [usageNote + ", up to ", "实际费用可能与标价不同，最高 "],
  [usageNote + ".", "实际费用可能与标价不同。"],
  [routeNote, "treg 默认的调用方式可能追加检查或查询，每次单独计费："],
  [followUpNote, "完成后要用 treg 的另一个接口领取结果。API Hub 不一定能运行它，可能要到 treg 里领取："],
  [overflowNote, "treg 自己的账户额度用满时，可能改走其他服务，价格更高："],
] as const;
export function noteText(note: string, t: Translate) {
  const [start, zh] = openNotes.find(([text]) => note.startsWith(text)) ?? [];
  return t(start ? zh + note.slice(start.length) : (own(notes, note) ?? note), note);
}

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
