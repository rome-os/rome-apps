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
        label: t("仅供查阅", "Reference only"),
        hint: t(
          "API Hub 尚未核实它的参数和计费，暂不能在这里运行。",
          "API Hub has not verified its inputs and billing, so it cannot run here yet.",
        ),
      } as const;
  }
}

// What the caller must have at hand. This is what tells otherwise similar routes apart.
export function inputHint(e: Pick<Candidate, "fields" | "identity">, t: Translate) {
  const names = e.identity?.length ? e.identity : e.fields.filter((f) => f.required).map((f) => f.name);
  if (!names.length || names.length > 3) return "";
  return t("需要：", "Needs: ") + names.join(e.identity?.length ? t(" 或 ", " or ") : t("、", ", "));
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
