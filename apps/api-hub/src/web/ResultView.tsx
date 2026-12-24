import { useState } from "react";
import { Badge } from "@rome-os/ui/badge";
import { Button } from "@rome-os/ui/button";
import { Check, Copy } from "lucide-react";
import type { getRun } from "../lib/runs";
import { useLanguage } from "./helpers";
import { statusLabel } from "./labels";
import { Json, money } from "./shared";

export type RunView = Awaited<ReturnType<typeof getRun>> & { data?: unknown };

export function ResultView({ run }: { run: RunView }) {
  const t = useLanguage();
  const [copied, setCopied] = useState(false);
  // API Hub keeps only the first part of a very large response.
  const cut = run.data as { truncated?: unknown; preview?: unknown } | null | undefined;
  // A provider can use the same names, so require exactly the wrapper that API Hub writes.
  const truncated =
    cut?.truncated === true && typeof cut.preview === "string" && Object.keys(cut).length === 2;
  const value = truncated ? cut.preview : run.data;
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2" role="status">
        <Badge variant={run.status === "ok" ? "success" : run.status === "failed" ? "destructive" : "muted"}>
          {statusLabel(run.status, t)}
        </Badge>
        {run.actualUsd !== null && (
          <span className="text-muted-foreground tabular-nums">
            {t("实际费用 ", "Charged ") + money(run.actualUsd)}
          </span>
        )}
      </div>
      {run.data !== undefined && (
        <div className="grid min-w-0 gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              {t("返回数据", "Response")}
              {truncated && (
                <span className="font-normal text-muted-foreground">
                  {" "}
                  · {t("内容过长，仅保留前段", "Too large, only the first part is kept")}
                </span>
              )}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void navigator.clipboard
                  .writeText(typeof value === "string" ? value : JSON.stringify(value, null, 2))
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
            >
              {copied ? <Check /> : <Copy />}
              {copied ? t("已复制", "Copied") : t("复制", "Copy")}
            </Button>
          </div>
          <Json data={value} />
        </div>
      )}
    </div>
  );
}
