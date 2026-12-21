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
import { api, ApiError, useLanguage } from "./helpers";
import { Explore } from "./Explore";
import { ApprovalCard } from "./ApprovalCard";
import { Json, money, useTask, Notice } from "./shared";
import type { connections } from "../lib/catalog";
import type { history } from "../lib/runs";
import type { budget } from "../lib/budget";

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
        <ApprovalCard
          key={r.runId}
          request={r}
          funds={b}
          disabled={loading || task.busy}
          t={t}
          resolve={(approve) =>
            void task.run(async () => {
              if (r.managedByRome) {
                if (!r.romeApprovalId) return;
                const response = await fetch(
                  "/api/approvals/" +
                    encodeURIComponent(r.romeApprovalId) +
                    (approve ? "/approve" : "/reject"),
                  { method: "POST", credentials: "same-origin" },
                );
                await reload();
                if (!response.ok)
                  throw new Error(
                    t(
                      "审批状态已变化，请刷新。",
                      "Could not resolve this approval. Refresh to check its status.",
                    ),
                  );
                return approve ? t("已交给 Rome 执行", "Approved in Rome") : t("已拒绝", "Rejected");
              }
              const result = await api<{ status: string }>("resolve", { runId: r.runId, approve });
              await reload();
              return result.status === "rejected" ? t("已拒绝", "Rejected") : result.status;
            })
          }
        />
      ))}
      <Notice task={task} />
    </>
  );
}
function Budget({ state, reload }: { state: State; reload: Reload }) {
  const t = useLanguage(),
    task = useTask(),
    b = state.budget;
  const [p, set] = useState({ ...b.policy, revision: b.policyRevision });
  useEffect(() => set({ ...b.policy, revision: b.policyRevision }), [b.policy, b.policyRevision]);
  const inputs = [
    ["autoBelowUsd", t("单次免确认线", "Auto-approve below")],
    ["dailyUsd", t("每日限额", "Daily limit")],
    ["weeklyUsd", t("每周限额", "Weekly limit")],
  ] as const;
  return (
    <>
      <Notice task={task} />
      {b.monidReceiptPending ? (
        <p role="status">
          {t(
            "Monid 费用尚未核实，自动调用已暂停。请在调用记录中查看。",
            "Automatic calls are on hold. Check the unverified Monid charge in Activity.",
          )}
        </p>
      ) : (
        b.weekly.unconfirmed > 0 && (
          <p role="status">
            {b.weekly.unconfirmed}{" "}
            {t("笔费用仍未知，预占仅为估算。", "charges unconfirmed. Holds are estimates.")}
          </p>
        )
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
            try {
              await api("policy", p);
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 409) throw error;
              await reload();
              throw new Error(
                t(
                  "消费策略已变更，本次修改未保存。请核对最新策略后重新编辑。",
                  "The spending policy changed. Your edits were not saved. Review the latest policy before editing again.",
                ),
              );
            }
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
function ConfirmCharge({ runId, reload }: { runId: string; reload: Reload }) {
  const t = useLanguage(),
    task = useTask(),
    [amount, setAmount] = useState("");
  const valid = /^\d+(?:\.\d{1,6})?$/.test(amount) && Number(amount) <= 1000000;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">
        {t("核对并记录费用", "Record verified charge")}
      </summary>
      <form
        className="mt-2 grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          const actualUsd = Number(amount);
          if (
            !window.confirm(
              t("将这笔请求的最终费用记为 ", "Record a final cost of ") +
                money(actualUsd) +
                t("？此操作无法撤销。", "? You cannot undo this."),
            )
          )
            return;
          void task.run(async () => {
            await api("settle", { runId, actualUsd });
            await reload();
          });
        }}
      >
        <p className="text-xs text-muted-foreground">
          {t(
            "核对平台和上游账单后，填写本次总费用。只会更新本地账本。",
            "Check the gateway and upstream bills first. The total updates the local ledger only.",
          )}
        </p>
        <label className="grid max-w-64 gap-1">
          {t("最终费用（美元）", "Total in USD")}
          <Input
            inputMode="decimal"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value.trim())}
            placeholder="0.000000"
          />
        </label>
        <Button size="sm" type="submit" className="justify-self-start" disabled={task.busy || !valid}>
          {t("确认记录", "Record total")}
        </Button>
        <Notice task={task} />
      </form>
    </details>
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
          <p className="wrap-anywhere text-muted-foreground">
            {r.gateway} · {r.provider} · {r.biller} ·{" "}
            <time className="whitespace-nowrap">{new Date(r.created).toLocaleString()}</time>
          </p>
          {r.canRetire && (
            <p className="text-sm text-muted-foreground">
              {r.retireReason === "key_changed"
                ? t("原密钥已更换或移除，无法查询任务 ", "The original key is unavailable for job ")
                : t("已等待至少 24 小时，任务 ", "Pending for at least 24 hours · Job ")}
              <code className="break-all">{r.remoteId}</code>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {r.retireReason !== "key_changed" && (
              <Button
                size="sm"
                variant="outline"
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
            )}
            {r.canRetire && (
              <Button
                size="sm"
                variant="outline"
                disabled={task.busy}
                onClick={() => {
                  if (
                    !window.confirm(
                      t(
                        "停止本地查单？远端任务不会取消，预算仍会预占。请等平台出账后再记录最终费用。",
                        "Stop tracking this job locally? This keeps the budget hold and leaves the remote job untouched. Check the final bill before recording the charge.",
                      ),
                    )
                  )
                    return;
                  void task.run(async () => {
                    await api("retire", { runId: r.runId });
                    setDetail(null);
                    await reload();
                  });
                }}
              >
                {t("停止本地查单", "Stop tracking")}
              </Button>
            )}
          </div>
          {r.confirmedAt && (
            <p className="text-xs text-muted-foreground">
              {t("本人核对", "Verified by guardian")} · {new Date(r.confirmedAt).toLocaleString()}
            </p>
          )}
          {r.canSettle && (
            <ConfirmCharge
              runId={r.runId}
              reload={async () => {
                setDetail(null);
                await reload();
              }}
            />
          )}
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
