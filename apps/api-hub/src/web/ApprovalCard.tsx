import { useState } from "react";
import { Card, CardTitle } from "@rome-os/ui/card";
import { Badge } from "@rome-os/ui/badge";
import { Button } from "@rome-os/ui/button";
import { ChevronDown, Clock3, Info } from "lucide-react";
import type { budget } from "../lib/budget";
import type { history } from "../lib/runs";
import type { Translate } from "./helpers";
import { decisionText, money } from "./shared";

type Pending = ReturnType<typeof history>["pending"][number];

function reason(r: Pending, t: Translate) {
  if (r.warning !== "Confirm uncertain final cost") return decisionText(r.warning, t);
  if (r.gateway === "treg" && r.unit === "routed")
    return t("费用不固定，未查到结果也可能收费。", "Cost may vary. Empty results may be billed.");
  if (r.gateway === "fal") return t("按实际用量计费，最终费用不确定。", "The final price depends on usage.");
  return t("上游可能另行收费，最终费用不确定。", "The upstream provider may bill you separately.");
}

function price(r: Pending, t: Translate) {
  if (r.estimateUsd === null) return t("价格待确认", "Price unknown");
  const amount = money(r.estimateUsd);
  if (r.bounded) return t("最高 ", "Max ") + amount;
  const unit = r.gateway === "fal" ? (/^mega/i.test(r.unit) ? "MP" : t("张", "image")) : t("次", "call");
  return t("参考 ", "Est. ") + amount + " / " + unit;
}

export function ApprovalCard({
  request: r,
  funds,
  disabled,
  resolve,
  t,
}: {
  request: Pending;
  funds: ReturnType<typeof budget>;
  disabled: boolean;
  resolve: (approve: boolean) => void;
  t: Translate;
}) {
  const [expanded, setExpanded] = useState(false);
  const expiry = new Date(r.created + 15 * 60000);
  const estimate = r.estimateUsd;
  const remaining =
    r.bounded && estimate !== null
      ? (["daily", "weekly"] as const).flatMap((k) => {
          const available = funds[k].remainingUsd;
          if (available === null) return [];
          return [
            (k === "daily" ? t("今日", "Today") : t("本周", "Week")) +
              " " +
              (available < estimate ? t("额度不足", "Over budget") : money(available - estimate)),
          ];
        })
      : [];
  const detailsId = "route-" + r.runId;
  return (
    <Card className="min-w-0 gap-3 px-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <CardTitle className="min-w-0 break-all">{r.operation}</CardTitle>
        <Badge variant="muted">{r.gateway === "monid" ? "Monid" : r.gateway}</Badge>
        <span className="ml-auto text-sm font-medium tabular-nums">{price(r, t)}</span>
      </div>
      <dl className="grid max-h-36 gap-1 overflow-auto rounded-md bg-muted px-3 py-2 text-xs">
        {Object.entries(r.call.input).map(([name, value]) => (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1" key={name}>
            <dt className="break-all font-mono text-muted-foreground">{name}</dt>
            <dd className="min-w-0 flex-1 basis-32 whitespace-pre-wrap break-all font-mono">
              <bdi>{String(value)}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex items-start gap-2 text-sm">
        <Info className="mt-0.5 shrink-0 text-muted-foreground" size={15} aria-hidden="true" />
        <div>
          <p>{reason(r, t)}</p>
          {remaining.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t("批准后可用", "After approval")} · {remaining.join(" · ")}
            </p>
          )}
        </div>
      </div>
      {expanded && (
        <div
          id={detailsId}
          className="grid min-w-0 gap-2 border-t pt-3 text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          <p className="font-mono text-foreground">{r.routeId}</p>
          <p>
            {t("提供方", "Provider")} ·{" "}
            {r.provider === "dynamic" ? t("自动选择", "Automatic selection") : r.provider}
            {" · "}
            {t("扣费方", "Billed by")} · {r.biller}
          </p>
          <p>
            {r.source === "agent"
              ? t("由 Agent 发起", "Requested by agent")
              : t("网页发起", "Requested in dashboard")}{" "}
            · {new Date(r.created).toLocaleString()}
          </p>
          {r.gateway === "treg" ? (
            <p>
              {t(
                "treg 的限价只适用于平台费用，上游账户可能单独扣费。",
                "The treg cap covers gateway fees only. Your upstream account may be billed separately.",
              )}
            </p>
          ) : (
            r.limitations.map((line, i) => <p key={i}>{line}</p>)
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded(!expanded)}
        >
          {t("路由详情", "Route details")}
          <ChevronDown size={14} className={expanded ? "rotate-180" : ""} aria-hidden="true" />
        </button>
        <time
          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          dateTime={expiry.toISOString()}
          title={expiry.toLocaleString()}
        >
          <Clock3 size={13} aria-hidden="true" />
          {t("到期 ", "Expires ")}
          {expiry.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => resolve(false)}>
            {t("拒绝", "Reject")}
          </Button>
          <Button size="sm" disabled={disabled} onClick={() => resolve(true)}>
            {t("批准一次", "Approve once")}
          </Button>
        </div>
      </div>
    </Card>
  );
}
