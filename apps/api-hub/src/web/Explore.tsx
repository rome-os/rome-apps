import { useEffect, useState, useRef } from "react";
import { navigateToApp } from "@rome-os/app-web-sdk";
import { Input } from "@rome-os/ui/input";
import { Button } from "@rome-os/ui/button";
import { Badge } from "@rome-os/ui/badge";
import { SectionTitle } from "@rome-os/ui/page";
import { ChevronDown, Search, ArrowRight, LoaderCircle } from "lucide-react";
import { api, useLanguage } from "./helpers";
import { decisionText, Json, money, Notice, useTask } from "./shared";
import type { Candidate, search, inspect } from "../lib/catalog";
import type { Endpoint, Input as Params } from "../lib/types";
import type { call } from "../lib/runs";

type Page = Awaited<ReturnType<typeof search>>;
type Preview = Extract<Awaited<ReturnType<typeof call>>, { status: "preview" }>;
function Price({ e }: { e: Endpoint }) {
  return (
    <span className="shrink-0 font-medium tabular-nums">
      {e.priceUsd === null
        ? "—"
        : (e.fixed ? "" : "≈ ") + money(e.priceUsd) + " / " + e.unit.toLowerCase().replaceAll("_", " ")}
    </span>
  );
}
export function Explore({ reload }: { reload: () => Promise<void> }) {
  const t = useLanguage(),
    task = useTask(),
    [query, setQuery] = useState("douyin.video.detail"),
    [gateway, setGateway] = useState(""),
    [cheap, setCheap] = useState(false);
  const [page, setPage] = useState<Page>(),
    [active, setActive] = useState("");
  const last = useRef(query);
  function find(q: string, offset = 0, platform = gateway, sort = cheap) {
    setQuery(q);
    last.current = q;
    setActive("");
    if (!offset) setPage(undefined);
    return task.run(async () => {
      const result = await api<Page>("search", {
        query: q,
        limit: 8,
        offset,
        sort: sort ? "cheapest" : "default",
        filters: platform ? { gateway: platform } : {},
      });
      setPage((prev) =>
        offset && prev
          ? {
              ...result,
              results: [
                ...prev.results,
                ...result.results.filter((v) => !prev.results.some((p) => p.routeId === v.routeId)),
              ],
            }
          : result,
      );
    });
  }
  useEffect(() => {
    void find(query);
  }, []);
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
            placeholder={t("搜索操作、平台或模型", "Search operations, platforms or models")}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button disabled={task.busy || !query.trim()}>
            {task.busy ? <LoaderCircle className="animate-spin" /> : <Search />}
            {t("搜索", "Search")}
          </Button>
        </form>
        <div className="flex flex-wrap gap-2">
          {["douyin.video.detail", "XHS", "FLUX schnell", "Seedance", "Reddit"].map((q) => (
            <Button
              size="sm"
              key={q}
              variant={last.current === q ? "secondary" : "ghost"}
              disabled={task.busy}
              onClick={() => find(q)}
            >
              {q}
            </Button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <select
          className="rounded-md border border-input bg-background px-2 py-1"
          aria-label={t("接入平台", "Gateway")}
          value={gateway}
          disabled={task.busy}
          onChange={(e) => {
            setGateway(e.target.value);
            void find(last.current, 0, e.target.value);
          }}
        >
          <option value="">{t("全部平台", "All platforms")}</option>
          <option value="monid">Monid</option>
          <option value="treg">treg</option>
          <option value="fal">fal</option>
        </select>
        <label className="ml-auto flex items-center gap-2">
          <input
            type="checkbox"
            checked={cheap}
            disabled={task.busy}
            onChange={(e) => {
              setCheap(e.target.checked);
              void find(last.current, 0, gateway, e.target.checked);
            }}
          />
          {t("同规格价格优先", "Cheapest equivalent")}
        </label>
      </div>
      <Notice task={task} />
      {!!page?.issues.length && (
        <p role="status">
          {t("目录不完整", "Partial results")} · {page.issues.join(", ")}
        </p>
      )}
      {page?.limited && (
        <p role="status">
          {t(
            "目前仅显示最相关的 500 个候选。可加关键词缩小范围。",
            "Showing matches from the top 500 candidates. Add keywords to narrow the search.",
          )}
        </p>
      )}
      {task.busy && !page && <p role="status">{t("正在查找接口…", "Finding routes…")}</p>}
      {page && !page.results.length && (
        <p>
          {t(
            "没有匹配的接口。试试更短的搜索词或刷新平台目录。",
            "No matches. Try fewer words or refresh the catalog in Connections.",
          )}
        </p>
      )}
      <div className="divide-y">
        {page?.results.map((e) => (
          <section key={e.routeId} className="py-4">
            <button
              className="grid w-full cursor-pointer gap-2 text-left"
              aria-expanded={e.routeId === active}
              onClick={() => setActive(e.routeId === active ? "" : e.routeId)}
            >
              <div className="flex flex-wrap items-center gap-2">
                <strong className="break-all font-mono">{e.operation}</strong>
                {e.model && e.version && (
                  <Badge variant="outline">
                    {e.model} {e.version}
                  </Badge>
                )}
                <span className="ml-auto" />
                <Price e={e} />
                <ChevronDown size={16} className={e.routeId === active ? "rotate-180" : ""} />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{e.gateway}</Badge>
                {e.relatedPlatform && (
                  <Badge>
                    {t("关联平台", "Related")} · {e.relatedPlatform}
                  </Badge>
                )}
                <span className="break-all">{e.name}</span>
              </div>
              <p className="line-clamp-2 break-words text-muted-foreground">{e.description || e.nativeId}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {e.model && (
                  <span>
                    {t("推理方", "Inference")} · {e.inferenceProvider ?? t("未披露", "Unknown")}
                  </span>
                )}
                {(!e.model || e.provider !== "unknown") && (
                  <span>
                    {t("接口提供方", "API provider")} · {e.provider}
                  </span>
                )}
                <span>
                  {t("扣费方", "Biller")} · {e.biller}
                </span>
                <span>
                  {e.uses} {t("次 / 30 天", "calls / 30d")}
                </span>
                <Badge
                  className="ml-auto"
                  variant={
                    e.availability === "callable"
                      ? "success"
                      : e.availability === "connect"
                        ? "info"
                        : "muted"
                  }
                >
                  {e.availability === "callable"
                    ? e.decisionHint === "auto"
                      ? t("免确认", "Automatic")
                      : t("需批准", "Needs approval")
                    : e.availability === "connect"
                      ? t("需要密钥", "Key required")
                      : e.availability === "blocked"
                        ? t("策略限制", "Blocked")
                        : t("仅查看", "Catalog only")}
                </Badge>
              </div>
            </button>
            {active === e.routeId && <Detail item={e} reload={reload} />}
          </section>
        ))}
      </div>
      {page?.nextOffset != null && (
        <Button variant="outline" disabled={task.busy} onClick={() => find(last.current, page.nextOffset!)}>
          {t("加载更多", "More results")}
        </Button>
      )}
    </>
  );
}
function Detail({ item: e, reload }: { item: Candidate; reload: () => Promise<void> }) {
  const t = useLanguage(),
    task = useTask();
  const [raw, setRaw] = useState<Awaited<ReturnType<typeof inspect>>>(),
    [input, setInput] = useState<Params>({});
  const [preview, setPreview] = useState<Preview>(),
    [result, setResult] = useState<{ status: string }>(),
    [requestId, setRequestId] = useState("");
  function update(name: string, value: Params[string] | undefined) {
    setPreview(undefined);
    setResult(undefined);
    setInput((old) => {
      const next = { ...old };
      if (value === undefined) delete next[name];
      else next[name] = value;
      return next;
    });
  }
  const routeId = e.routeId;
  function submit() {
    return task.run(async () => {
      const answer = await api<{ status: string }>("call", {
        routeId,
        requestId,
        input,
        dryRun: false,
        approvalOnly: !preview?.decision.auto,
        ...(preview?.decision.bounded ? { maxCostUsd: preview.entry.priceUsd } : {}),
      });
      setResult(answer);
      setPreview(undefined);
      await reload();
    });
  }
  const entry = raw?.entry ?? e;
  return (
    <div className="mt-4 grid gap-3 rounded-lg border p-4">
      <p className="break-all font-mono text-xs">{e.routeId}</p>
      <p>{entry.description}</p>
      {e.approvalReason && !preview && <p>{decisionText(e.approvalReason, t)}</p>}
      <p>
        {t("结果说明", "Output")} · {entry.outputSummary || t("未披露", "Undocumented")}
      </p>
      {!entry.supported && (
        <p>
          {t(
            "此接口仅供查阅，尚未核实调用条件。",
            "Catalog only. Execution requirements have not been verified.",
          )}
        </p>
      )}
      {entry.limitations.map((s) => (
        <p className="text-muted-foreground" key={s}>
          {s}
        </p>
      ))}
      <SectionTitle>{t("参数", "Parameters")}</SectionTitle>
      {entry.identity && entry.identity.length > 1 && (
        <p>
          {t("至少提供其中一项", "Provide at least one")} · {entry.identity.join(", ")}
        </p>
      )}
      {entry.fields.map((f) => (
        <label key={f.name} className="grid gap-1">
          <span className="font-mono">
            {f.name}
            {f.required ? " *" : ""} · {f.type}
          </span>
          {f.description && <span className="text-xs text-muted-foreground">{f.description}</span>}
          {entry.supported &&
            (f.enum || f.type === "boolean" ? (
              <select
                disabled={task.busy}
                className="rounded-md border bg-background p-2"
                value={String(input[f.name] ?? "")}
                onChange={(ev) =>
                  update(
                    f.name,
                    (f.enum ?? [true, false]).find((v) => String(v) === ev.target.value),
                  )
                }
              >
                <option value="">—</option>
                {(f.enum ?? [true, false]).map((v) => (
                  <option key={String(v)} value={String(v)}>
                    {String(v)}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                disabled={task.busy}
                type={f.type === "string" ? "text" : "number"}
                value={String(input[f.name] ?? "")}
                onChange={(ev) =>
                  update(
                    f.name,
                    !ev.target.value
                      ? undefined
                      : f.type === "string"
                        ? ev.target.value
                        : Number(ev.target.value),
                  )
                }
              />
            ))}
        </label>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={task.busy}
          onClick={() =>
            task.run(async () => {
              setRaw(await api("inspect", { routeId }));
              setPreview(undefined);
            })
          }
        >
          {t("查看契约", "Inspect")}
        </Button>
        {entry.supported && (
          <Button
            disabled={task.busy}
            variant="outline"
            onClick={() =>
              task.run(async () => {
                setResult(undefined);
                setPreview(await api("call", { routeId, input, dryRun: true }));
                setRequestId(crypto.randomUUID());
              })
            }
          >
            {t("预览费用", "Preview cost")}
          </Button>
        )}
        {e.availability === "connect" && (
          <Button onClick={() => navigateToApp("connections")}>
            {t("配置密钥", "Connect")}
            <ArrowRight />
          </Button>
        )}
      </div>
      <Notice task={task} />
      {raw && (
        <Json
          data={{
            input: raw.schema ?? raw.entry.fields,
            pricing: "pricing" in raw ? raw.pricing : raw.entry.priceUsd,
          }}
        />
      )}
      {preview && (
        <>
          <Price e={preview.entry} />
          <p>{decisionText(preview.decision.reason, t)}</p>
          {preview.configured && preview.decision.allowed && (
            <Button disabled={task.busy} onClick={submit}>
              {preview.decision.auto ? t("提交调用", "Submit call") : t("申请批准", "Request approval")}
            </Button>
          )}
        </>
      )}
      {result && (
        <>
          <Json data={result} />
          <Button
            variant="outline"
            onClick={() => navigateToApp(result.status === "approval" ? "approvals" : "activity")}
          >
            {result.status === "approval"
              ? t("查看待批准请求", "Review request")
              : t("查看调用记录", "View activity")}
          </Button>
        </>
      )}
    </div>
  );
}
