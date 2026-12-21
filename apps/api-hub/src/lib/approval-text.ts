import type { approvalView } from "./runs.js";
type Pending = ReturnType<typeof approvalView>;
type Translate = (zh: string, en: string) => string;
// Display only. Both surfaces authorize with the full host approval ID.
export function requestRef(runId: string) {
  return "#" + runId.slice(0, 8);
}
export function decisionText(reason: string, t: Translate) {
  const messages: Record<string, string> = {
    "Confirmation requested": "本次调用明确要求人工确认",
    "Automatic public reads are disabled": "未开启公开内容自动读取",
    "Price meets or exceeds the automatic approval threshold": "价格达到或超过免确认阈值",
    "Confirm uncertain final cost": "最终费用不确定，需要确认",
    "Within spending policy": "符合自动调用条件",
    "Insufficient remaining budget.": "剩余预算不足",
    "Spending is paused.": "已暂停提交",
    "Cannot enforce a total cost ceiling with active limits.": "已设置限额，无法保证费用上限的请求已被拦截",
    "An earlier uncapped charge is still unknown.": "先前的调用仍有费用未确认",
    "An earlier Monid charge is unverified": "先前的 Monid 费用尚未核实",
  };
  return t(messages[reason] ?? reason, reason);
}

export function money(value: number | null) {
  return value === null ? "—" : "$" + value.toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
}
export function reason(r: Pending, t: Translate) {
  if (r.warning !== "Confirm uncertain final cost") return decisionText(r.warning, t);
  if (r.gateway === "treg" && r.provider === "dynamic")
    return t("费用不固定，未查到结果也可能收费。", "Cost may vary. Empty results may be billed.");
  if (r.gateway === "fal") return t("按实际用量计费，最终费用不确定。", "The final price depends on usage.");
  return t("上游可能另行收费，最终费用不确定。", "The upstream provider may bill you separately.");
}

export function price(r: Pending, t: Translate) {
  if (r.estimateUsd === null) return t("价格待确认", "Price unknown");
  const amount = money(r.estimateUsd);
  if (r.bounded) return t("最高 ", "Max ") + amount;
  const unit = r.gateway === "fal" ? (/^mega/i.test(r.unit) ? "MP" : t("张", "image")) : t("次", "call");
  return t("参考 ", "Est. ") + amount + " / " + unit;
}
