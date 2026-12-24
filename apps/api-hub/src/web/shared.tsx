import { priceText } from "../lib/approval-text";
import { useRef, useState } from "react";
import { Badge } from "@rome-os/ui/badge";
import { Button } from "@rome-os/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@rome-os/ui/tooltip";
import type { Endpoint } from "../lib/types";
import { useLanguage } from "./helpers";
import { billerText, brandLabel, providerText } from "./labels";
import { splitLinks } from "./result";
export { decisionText, money } from "../lib/approval-text";

// Leave a margin around dialogs on small screens, and scroll whatever does not fit.
export const dialogClass = "max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto";

// The dialog's default focus search walks every control inside Rome's shadow root,
// which activates each tab on the way. Name the first field explicitly instead.
export function useFirstField() {
  const container = useRef<HTMLDivElement>(null);
  const [target] = useState(() => ({
    get current() {
      return container.current?.querySelector<HTMLElement>("input, select, textarea, [role=tab]") ?? null;
    },
  }));
  return { container, target };
}

export function RouteBadge({
  route,
}: {
  route: { gateway: string; provider: string; providerName?: string; biller: string };
}) {
  const t = useLanguage();
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="outline">{brandLabel(route)}</Badge>
        </TooltipTrigger>
        <TooltipContent>
          <span className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
            <span>{t("扣费方", "Billed by")}</span>
            <span>{billerText(route.biller, t)}</span>
            <span>{t("提供方", "Provider")}</span>
            <span>{providerText(route, t)}</span>
          </span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function Price({ e }: { e: Endpoint }) {
  const t = useLanguage();
  return (
    <span className="shrink-0 font-medium tabular-nums">
      {e.priceUsd === null
        ? t("价格未知", "Price unknown")
        : (e.startingPrice ? t("至少 ", "From ") : e.fixed ? "" : "≈ ") + priceText(e.priceUsd, e.unit, t)}
    </span>
  );
}

// The platform's own pricing rule, for a price that one rate cannot describe in full.
export function Pricing({ rule }: { rule: unknown }) {
  const t = useLanguage();
  if (!rule || typeof rule !== "object" || !Object.keys(rule).length) return null;
  return (
    <div className="grid min-w-0 gap-2">
      <span className="font-medium">{t("计费规则", "Pricing rule")}</span>
      <Json data={rule} />
    </div>
  );
}

export function Json({ data }: { data: unknown }) {
  const text = typeof data === "string" ? data : (JSON.stringify(data, null, 2) ?? "");
  return (
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
      {splitLinks(text).map((part, i) =>
        part.link ? (
          <a
            key={i}
            className="underline underline-offset-2"
            href={part.text}
            target="_blank"
            rel="noopener noreferrer"
          >
            {part.text}
          </a>
        ) : (
          part.text
        ),
      )}
    </pre>
  );
}
export function useTask() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [note, setNote] = useState("");
  function clear() {
    setError("");
    setNote("");
  }
  async function run(fn: () => Promise<void | string>) {
    setBusy(true);
    clear();
    try {
      setNote((await fn()) || "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, note, run, clear };
}
export function Notice({ task }: { task: ReturnType<typeof useTask> }) {
  return task.error ? (
    <p role="alert" className="text-destructive">
      {task.error}
    </p>
  ) : task.note ? (
    <p role="status">{task.note}</p>
  ) : null;
}

export function Pager({
  offset,
  size,
  total,
  disabled,
  onChange,
}: {
  offset: number;
  size: number;
  total: number;
  disabled: boolean;
  onChange: (offset: number) => void;
}) {
  const t = useLanguage();
  if (total <= size && !offset) return null;
  const page = Math.floor(offset / size) + 1,
    pages = Math.max(page, Math.ceil(total / size));
  return (
    <nav className="flex items-center justify-center gap-3" aria-label={t("翻页", "Pagination")}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || !offset}
        onClick={() => onChange(Math.max(0, offset - size))}
      >
        {t("上一页", "Previous")}
      </Button>
      <span className="text-muted-foreground tabular-nums">
        {t(`第 ${page} / ${pages} 页`, `Page ${page} of ${pages}`)}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || page >= pages}
        onClick={() => onChange(offset + size)}
      >
        {t("下一页", "Next")}
      </Button>
    </nav>
  );
}
