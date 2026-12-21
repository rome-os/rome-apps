import "./styles.css";
import { useEffect, useRef, useState } from "react";
import {
  buildAppUrl,
  getCurrentAppPath,
  navigateToApp,
  subscribeToAppPath,
  type RomeAppBootstrap,
} from "@rome-os/app-web-sdk";
import {
  Page,
  PageHeader,
  PageTitle,
  PageHeading,
  PageNav,
  PageNavLink,
  Measure,
  SectionTitle,
} from "@rome-os/ui/page";
import { Button } from "@rome-os/ui/button";
import { Input } from "@rome-os/ui/input";
import { Badge } from "@rome-os/ui/badge";
import { ClipboardCheck, Activity, Network, Search, Wallet, KeyRound, RefreshCw } from "lucide-react";
import { api, useLanguage } from "./helpers";
import { Explore } from "./Explore";
import { decisionText, Json, money, useTask, Notice } from "./shared";
import type { connections } from "../lib/catalog";
import type { history } from "../lib/runs";
import type { budget } from "../lib/budget";
import type { Policy } from "../lib/types";

type State = {
  connections: ReturnType<typeof connections>;
  budget: ReturnType<typeof budget>;
  history: ReturnType<typeof history>;
};
type Reload = () => Promise<void>;
export default function App(_props: { bootstrap: RomeAppBootstrap }) {
  const t = useLanguage(),
    [path, setPath] = useState(getCurrentAppPath),
    [offset, setOffset] = useState(0),
    [pendingOffset, setPendingOffset] = useState(0);
  const latest = useRef(0);
  const [state, setState] = useState<State>();
  const task = useTask();
  const reload = async () => {
    const request = ++latest.current;
    const next = await api<State>("state?offset=" + offset + "&pendingOffset=" + pendingOffset);
    if (request !== latest.current) return;
    setState(next);
    if (next.history.pendingOffset !== pendingOffset) setPendingOffset(next.history.pendingOffset);
  };
  useEffect(() => subscribeToAppPath(setPath), []);
  useEffect(() => {
    void task.run(reload);
  }, [offset, pendingOffset, path]);
  const pending = state?.history.pendingCount;
  const nav = [
    ["", t("探索", "Explore"), Search],
    ["connections", t("接入", "Connections"), Network],
    ["approvals", t("审批", "Approvals") + (pending ? " (" + pending + ")" : ""), ClipboardCheck],
    ["budget", t("预算", "Budget"), Wallet],
    ["activity", t("记录", "Activity"), Activity],
  ] as const;
  return (
    <Page className="min-h-full bg-[var(--app-canvas)]">
      <PageHeader>
        <PageHeading>
          <PageTitle>API Hub</PageTitle>
        </PageHeading>
        <Button
          variant="ghost"
          size="sm"
          disabled={task.busy}
          onClick={() => task.run(reload)}
          aria-label={t("刷新", "Refresh")}
        >
          <RefreshCw size={15} className={task.busy ? "animate-spin" : ""} />
        </Button>
      </PageHeader>
      <PageNav aria-label="API Hub">
        {nav.map(([route, label, Icon]) => (
          <PageNavLink
            key={route === "approvals" ? label : route}
            href={buildAppUrl(route)}
            active={route === path}
            onClick={(e) => {
              e.preventDefault();
              setOffset(0);
              navigateToApp(route);
            }}
          >
            <Icon size={15} className="mr-1.5 shrink-0" />
            {label}
          </PageNavLink>
        ))}
      </PageNav>
      <Measure className="flex flex-col gap-5 pb-32 text-sm">
        <Notice task={task} />
        {!state && !task.error && <p>{t("正在读取目录…", "Loading catalog…")}</p>}
        {state &&
          (path === "connections" ? (
            <>
              <SectionTitle>{t("平台连接", "Provider connections")}</SectionTitle>
              <p className="text-muted-foreground">
                {t(
                  "密钥在此实例加密保存。停用连接会暂停该平台的目录同步和调用。",
                  "Keys are encrypted on this instance. Disabling a connection pauses catalog refresh and calls.",
                )}
              </p>
              {state.connections.map((c) => (
                <Connection key={c.gateway} item={c} reload={reload} />
              ))}
            </>
          ) : path === "approvals" ? (
            <Approvals state={state} reload={reload} setOffset={setPendingOffset} loading={task.busy} />
          ) : path === "budget" ? (
            <Budget state={state} reload={reload} />
          ) : path === "activity" ? (
            <History state={state} offset={offset} setOffset={setOffset} reload={reload} />
          ) : (
            <Explore reload={reload} />
          ))}
      </Measure>
    </Page>
  );
}
function Connection({ item: c, reload }: { item: State["connections"][number]; reload: Reload }) {
  const t = useLanguage(),
    [key, setKey] = useState(""),
    task = useTask();
  const send = (route: string, body: object, success: string) =>
    task.run(async () => {
      await api(route, { gateway: c.gateway, ...body });
      if (route === "connection") setKey("");
      await reload();
      return success;
    });
  return (
    <section className="flex flex-col gap-3 border-t pt-4">
      <div className="flex items-center gap-2">
        <KeyRound size={16} />
        <strong className="text-base">{c.gateway === "monid" ? "Monid" : c.gateway}</strong>
        <Badge variant="muted">
          {!c.enabled
            ? t("已停用", "Disabled")
            : c.configured
              ? t("已配置", "Configured")
              : t("未连接", "Not connected")}
        </Badge>
        <Button
          className="ml-auto"
          size="sm"
          variant="outline"
          disabled={task.busy}
          onClick={() => send("connection", { enabled: !c.enabled }, t("已更新", "Updated"))}
        >
          {c.enabled ? t("停用", "Disable") : t("启用", "Enable")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-40 flex-1"
          type="password"
          autoComplete="new-password"
          aria-label={c.gateway + " API key"}
          placeholder={c.configured ? t("输入新密钥以替换", "Enter a replacement key") : "API key"}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <Button
          variant="outline"
          disabled={task.busy || (!key && !c.configured)}
          onClick={() => send("test", { key: key || undefined }, t("连接成功", "Connection verified"))}
        >
          {t("测试", "Test")}
        </Button>
        <Button
          disabled={task.busy || !key.trim()}
          onClick={() => send("connection", { key, enabled: true }, t("密钥已保存", "Key saved"))}
        >
          {t("保存", "Save")}
        </Button>
        {c.configured && (
          <Button
            variant="ghost"
            disabled={task.busy}
            onClick={() => {
              if (window.confirm(t("移除此密钥？", "Remove this key?")))
                void send("connection", { key: null, enabled: c.enabled }, t("已移除", "Removed"));
            }}
          >
            {t("移除", "Remove")}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
        <span>
          {c.count} {t("个接口", "endpoints")} ·{" "}
          {c.busy
            ? t("同步中", "Refreshing")
            : c.updated
              ? new Date(c.updated).toLocaleString()
              : t("尚未同步", "Not yet synced")}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={!c.enabled || task.busy || c.busy}
          onClick={() => send("sync", {}, t("已刷新同步状态", "Sync status updated"))}
        >
          {t("同步目录", "Refresh catalog")}
        </Button>
      </div>
      {c.error && <p role="alert">{c.error}</p>}
      <Notice task={task} />
    </section>
  );
}
function Approvals({
  state,
  reload,
  setOffset,
  loading,
}: {
  state: State;
  reload: Reload;
  setOffset: (n: number) => void;
  loading: boolean;
}) {
  const { pending, pendingCount, pendingOffset } = state.history;
  const end = pendingOffset + pending.length;
  const t = useLanguage(),
    task = useTask(),
    b = state.budget;
  return (
    <>
      <SectionTitle>
        {t("待批准", "Waiting for approval")} · {pendingCount}
      </SectionTitle>
      {(pendingOffset > 0 || end < pendingCount) && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={loading || task.busy || !pendingOffset}
            onClick={() => setOffset(Math.max(0, pendingOffset - 30))}
          >
            {t("上一页", "Previous")}
          </Button>
          <span className="text-muted-foreground tabular-nums">
            {pending.length === 1 ? end : pendingOffset + 1 + "–" + end} / {pendingCount}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || task.busy || end >= pendingCount}
            onClick={() => setOffset(end)}
          >
            {t("下一页", "Next")}
          </Button>
        </div>
      )}
      {!pendingCount && (
        <p className="text-muted-foreground">
          {t("目前没有待批准的请求。", "No requests need your approval.")}
        </p>
      )}
      {pending.map((r) => (
        <section key={r.runId} className="grid gap-2 border-b pb-4">
          <strong className="break-all">
            {r.operation} · {r.gateway} · {r.provider} · {r.biller}
          </strong>
          <span className="break-all">
            {r.routeId} · {new Date(r.created).toLocaleString()}
          </span>
          <Json data={r.call.input} />
          <p>
            {decisionText(r.warning, t)} ·{" "}
            {r.bounded ? t("最高", "Maximum") : t("参考单价", "Indicative rate")} {money(r.estimateUsd)} /{" "}
            {r.unit}
          </p>
          {r.bounded && r.estimateUsd !== null && (
            <p>
              {t("批准一次后预计可用", "After one approval")} ·{" "}
              {(["daily", "weekly"] as const)
                .map((k) => {
                  const funds = b[k].remainingUsd;
                  return (
                    (k === "daily" ? t("今天", "Today") : t("本周", "Week")) +
                    " " +
                    (funds === null
                      ? t("无限额", "Unlimited")
                      : funds < r.estimateUsd!
                        ? t("额度不足", "Over budget")
                        : money(funds - r.estimateUsd!))
                  );
                })
                .join(" · ")}
            </p>
          )}
          {r.limitations.map((line) => (
            <p key={line} className="text-muted-foreground">
              {line}
            </p>
          ))}
          <p>
            {t("过期时间", "Expires")} · {new Date(r.created + 15 * 60000).toLocaleString()}
          </p>
          <div className="flex gap-2">
            {[true, false].map((approve) => (
              <Button
                key={String(approve)}
                variant={approve ? "default" : "outline"}
                disabled={loading || task.busy}
                onClick={() =>
                  task.run(async () => {
                    const result = await api<{ status: string }>("resolve", { runId: r.runId, approve });
                    await reload();
                    return result.status;
                  })
                }
              >
                {approve ? t("批准一次", "Approve once") : t("拒绝", "Reject")}
              </Button>
            ))}
          </div>
        </section>
      ))}
      <Notice task={task} />
    </>
  );
}
function Budget({ state, reload }: { state: State; reload: Reload }) {
  const t = useLanguage(),
    task = useTask(),
    b = state.budget;
  const [p, set] = useState<Policy>(b.policy);
  useEffect(() => set(b.policy), [b.policy]);
  const inputs = [
    ["autoBelowUsd", t("单次免确认线", "Auto-approve below")],
    ["dailyUsd", t("每日限额", "Daily limit")],
    ["weeklyUsd", t("每周限额", "Weekly limit")],
  ] as const;
  return (
    <>
      <Notice task={task} />
      {b.weekly.unconfirmed > 0 && (
        <p role="status">
          {b.weekly.unconfirmed}{" "}
          {t("笔费用仍未知，预占仅为估算。", "charges unconfirmed. Holds are estimates.")}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3">
        {(
          [
            ["daily", t("今天", "Today")],
            ["weekly", t("本周", "This week")],
          ] as const
        ).map(([k, label]) => (
          <div key={k} className="grid gap-1 border-t pt-3">
            <span>
              {label} · {t("已结算", "Settled")}
            </span>
            <strong className="text-xl tabular-nums">{money(b[k].spentUsd)}</strong>
            <span className="text-muted-foreground">
              {t("预占", "Held")} {money(b[k].heldUsd)} · {t("可用", "Available")}{" "}
              {b[k].remainingUsd === null ? t("无限额", "Unlimited") : money(b[k].remainingUsd)}
            </span>
          </div>
        ))}
      </div>
      <SectionTitle>{t("消费策略 · 美元", "Spending policy · USD")}</SectionTitle>
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void task.run(async () => {
            await api("policy", p);
            await reload();
            return t("策略已保存", "Policy saved");
          });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          {inputs.map(([k, label]) => (
            <label key={k} className="grid gap-1">
              {label}
              <Input
                type="number"
                min="0"
                step="0.000001"
                placeholder={t("无限额", "Unlimited")}
                value={p[k] ?? ""}
                onChange={(e) =>
                  set({
                    ...p,
                    [k]: e.target.value === "" && k !== "autoBelowUsd" ? null : Number(e.target.value),
                  })
                }
              />
            </label>
          ))}
        </div>
        <label className="grid gap-1">
          {t("预算时区", "Budget time zone")}
          <Input value={p.timeZone} required onChange={(e) => set({ ...p, timeZone: e.target.value })} />
        </label>
        {(
          [
            [
              "allowReads",
              t("允许在免确认线以下自动读取公开内容", "Auto-approve public reads below threshold"),
            ],
            ["paused", t("暂停所有提交", "Pause all submissions")],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="flex items-center gap-2">
            <input type="checkbox" checked={p[k]} onChange={(e) => set({ ...p, [k]: e.target.checked })} />
            {label}
          </label>
        ))}
        <p className="text-muted-foreground">
          {t(
            "留空表示不限制。无法保证费用上限的调用必须逐次批准，设有日或周限额时禁止提交。",
            "Blank limits are unlimited. Uncapped charges require approval and are blocked when a daily or weekly limit is set.",
          )}
        </p>
        <Button className="justify-self-start" disabled={task.busy}>
          {t("保存策略", "Save policy")}
        </Button>
      </form>
    </>
  );
}
function History({
  state,
  offset,
  setOffset,
  reload,
}: {
  state: State;
  offset: number;
  setOffset: (n: number) => void;
  reload: Reload;
}) {
  const t = useLanguage(),
    task = useTask(),
    [detail, setDetail] = useState<{ runId: string } | null>(null);
  return (
    <>
      <SectionTitle>{t("调用记录", "Request history")}</SectionTitle>
      <Notice task={task} />
      {!state.history.recent.length && (
        <p className="text-muted-foreground">
          {t("暂无调用记录，预览不会计入。", "No submissions yet. Previews are not recorded.")}
        </p>
      )}
      {state.history.recent.map((r) => (
        <section key={r.runId} className="grid gap-2 border-t pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="break-all">{r.operation}</strong>
            <Badge variant="muted">{r.status}</Badge>
            <span className="ml-auto tabular-nums">{money(r.actualUsd)}</span>
          </div>
          <p className="break-all text-muted-foreground">
            {r.gateway} · {r.provider} · {r.biller} · {new Date(r.created).toLocaleString()}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="justify-self-start"
            disabled={task.busy}
            onClick={() =>
              task.run(async () => {
                setDetail(await api("get_run", { runId: r.runId }));
                await reload();
              })
            }
          >
            {r.status === "pending" ? t("更新进度", "Check status") : t("查看详情", "View details")}
          </Button>
          {detail?.runId === r.runId && <Json data={detail} />}
        </section>
      ))}
      <div className="flex gap-2">
        {offset > 0 && (
          <Button variant="outline" onClick={() => setOffset(offset - 30)}>
            {t("上一页", "Previous")}
          </Button>
        )}
        {state.history.more && (
          <Button variant="outline" onClick={() => setOffset(offset + 30)}>
            {t("下一页", "Next")}
          </Button>
        )}
      </div>
    </>
  );
}
