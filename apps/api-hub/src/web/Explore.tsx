import { useState, useRef } from "react";
import { Input } from "@rome-os/ui/input";
import { Button } from "@rome-os/ui/button";
import { Badge } from "@rome-os/ui/badge";
import { SegmentedControl } from "@rome-os/ui/segmented-control";
import { Search, LoaderCircle } from "lucide-react";
import { EndpointDialog } from "./EndpointDialog";
import { api, useLanguage } from "./helpers";
import { access, gatewayName, headings } from "./labels";
import { Notice, Pager, Price, RouteBadge, useTask } from "./shared";
import type { Candidate, search } from "../lib/catalog";
import { gateways } from "../lib/types";

type Results = Awaited<ReturnType<typeof search>>;
const pageSize = 10;
export function Explore({ reload }: { reload: () => Promise<void> }) {
  const t = useLanguage(),
    task = useTask();
  const [query, setQuery] = useState(""),
    [gateway, setGateway] = useState("all"),
    [cheap, setCheap] = useState(false),
    [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Results>(),
    [active, setActive] = useState<Candidate>();
  const last = useRef(query),
    top = useRef<HTMLDivElement>(null);
  function find(q: string, start = 0, platform = gateway, sort = cheap) {
    setQuery(q);
    // Never leave results on screen that do not match the search shown above them.
    if (q !== last.current || platform !== gateway || sort !== cheap) setPage(undefined);
    last.current = q;
    return task.run(async () => {
      const result = await api<Results>("search", {
        query: q,
        limit: pageSize,
        offset: start,
        details: false,
        sort: sort ? "cheapest" : "default",
        filters: platform === "all" ? {} : { gateway: platform },
      });
      setPage(result);
      setOffset(start);
      if (start !== offset) top.current?.scrollIntoView({ block: "nearest" });
    });
  }
  return (
    <>
      <div className="grid gap-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void find(query);
          }}
        >
          <Input
            type="search"
            aria-label={t("搜索接口", "Search endpoints")}
            value={query}
            placeholder={t("想做什么？例如：抖音视频详情", "What do you need? e.g. Douyin video detail")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button disabled={task.busy || !query.trim()}>
            {task.busy ? <LoaderCircle className="animate-spin" /> : <Search />}
            {t("搜索", "Search")}
          </Button>
        </form>
      </div>
      <div ref={top} className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          size="sm"
          aria-label={t("接入平台", "Platform")}
          value={gateway}
          disabled={task.busy}
          options={["all", ...gateways].map((value) => ({
            value,
            label: value === "all" ? t("全部", "All") : gatewayName(value),
          }))}
          onValueChange={(value) => {
            setGateway(value);
            if (last.current) void find(last.current, 0, value);
          }}
        />
        <label
          className="flex items-center gap-2"
          title={t(
            "只调整功能和参数完全相同的接口，相关性排序不变。",
            "Only reorders routes with identical inputs and purpose. Relevance stays the same.",
          )}
        >
          <input
            type="checkbox"
            checked={cheap}
            disabled={task.busy}
            onChange={(e) => {
              setCheap(e.target.checked);
              if (last.current) void find(last.current, 0, gateway, e.target.checked);
            }}
          />
          {t("相同接口低价优先", "Cheapest of identical routes first")}
        </label>
      </div>
      <Notice task={task} />
      {!!page?.issues.length && (
        <p role="status" className="text-muted-foreground">
          {t("部分平台暂时无法读取，结果可能不全：", "Some platforms could not be read: ")}
          {page.issues.join(", ")}
        </p>
      )}
      {page?.corrected && (
        <p role="status" className="text-muted-foreground">
          {t("已按相近的词搜索：", "Showing results for ")}
          {page.corrected}
        </p>
      )}
      {page?.limited && (
        <p role="status" className="text-muted-foreground">
          {t(
            "匹配过多，只列出最相关的 500 个。可加关键词缩小范围。",
            "Too many matches. Showing the top 500. Add keywords to narrow the search.",
          )}
        </p>
      )}
      {!task.busy && !page && !task.error && (
        <p className="text-muted-foreground">
          {t("输入平台、用途或模型名称来查找接口。", "Search by platform, task or model name.")}
        </p>
      )}
      {task.busy && !page && <p role="status">{t("正在查找接口…", "Finding routes…")}</p>}
      {page && !page.results.length && (
        <p>
          {t(
            "没有匹配的接口。试试更短的搜索词，或在“接入”页刷新 API 列表。",
            "No matches. Try fewer words or refresh the catalog in Connections.",
          )}
        </p>
      )}
      {!!page?.results.length && (
        <div className="divide-y border-y" aria-busy={task.busy}>
          {page.results.map((e) => (
            <Row key={e.routeId} item={e} onOpen={() => setActive(e)} />
          ))}
        </div>
      )}
      {page && (
        <Pager
          offset={offset}
          size={pageSize}
          total={page.total}
          disabled={task.busy}
          onChange={(start) => void find(last.current, start)}
        />
      )}
      {active && (
        <EndpointDialog
          key={active.routeId}
          item={active}
          reload={reload}
          onClose={() => setActive(undefined)}
        />
      )}
    </>
  );
}
function Row({ item: e, onOpen }: { item: Candidate; onOpen: () => void }) {
  const t = useLanguage();
  const { title, subtitle } = headings(e);
  const status = access(e, t);
  const facts = [
    e.relatedPlatform && t("相关平台的接口", "From a related platform"),
    e.uses > 0 &&
      t(
        `近 30 天成功调用 ${e.uses} 次`,
        `${e.uses} successful ${e.uses === 1 ? "call" : "calls"} in the last 30 days`,
      ),
  ].filter(Boolean);
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className="grid w-full cursor-pointer gap-1 py-3 text-left hover:bg-muted/50"
      onClick={onOpen}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <strong className="min-w-0 break-words font-medium">{title}</strong>
        <RouteBadge route={e} />
        <span className="ml-auto">
          <Price e={e} />
        </span>
      </span>
      <span className="flex min-w-0 items-start justify-between gap-3">
        <span className="grid min-w-0 gap-1 text-muted-foreground">
          {subtitle && <span className="line-clamp-2 break-words">{subtitle}</span>}
          {facts.length > 0 && <span className="text-xs">{facts.join(" · ")}</span>}
        </span>
        <Badge className="shrink-0" variant={status.variant} title={status.hint}>
          {status.label}
        </Badge>
      </span>
    </button>
  );
}
