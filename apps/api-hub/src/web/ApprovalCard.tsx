import { useState } from "react";
import { Card, CardTitle } from "@rome-os/ui/card";
import { Button } from "@rome-os/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@rome-os/ui/dialog";
import { Clock3, Info } from "lucide-react";
import type { budget } from "../lib/budget";
import type { history } from "../lib/runs";
import type { Translate } from "./helpers";
import { extraCharges } from "../lib/types";
import { money, price, reason, requestRef } from "../lib/approval-text";
import { billerText, noteText, providerText } from "./labels";
import { dialogClass, Pricing, RouteBadge } from "./shared";

type Pending = ReturnType<typeof history>["pending"][number];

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
  const title = r.operation;
  return (
    <Card className="min-w-0 gap-3 px-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <CardTitle className="min-w-0 break-words">{title}</CardTitle>
        <RouteBadge route={r} />
        <span className="ml-auto text-sm font-medium tabular-nums">{price(r, t)}</span>
      </div>
      <div className="flex items-start gap-2 text-sm">
        <Info className="mt-0.5 shrink-0 text-muted-foreground" size={15} aria-hidden="true" />
        <div>
          <p>{reason(r, t)}</p>
          {extraCharges(r.limitations).map((note) => (
            <p key={note}>{noteText(note, t)}</p>
          ))}
          {remaining.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t("批准后可用", "After approval")} · {remaining.join(" · ")}
            </p>
          )}
        </div>
      </div>
      {expanded && (
        <Dialog open onClose={() => setExpanded(false)} className={dialogClass}>
          <DialogHeader onClose={() => setExpanded(false)} closeLabel={t("关闭", "Close")}>
            <DialogTitle className="break-words">{title}</DialogTitle>
          </DialogHeader>
          <DialogBody className="grid min-w-0 gap-3 pb-6 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            <dl className="grid gap-2 rounded-md bg-muted px-3 py-2">
              {Object.entries(r.call.input).map(([name, value]) => (
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1" key={name}>
                  <dt className="break-all">{name}</dt>
                  <dd className="min-w-0 flex-1 basis-32 whitespace-pre-wrap break-all font-mono text-foreground">
                    <bdi>{typeof value === "object" ? JSON.stringify(value, null, 2) : String(value)}</bdi>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="font-mono text-foreground">{r.routeId}</p>
            <p>
              {t("提供方", "Provider")} · {providerText(r, t)}
              {" · "}
              {t("扣费方", "Billed by")} · {billerText(r.biller, t)}
            </p>
            <p>
              {r.source === "agent"
                ? t("由 Agent 发起", "Requested by agent")
                : t("网页发起", "Requested in dashboard")}{" "}
              · {new Date(r.created).toLocaleString()}
            </p>
            {r.limitations.map((line, i) => (
              <p key={i}>{noteText(line, t)}</p>
            ))}
            <Pricing rule={r.pricing} />
          </DialogBody>
        </Dialog>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => setExpanded(true)}>
          {t("查看参数", "View parameters")}
          {r.managedByRome && <span className="font-mono text-muted-foreground">{requestRef(r.runId)}</span>}
        </Button>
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
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || (r.managedByRome && !r.romeApprovalId)}
            onClick={() => resolve(false)}
          >
            {t("拒绝", "Reject")}
          </Button>
          <Button
            size="sm"
            disabled={disabled || (r.managedByRome && !r.romeApprovalId)}
            onClick={() => resolve(true)}
          >
            {t("批准一次", "Approve once")}
          </Button>
        </div>
      </div>
    </Card>
  );
}
