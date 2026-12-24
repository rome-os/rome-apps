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
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rome-os/ui/dialog";
import { ClipboardCheck, Activity, Network, Search, Wallet, RefreshCw } from "lucide-react";
import { api, useLanguage } from "./helpers";
import { ApiError } from "./submit";
import { Explore } from "./Explore";
import { ApprovalCard } from "./ApprovalCard";
import { billerText, brandLabel, gatewayName, providerText, statusLabel } from "./labels";
import { ResultView, type RunView } from "./ResultView";
import { dialogClass, money, useTask, Notice, Pager, RouteBadge, useFirstField } from "./shared";
import type { connections } from "../lib/catalog";
import type { history } from "../lib/runs";
import type { budget } from "../lib/budget";

type State = {
  connections: ReturnType<typeof connections>;
  budget: ReturnType<typeof budget>;
  history: ReturnType<typeof history>;
};
type Reload = () => Promise<void>;
// A key change or toggle that is on its way, or the error of the last one.
// `saved` tells from a fresh state whether the change arrived. The message stays until it did.
type Write = { busy: boolean; error?: string; saved?: (c: State["connections"][number]) => boolean };
type Save = (body: { key?: string | null; enabled: boolean }) => Promise<void>;
export default function App(_props: { bootstrap: RomeAppBootstrap }) {
  const t = useLanguage(),
    [path, setPath] = useState(getCurrentAppPath),
    [offset, setOffset] = useState(0),
    [pendingOffset, setPendingOffset] = useState(0);
  const latest = useRef(0);
  // A run can finish long after its dialog closed. Reload the pages on screen then, not the old ones.
  const offsets = useRef({ offset, pendingOffset });
  offsets.current = { offset, pendingOffset };
  const [state, setState] = useState<State>();
  const task = useTask();
  const read = async () => {
    const request = ++latest.current;
    const { offset, pendingOffset } = offsets.current;
    const next = await api<State>("state?offset=" + offset + "&pendingOffset=" + pendingOffset);
    if (request !== latest.current) return next;
    setState(next);
    setWrites((old) =>
      Object.fromEntries(
        Object.entries(old).filter(
          ([gateway, write]) => !next.connections.some((c) => c.gateway === gateway && write.saved?.(c)),
        ),
      ),
    );
    if (next.history.pendingOffset !== pendingOffset) setPendingOffset(next.history.pendingOffset);
    return next;
  };
  const reload = async () => {
    await read();
  };
  // Kept here because a write goes on after its dialog or page is closed. A later change to the
  // same platform must wait for it, or the two could arrive in the wrong order.
  const [writes, setWrites] = useState<Record<string, Write>>({});
  const save = async (gateway: string, body: { key?: string | null; enabled: boolean }) => {
    const mark = (write: Write) => setWrites((old) => ({ ...old, [gateway]: write }));
    let known = state?.connections;
    // Reads the connections again before another change is allowed.
    const confirm = async (error: string, saved: NonNullable<Write["saved"]>) => {
      mark({ busy: true, error, saved });
      const next = await read().catch(() => undefined);
      setWrites((old) => (old[gateway] ? { ...old, [gateway]: { ...old[gateway], busy: false } } : old));
      return !!next?.connections.some((c) => c.gateway === gateway && saved(c));
    };
    const earlier = writes[gateway];
    mark({ ...earlier, busy: true });
    // The state on screen can be older than the last change. Comparing with it could mistake
    // that change for this one, so read the current state first.
    if (earlier?.saved)
      try {
        known = (await read()).connections;
      } catch {
        mark({ ...earlier, busy: false });
        throw new Error(
          t(
            "读不到最新状态，这次修改没有提交。请稍后重试。",
            "The current state could not be read, so this change was not sent. Try again later.",
          ),
        );
      }
    const before = known?.find((c) => c.gateway === gateway)?.revision;
    mark({ busy: true });
    try {
      await api("connection", { gateway, ...body });
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        mark({
          busy: false,
          error: t("上次修改没有保存：", "The last change was not saved: ") + error.message,
        });
        throw error;
      }
      const unclear = t(
        "连接中断，不确定上次修改是否已保存。如果刷新后仍有这条提示，请重新修改一次。",
        "The connection dropped, so the last change may not be saved. If this stays after a refresh, make the change again.",
      );
      // Connected looks the same with the old and the new key. Only the revision tells them apart.
      const arrived = await confirm(unclear, (c) =>
        body.key === undefined ? c.enabled === body.enabled : c.revision !== before,
      );
      if (!arrived) throw new Error(unclear);
      return;
    }
    await confirm(
      t(
        "修改已保存，但暂时读不到最新状态。请刷新。",
        "The change was saved, but the state shown is old. Refresh.",
      ),
      () => true,
    );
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
          variant="outline"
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
                  "密钥在此实例加密保存。停用连接会暂停该平台的列表刷新和调用。",
                  "Keys are encrypted on this instance. Disabling a connection pauses catalog refresh and calls.",
                )}
              </p>
              {state.connections.map((c) => (
                <Connection
                  key={c.gateway}
                  item={c}
                  write={writes[c.gateway]}
                  save={(body) => save(c.gateway, body)}
                  reload={reload}
                />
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
function Connection({
  item: c,
  write,
  save,
  reload,
}: {
  item: State["connections"][number];
  write?: Write;
  save: Save;
  reload: Reload;
}) {
  const t = useLanguage(),
    [editing, setEditing] = useState(false),
    task = useTask();
  const busy = task.busy || !!write?.busy;
  return (
    <section className="flex flex-col gap-2 border-t pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-base">{gatewayName(c.gateway)}</strong>
        <Badge variant={c.enabled && c.configured ? "success" : "muted"}>
          {!c.enabled
            ? t("已停用", "Disabled")
            : c.configured
              ? t("已接入", "Connected")
              : t("未接入", "Not connected")}
        </Badge>
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!c.enabled || busy || c.busy}
            onClick={() =>
              // The row shows the new time, or why the platform could not be read.
              task.run(async () => {
                await api("sync", { gateway: c.gateway });
                await reload();
              })
            }
          >
            {t("刷新 API 列表", "Refresh API list")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              task.run(async () => {
                await save({ enabled: !c.enabled });
              })
            }
          >
            {c.enabled ? t("停用", "Disable") : t("启用", "Enable")}
          </Button>
          <Button
            size="sm"
            variant={c.configured ? "outline" : "default"}
            aria-haspopup="dialog"
            disabled={busy}
            onClick={() => {
              // An old message here would hide the result of the key change.
              task.clear();
              setEditing(true);
            }}
          >
            {c.configured ? t("配置", "Configure") : t("接入", "Connect")}
          </Button>
        </div>
      </div>
      <div className="text-muted-foreground">
        <span>
          {c.count} {t("个接口", "endpoints")} ·{" "}
          {c.busy
            ? t("刷新中", "Refreshing")
            : c.updated
              ? t("刷新于 ", "Refreshed ") + new Date(c.updated).toLocaleString()
              : t("尚未刷新", "Not refreshed yet")}
        </span>
      </div>
      {c.error && <p role="alert">{c.error}</p>}
      <Notice task={task} />
      {/* The dialog shows its own error while it is open. */}
      {write?.error && !write.busy && !editing && !task.error && (
        <p role="alert" className="text-destructive">
          {write.error}
        </p>
      )}
      {editing && <KeyDialog item={c} save={save} onClose={() => setEditing(false)} />}
    </section>
  );
}
function KeyDialog({
  item: c,
  save: write,
  onClose,
}: {
  item: State["connections"][number];
  save: Save;
  onClose: () => void;
}) {
  const t = useLanguage(),
    [key, setKey] = useState(""),
    [removing, setRemoving] = useState(false),
    task = useTask(),
    { container, target } = useFirstField();
  // A slow save must not close a dialog that was opened again in the meantime.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const save = (body: Parameters<Save>[0]) =>
    task.run(async () => {
      await write(body);
      setKey("");
      if (open.current) onClose();
    });
  return (
    <Dialog open onClose={onClose} size="sm" className={dialogClass} initialFocusRef={target}>
      <div ref={container}>
        <DialogHeader onClose={onClose} closeLabel={t("关闭", "Close")}>
          <DialogTitle>
            {c.configured ? t("配置 ", "Configure ") : t("接入 ", "Connect ")}
            {gatewayName(c.gateway)}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? t(
                  "移除后无法再查询用这把密钥提交的未完成任务。",
                  "You will no longer be able to check unfinished jobs submitted with this key.",
                )
              : c.configured
                ? t("已保存一把密钥。填写新密钥可替换它。", "A key is saved. Enter a new one to replace it.")
                : t("密钥只在此实例加密保存。", "The key is encrypted and stored on this instance only.")}
          </DialogDescription>
        </DialogHeader>
        {removing ? (
          <DialogBody className="empty:hidden">{task.error && <Notice task={task} />}</DialogBody>
        ) : (
          <DialogBody className="grid gap-3 pt-1 text-sm">
            <form
              id={"key-" + c.gateway}
              onSubmit={(e) => {
                e.preventDefault();
                if (key.trim() && !task.busy) void save({ key, enabled: true });
              }}
            >
              <Input
                type="password"
                autoComplete="new-password"
                aria-label={gatewayName(c.gateway) + " API key"}
                placeholder={c.configured ? t("新密钥", "New key") : t("API 密钥", "API key")}
                disabled={task.busy}
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            </form>
            <Notice task={task} />
          </DialogBody>
        )}
        <DialogFooter className="flex-wrap">
          {removing ? (
            <>
              <Button variant="outline" disabled={task.busy} onClick={() => setRemoving(false)}>
                {t("取消", "Cancel")}
              </Button>
              <Button
                variant="destructive"
                disabled={task.busy}
                onClick={() => save({ key: null, enabled: c.enabled })}
              >
                {t("移除密钥", "Remove key")}
              </Button>
            </>
          ) : (
            <>
              {c.configured && (
                <Button
                  className="mr-auto"
                  variant="outline"
                  disabled={task.busy}
                  onClick={() => setRemoving(true)}
                >
                  {t("移除", "Remove")}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={task.busy || (!key.trim() && !c.configured)}
                onClick={() =>
                  task.run(async () => {
                    await api("test", { gateway: c.gateway, key: key || undefined });
                    return key
                      ? t("新密钥可用", "The new key works")
                      : t("当前密钥可用", "The saved key works");
                  })
                }
              >
                {t("测试", "Test")}
              </Button>
              <Button type="submit" form={"key-" + c.gateway} disabled={task.busy || !key.trim()}>
                {t("保存", "Save")}
              </Button>
            </>
          )}
        </DialogFooter>
      </div>
    </Dialog>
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
  const t = useLanguage(),
    task = useTask(),
    b = state.budget;
  return (
    <>
      <SectionTitle>
        {t("待批准", "Waiting for approval")} · {pendingCount}
      </SectionTitle>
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
              return result.status === "rejected" ? t("已拒绝", "Rejected") : statusLabel(result.status, t);
            })
          }
        />
      ))}
      <Pager
        offset={pendingOffset}
        size={30}
        total={pendingCount}
        disabled={loading || task.busy}
        onChange={setOffset}
      />
      <Notice task={task} />
    </>
  );
}
function Budget({ state, reload }: { state: State; reload: Reload }) {
  const t = useLanguage(),
    task = useTask(),
    b = state.budget;
  const [p, set] = useState({ ...b.policy, revision: b.policyRevision });
  // A background refresh returns the same policy again. Only a real change may replace edits.
  useEffect(() => set({ ...b.policy, revision: b.policyRevision }), [b.policyRevision]);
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
    [open, setOpen] = useState(false),
    [amount, setAmount] = useState("");
  const close = () => setOpen(false);
  const { container, target } = useFirstField();
  const valid = /^\d+(?:\.\d{1,6})?$/.test(amount) && Number(amount) <= 1000000;
  return (
    <>
      <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t("记录费用", "Record charge")}
      </Button>
      {open && (
        <Dialog open onClose={close} size="sm" className={dialogClass} initialFocusRef={target}>
          <div ref={container}>
            <DialogHeader onClose={close} closeLabel={t("关闭", "Close")}>
              <DialogTitle>{t("核对并记录费用", "Record verified charge")}</DialogTitle>
              <DialogDescription>
                {t(
                  "核对平台和上游账单后，填写本次总费用。只会更新本地账本。",
                  "Check the gateway and upstream bills first. The total updates the local ledger only.",
                )}
              </DialogDescription>
            </DialogHeader>
            <form
              className="text-sm"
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
              <DialogBody className="grid gap-3 pt-1">
                <label className="grid gap-1.5">
                  {t("最终费用（美元）", "Total in USD")}
                  <Input
                    inputMode="decimal"
                    required
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.trim())}
                    placeholder="0.000000"
                  />
                </label>
                <Notice task={task} />
              </DialogBody>
              <DialogFooter>
                <Button type="submit" disabled={task.busy || !valid}>
                  {t("确认记录", "Record total")}
                </Button>
              </DialogFooter>
            </form>
          </div>
        </Dialog>
      )}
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
    [detail, setDetail] = useState<RunView | null>(null);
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
            <strong className="break-words font-medium">{r.operation}</strong>
            <RouteBadge route={r} />
            <Badge variant={r.status === "ok" ? "success" : r.status === "failed" ? "destructive" : "muted"}>
              {statusLabel(r.status, t)}
            </Badge>
            <span className="ml-auto tabular-nums">
              {r.actualUsd !== null
                ? money(r.actualUsd)
                : r.canSettle && r.estimateUsd
                  ? "≈ " + money(r.estimateUsd)
                  : ""}
            </span>
          </div>
          <p className="wrap-anywhere text-muted-foreground">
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
            {r.canSettle && (
              <ConfirmCharge
                runId={r.runId}
                reload={async () => {
                  setDetail(null);
                  await reload();
                }}
              />
            )}
          </div>
          {r.confirmedAt && (
            <p className="text-xs text-muted-foreground">
              {t("本人核对", "Verified by guardian")} · {new Date(r.confirmedAt).toLocaleString()}
            </p>
          )}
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
      {detail && (
        <Dialog open onClose={() => setDetail(null)} size="lg" className={dialogClass}>
          <DialogHeader onClose={() => setDetail(null)} closeLabel={t("关闭", "Close")}>
            <DialogTitle>{detail.operation}</DialogTitle>
            <DialogDescription>
              {brandLabel(detail)} · {new Date(detail.created).toLocaleString()}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="grid min-w-0 gap-4 pb-6 text-sm">
            <ResultView run={detail} />
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <dt>{t("接口 ID", "Route ID")}</dt>
              <dd className="font-mono">{detail.routeId}</dd>
              <dt>{t("提供方", "Provider")}</dt>
              <dd>{providerText(detail, t)}</dd>
              <dt>{t("扣费方", "Billed by")}</dt>
              <dd>{billerText(detail.biller, t)}</dd>
              {detail.estimateUsd !== null && (
                <>
                  <dt>{t("提交时估价", "Estimate")}</dt>
                  <dd>{money(detail.estimateUsd)}</dd>
                </>
              )}
              <dt>{t("请求 ID", "Request ID")}</dt>
              <dd className="font-mono">{detail.runId}</dd>
              {detail.remoteId && (
                <>
                  <dt>{t("平台回执", "Platform receipt")}</dt>
                  <dd className="font-mono">{detail.remoteId}</dd>
                </>
              )}
            </dl>
          </DialogBody>
        </Dialog>
      )}
    </>
  );
}
