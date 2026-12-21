import { useEffect, useState } from "react";
import { navigateToApp } from "@rome-os/app-web-sdk";
import { ArrowLeft, ChevronRight, Search } from "lucide-react";
import { Button } from "@rome-os/ui/button";
import { Input } from "@rome-os/ui/input";
import { SectionTitle } from "@rome-os/ui/page";
import type { search, inspect } from "../lib/service";
import type { Store } from "../lib/runtime";
import { ErrorText, Json, money, statusText, useLanguage, useRequest, useCurrent, type Translate } from "./ui";

type Item = Awaited<ReturnType<typeof search.run>>[number];
type Detail = Awaited<ReturnType<typeof inspect.run>>;
type Reply = { status: string; priceUsd?: number; costUsd?: number; remoteId?: string; servedVia?: string };

function pricing(item: Item, t: Translate) {
  return (
    (item.pricing === "routed"
      ? t("路由参考价 ", "Route estimate ")
      : item.pricing === "per_call"
        ? ""
        : item.pricing + " ") + money(item.priceUsd)
  );
}

const examples = [
  ["Google", "treg.google.serp.organic"],
  ["YouTube", "treg.youtube.search.videos"],
  ["Douyin", "treg.douyin.video.detail"],
  ["TikTok", "treg.tiktok.video.detail"],
];

function Activity() {
  const t = useLanguage();
  const { data, error } = useCurrent<ReturnType<Store["weeklyStats"]>>("stats");
  return (
    <div className="flex flex-col gap-3 border-t pt-5">
      <SectionTitle>{t("近 7 天", "Last 7 days")}</SectionTitle>
      <ErrorText error={error} />
      {data && (
        <dl className="grid grid-cols-3 gap-2 tabular-nums">
          <div>
            <dt className="text-xs text-muted-foreground">{t("调用次数", "Calls")}</dt>
            <dd className="text-lg font-medium">{data.count}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t("成功", "Successful")}</dt>
            <dd className="text-lg font-medium">{data.succeeded}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t("已知费用", "Known charges")}</dt>
            <dd className="break-all text-lg font-medium">{money(data.costUsd)}</dd>
          </div>
        </dl>
      )}
      {!!data?.unknownCosts && (
        <p className="text-sm">
          {data.unknownCosts} {t("次费用未知，未计入合计", "unknown charges excluded")}
        </p>
      )}
    </div>
  );
}

export function Explorer({ id, configured }: { id: string; configured: boolean }) {
  const t = useLanguage();
  const [query, setQuery] = useState("");
  const { data, error, load, busy } = useRequest<Item[]>();
  const open = (id: string) => navigateToApp("endpoint/" + encodeURIComponent(id));
  if (id) return <Endpoint key={id} id={id} configured={configured} />;
  return (
    <>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (query.trim() && !busy) void load("search", { query });
        }}
      >
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          maxLength={256}
          placeholder={t("试试抖音视频详情、Reddit 搜索…", "Try Douyin video detail or Reddit search…")}
          aria-label={t("搜索接口", "Search endpoints")}
          disabled={busy}
        />
        <Button type="submit" disabled={busy || !query.trim()}>
          <Search />
          {busy ? t("搜索中", "Searching") : t("搜索", "Search")}
        </Button>
      </form>
      <ErrorText error={error} />
      {!data ? (
        <div className="flex flex-col gap-3">
          <SectionTitle>{t("常用接口", "Quick access")}</SectionTitle>
          <div className="flex flex-wrap gap-2">
            {examples.map(([name, value]) => (
              <Button key={value} variant="outline" onClick={() => open(value)}>
                {name}
                <ChevronRight />
              </Button>
            ))}
          </div>
          <Activity />
        </div>
      ) : (
        <div className="divide-y">
          {!data.length && (
            <p className="text-muted-foreground">
              {t("没有找到接口，请换个关键词。", "No matches. Try another keyword.")}
            </p>
          )}
          {data.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => open(item.id)}
              className="flex w-full items-center gap-2 py-4 text-left hover:bg-muted"
            >
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="break-all font-mono text-sm font-medium">{item.id}</span>
                <span className="line-clamp-2 text-sm text-muted-foreground">{item.description}</span>
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <strong className="text-foreground tabular-nums">{pricing(item, t)}</strong>
                  {item.relatedPlatform && (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-foreground">
                      {t("关联平台", "Related platform")} ·{" "}
                      {item.relatedPlatform === "tiktok" ? "TikTok" : t("抖音", "Douyin")}
                    </span>
                  )}
                  {item.health && <span>{item.health}</span>}
                  {!item.supported && <span>{t("仅查看", "Inspect only")}</span>}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function Endpoint({ id, configured }: { id: string; configured: boolean }) {
  const t = useLanguage();
  const { data, error, load } = useRequest<Detail>();
  useEffect(() => {
    void load("inspect", { id });
  }, [id]);
  return (
    <>
      <Button variant="ghost" className="self-start" onClick={() => navigateToApp("")}>
        <ArrowLeft />
        {t("返回接口列表", "Back to catalog")}
      </Button>
      <ErrorText error={error} />
      {!data && !error && <p>{t("正在读取接口…", "Loading endpoint…")}</p>}
      {data && (
        <>
          <div className="flex flex-col gap-2">
            <SectionTitle className="break-all">{id}</SectionTitle>
            <p className="text-sm text-muted-foreground">{data.description}</p>
            <strong className="text-sm">
              {data.method} · {pricing(data, t)}
            </strong>
          </div>
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              {t("计费规则和原始参数", "Pricing and input schema")}
            </summary>
            <Json value={{ price: data.price, input: data.schema }} />
          </details>
          {data.supported ? (
            <RequestForm detail={data} configured={configured} />
          ) : (
            <p className="text-sm text-muted-foreground">
              {t(
                "此接口仅供查看。应用只开放已核对过的公开查询。",
                "Inspect only. This app can call reviewed public reads only.",
              )}
            </p>
          )}
        </>
      )}
    </>
  );
}

function RequestForm({ detail, configured }: { detail: Detail; configured: boolean }) {
  const t = useLanguage();
  const [values, setValues] = useState<Record<string, string>>({});
  const [cap, setCap] = useState("");
  const reply = useRequest<Reply>();
  const preview = reply.data?.status === "preview";
  async function submit(dryRun: boolean) {
    if (reply.busy) return;
    const input = Object.fromEntries(
      detail.fields.flatMap((f) => {
        const text = values[f.name]?.trim();
        if (!text) return [];
        return [[f.name, f.type === "string" ? text : Number(text)]];
      }),
    );
    reply.reset();
    await reply.load("call", { id: detail.id, input, dryRun, maxCostUsd: cap ? Number(cap) : undefined });
  }
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(true);
      }}
    >
      {detail.identity.length > 1 && (
        <p className="text-sm">
          {t("至少填写一项", "Provide at least one")} · {detail.identity.join(" / ")}
        </p>
      )}
      {detail.fields.map((f) => (
        <label key={f.name} className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">
            {f.name}
            {f.required ? " *" : ""}
          </span>
          <Input
            value={values[f.name] ?? ""}
            type={f.type === "integer" ? "number" : "text"}
            placeholder={f.type}
            required={f.required}
            disabled={reply.busy}
            onChange={(e) => {
              setValues({ ...values, [f.name]: e.target.value });
              reply.reset();
            }}
          />
          {f.description && <span className="text-xs text-muted-foreground break-words">{f.description}</span>}
        </label>
      ))}
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">{t("本次网关费用上限 (USD)", "Gateway spending ceiling (USD)")}</span>
        <Input
          type="number"
          step="0.000001"
          min="0.000001"
          value={cap}
          placeholder="0.01"
          disabled={reply.busy}
          onChange={(e) => {
            setCap(e.target.value);
            reply.reset();
          }}
        />
        <span className="text-xs text-muted-foreground">
          {t(
            "路由未命中也可能扣费。上限仅适用于 treg 余额，自有密钥另行计费。",
            "Misses may cost money. The ceiling covers treg charges only. Own keys are billed separately.",
          )}
        </span>
      </label>
      <Button type="submit" variant="outline" className="self-start" disabled={reply.busy}>
        {reply.busy ? t("处理中…", "Working…") : t("免费预览", "Preview request")}
      </Button>
      <ErrorText error={reply.error} />
      {reply.data && (
        <>
          <strong aria-live="polite">
            {statusText(reply.data.status, t)}
            {!preview &&
              " · " + (reply.data.costUsd == null ? t("费用未知", "Cost unknown") : money(reply.data.costUsd))}
          </strong>
          {reply.data.servedVia === "own-key-fallback" && (
            <p role="alert">
              {t("自有密钥失败，已改用 treg 余额。", "Own key failed. The gateway used the team balance.")}
            </p>
          )}
          {!preview && ["unknown", "failed"].includes(reply.data.status) && (
            <p role="alert" className="text-sm">
              {t("再次提交前请核对供应商的用量记录。", "Check provider usage before submitting again.")}
            </p>
          )}
          <Json value={reply.data} />
          {preview && (
            <Button
              type="button"
              className="self-start"
              disabled={!configured || !cap || reply.busy}
              onClick={() => void submit(false)}
            >
              {t("确认调用一次", "Confirm one call")} · {cap ? money(Number(cap)) : t("请先填写上限", "Set a ceiling")}
            </Button>
          )}
          {reply.data.remoteId && (
            <Button type="button" variant="outline" className="self-start" onClick={() => navigateToApp("calls")}>
              {t("查看调用记录", "View history")}
            </Button>
          )}
        </>
      )}
    </form>
  );
}
