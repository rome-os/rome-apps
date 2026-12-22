import { useState } from "react";
import { Badge } from "@rome-os/ui/badge";
import { Button } from "@rome-os/ui/button";
import { Check, Copy, ExternalLink } from "lucide-react";
import type { getRun } from "../lib/runs";
import { useLanguage } from "./helpers";
import { statusLabel } from "./labels";
import { summarize, unwrap } from "./result";
import { Json, money } from "./shared";

export type RunView = Awaited<ReturnType<typeof getRun>> & { data?: unknown };

export function ResultView({ run }: { run: RunView }) {
  const t = useLanguage();
  const [copied, setCopied] = useState(false);
  const { value, truncated } = unwrap(run.data);
  const summary = run.data === undefined ? null : summarize(run.data);
  const media = {
    video: t("打开视频", "Open video"),
    audio: t("打开音频", "Open audio"),
    image: t("打开图片", "Open image"),
  };
  const stats = {
    plays: t("播放", "Plays"),
    likes: t("点赞", "Likes"),
    comments: t("评论", "Comments"),
    shares: t("分享", "Shares"),
    saves: t("收藏", "Saves"),
  };
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2" role="status">
        <Badge variant={run.status === "ok" ? "success" : run.status === "failed" ? "destructive" : "muted"}>
          {statusLabel(run.status, t)}
        </Badge>
        <span className="text-muted-foreground tabular-nums">
          {run.actualUsd !== null
            ? t("实际费用 ", "Charged ") + money(run.actualUsd)
            : run.canSettle
              ? t("费用待核对", "Charge unconfirmed")
              : ""}
        </span>
      </div>
      {summary && (
        <div className="grid min-w-0 gap-2">
          {summary.title && <p className="line-clamp-4 break-words font-medium">{summary.title}</p>}
          {summary.author && <p className="text-muted-foreground">{summary.author}</p>}
          {summary.stats.length > 0 && (
            <dl className="flex flex-wrap gap-x-4 gap-y-1">
              {summary.stats.map((s) => (
                <div key={s.name} className="flex gap-1.5">
                  <dt className="text-muted-foreground">{stats[s.name]}</dt>
                  <dd className="tabular-nums">{s.value.toLocaleString()}</dd>
                </div>
              ))}
            </dl>
          )}
          {summary.media.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {summary.media.map((m, i) => (
                <Button key={m.url} asChild variant={i ? "outline" : "default"}>
                  <a href={m.url} target="_blank" rel="noopener noreferrer">
                    <ExternalLink />
                    {media[m.kind]}
                    {m.kind === "image" && summary.media.length > 1 ? " " + (i + 1) : ""}
                  </a>
                </Button>
              ))}
            </div>
          )}
          {summary.media.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t(
                "在新标签页打开后可另存到本机。链接由提供方生成，可能很快失效。",
                "Opens in a new tab where you can save the file. Provider links may expire soon.",
              )}
            </p>
          )}
        </div>
      )}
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
              size="sm"
              variant="ghost"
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
