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
    "Confirm a call that may change data": "可能会修改数据，需要确认",
    "This endpoint cannot run here.": "这个接口不能在这里运行",
    "Confirm possible access to your own account": "可能会访问你自己账户里的内容，需要确认",
    "Confirm uncertain final cost": "最终费用不确定，需要确认",
    "Within spending policy": "符合自动调用条件",
    "Insufficient remaining budget.": "剩余预算不足",
    "Spending is paused.": "已暂停提交",
    "Cannot enforce a total cost ceiling with active limits.": "已设置限额，无法保证费用上限的请求已被拦截",
    "An earlier uncapped charge is still unknown.": "有调用还在进行，费用未定",
    "An earlier Monid charge is unverified": "有一笔 Monid 调用还在处理",
  };
  return t(messages[reason] ?? reason, reason);
}

export function money(value: number | null) {
  return value === null ? "—" : "$" + value.toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
}
export function reason(r: Pending, t: Translate) {
  if (r.warning !== "Confirm uncertain final cost") return decisionText(r.warning, t);
  if (r.provider === "dynamic")
    return t("费用不固定，未查到结果也可能收费。", "Cost may vary. Empty results may be billed.");
  if (r.unit !== "call") return t("按实际用量计费，最终费用不确定。", "The final price depends on usage.");
  return t("上游可能另行收费，最终费用不确定。", "The upstream provider may bill you separately.");
}

export function price(r: Pending, t: Translate) {
  if (r.estimateUsd === null) return t("价格待确认", "Price unknown");
  const amount = money(r.estimateUsd);
  if (r.bounded) return t("最高 ", "Max ") + amount;
  const rate = priceText(r.estimateUsd, r.unit, t);
  if (r.totalUsd !== undefined) return t("预计 ", "Est. ") + money(r.totalUsd) + " (" + rate + ")";
  return (r.startingPrice ? t("至少 ", "From ") : t("参考 ", "Est. ")) + rate;
}

function unitLabel(unit: string, t: Translate) {
  if (unit === "call") return t("次", "call");
  return unit === "result" ? t("条结果", "result") : unit;
}
// Quote tiny prices per thousand or per million units so that they stay readable.
export function priceText(priceUsd: number, unit: string, t: Translate) {
  const text = unit.toLowerCase().replaceAll("_", " ");
  const [, amount, name] = text.match(/^(\d[\d,]*) (.+)$/) ?? [];
  const per = Number(amount?.replaceAll(",", "") ?? 1) || 1;
  const label = unitLabel(name ?? text, t);
  let size = per;
  if (priceUsd > 0 && priceUsd < 0.01)
    size = [1000, 1000000].find((n) => n > per && (priceUsd / per) * n >= 0.01) ?? Math.max(per, 1000000);
  // Four significant digits hide floating point noise without hiding a real difference.
  const price = size === per ? priceUsd : Number(((priceUsd / per) * size).toPrecision(4));
  const scale =
    size === 1
      ? ""
      : size === 1000
        ? t("千", "1K ")
        : size === 1000000
          ? t("百万", "1M ")
          : size.toLocaleString("en-US") + " ";
  return money(price) + " / " + scale + (/^[a-z]/i.test(label) && /[千万]$/.test(scale) ? " " : "") + label;
}
