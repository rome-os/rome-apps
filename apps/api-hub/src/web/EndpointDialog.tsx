import { useEffect, useRef, useState } from "react";
import { navigateToApp } from "@rome-os/app-web-sdk";
import { Badge } from "@rome-os/ui/badge";
import { Button } from "@rome-os/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rome-os/ui/dialog";
import { Input } from "@rome-os/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rome-os/ui/tabs";
import { LoaderCircle, Play } from "lucide-react";
import type { Candidate, inspect } from "../lib/catalog";
import type { call } from "../lib/runs";
import type { Field, Input as Params } from "../lib/types";
import { api, ApiError, useLanguage } from "./helpers";
import { access, brandLabel, fieldLabel, headings, noteText } from "./labels";
import { exampleInput } from "./result";
import { ResultView, type RunView } from "./ResultView";
import { decisionText, dialogClass, Json, money, Notice, Price, useFirstField, useTask } from "./shared";

type Preview = Extract<Awaited<ReturnType<typeof call>>, { status: "preview" }>;
// Keep one request ID for a confirmed order, so pressing Confirm again after a lost
// response checks the same request instead of placing a second one.
type Order = { preview: Preview; requestId: string; approvalOnly: boolean };
// A server error can follow a request that already went out. Only a 4xx is a definite refusal.
const refused = (error: unknown) => error instanceof ApiError && error.status < 500;

export function EndpointDialog({
  item: e,
  reload,
  onClose,
}: {
  item: Candidate;
  reload: () => Promise<void>;
  onClose: () => void;
}) {
  const t = useLanguage(),
    task = useTask();
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof inspect>>>(),
    [detailError, setDetailError] = useState(false),
    [input, setInput] = useState<Params>({}),
    [order, setOrder] = useState<Order>(),
    [run, setRun] = useState<RunView>(),
    [followError, setFollowError] = useState(false);
  const open = useRef(true),
    outcome = useRef<HTMLDivElement>(null);
  const { container, target } = useFirstField();
  const entry = detail?.entry ?? e;
  const { title, subtitle } = headings(e, t);
  const status = access(e, t);
  const runnable = entry.supported && e.availability !== "catalog_only";
  const missing =
    entry.fields.some((f) => f.required && input[f.name] === undefined) ||
    (!!entry.identity?.length && !entry.identity.some((k) => input[k] !== undefined));

  useEffect(() => {
    open.current = true;
    api<Awaited<ReturnType<typeof inspect>>>("inspect", { routeId: e.routeId }).then(
      (value) => open.current && setDetail(value),
      () => open.current && setDetailError(true),
    );
    return () => {
      open.current = false;
    };
  }, [e.routeId]);

  // Bring the price or the result into view below a long form.
  // Keep the braces: newer browsers return a promise here, which React would call as a cleanup.
  useEffect(() => {
    outcome.current?.scrollIntoView({ block: "nearest" });
  }, [order, run, task.error]);

  function update(name: string, value: Params[string] | undefined) {
    setOrder(undefined);
    setInput((old) => {
      const next = { ...old };
      if (value === undefined) delete next[name];
      else next[name] = value;
      return next;
    });
  }
  async function submit({ preview, requestId, approvalOnly }: Order) {
    let result = await api<RunView>("call", {
      routeId: e.routeId,
      requestId,
      input,
      dryRun: false,
      approvalOnly,
      ...(preview.decision.bounded ? { maxCostUsd: preview.entry.priceUsd } : {}),
    });
    if (result.status === "approval") {
      const { runId } = result;
      // The guardian has already confirmed this exact quote in the dialog.
      // The server still rechecks the key, policy, budget and price here.
      try {
        result = await api<RunView>("resolve", { runId, approve: true });
      } catch (error) {
        // A refused approval must not linger. Rejecting never affects a request that was sent.
        if (refused(error)) await api("resolve", { runId, approve: false }).catch(() => undefined);
        throw error;
      }
    }
    setRun(result);
    setOrder(undefined);
    try {
      // Follow a queued job for about two minutes. Activity can pick it up afterwards.
      for (let i = 0; ["submitting", "pending"].includes(result.status) && i < 40 && open.current; i++) {
        await new Promise((done) => setTimeout(done, 3000));
        if (!open.current) break;
        result = await api<RunView>("get_run", { runId: result.runId });
        setRun(result);
      }
      // An idempotent retry returns the stored receipt without its output.
      if (result.status === "ok" && result.data === undefined)
        setRun(await api<RunView>("get_run", { runId: result.runId }));
      await reload();
    } catch {
      setFollowError(true);
    }
  }
  async function place(next: Order) {
    try {
      await submit(next);
    } catch (error) {
      // An explicit refusal needs a fresh quote. A lost response keeps the same request ID.
      if (refused(error)) setOrder(undefined);
      if (error instanceof ApiError && error.status === 409)
        throw new Error(
          t(
            "价格或设置刚刚有变化，这次没有提交。请重新运行并核对价格。",
            "The price or your settings just changed, so nothing was sent. Run again and check the price.",
          ),
        );
      if (error instanceof ApiError) throw error;
      throw new Error(
        t(
          "连接中断，不确定是否已提交。再次确认只会查询同一笔请求，不会重复下单。",
          "The connection dropped and the request may have been sent. Confirm again to check the same request without placing another.",
        ),
      );
    }
  }
  function start() {
    setRun(undefined);
    setFollowError(false);
    return task.run(async () => {
      const preview = await api<Preview>("call", { routeId: e.routeId, input, dryRun: true });
      if (!preview.decision.allowed)
        throw new Error(
          decisionText(preview.decision.reason, t) +
            t(
              "。可在“预算”页调整，或到“记录”页核对费用。",
              " Adjust it in Budget or check charges in Activity.",
            ),
        );
      const next = { preview, requestId: crypto.randomUUID(), approvalOnly: !preview.decision.auto };
      setOrder(next);
      if (preview.decision.auto) await place(next);
    });
  }
  const quote = order?.preview.entry;
  return (
    <Dialog open onClose={onClose} size="lg" className={dialogClass} initialFocusRef={target}>
      <DialogHeader onClose={onClose} closeLabel={t("关闭", "Close")}>
        <div className="flex flex-wrap items-center gap-2">
          <DialogTitle className="break-words">{title}</DialogTitle>
          <Badge variant="outline">{brandLabel(entry)}</Badge>
        </div>
        <DialogDescription className="break-words">{subtitle || entry.description}</DialogDescription>
      </DialogHeader>
      <Tabs
        ref={container}
        activationMode="manual"
        defaultValue={runnable ? "run" : "about"}
        className="min-h-0 gap-0"
      >
        <TabsList className="mx-6 mb-4">
          {runnable && <TabsTrigger value="run">{t("运行", "Run")}</TabsTrigger>}
          <TabsTrigger value="about">{t("接口说明", "About")}</TabsTrigger>
        </TabsList>
        {runnable && (
          <TabsContent value="run">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (task.busy || missing || e.availability === "connect") return;
                void (order ? task.run(() => place(order)) : start());
              }}
            >
              <DialogBody className="grid max-h-[55vh] min-w-0 gap-4 pt-1 text-sm">
                {entry.identity && entry.identity.length > 1 && (
                  <p className="text-muted-foreground">
                    {t("以下任填一项：", "Fill in any one of: ")}
                    {entry.identity.map((k) => fieldLabel(k, t)).join(t("、", ", "))}
                  </p>
                )}
                {entry.fields.map((f) => (
                  <Parameter
                    key={f.name}
                    field={f}
                    value={input[f.name]}
                    example={exampleInput(detail?.schema, f.name)}
                    disabled={task.busy}
                    onChange={(value) => update(f.name, value)}
                  />
                ))}
                <div ref={outcome} className="grid min-w-0 gap-4 empty:hidden">
                  {quote && (
                    <div className="grid gap-1 rounded-lg border p-3" role="status">
                      <p className="font-medium">
                        {quote.priceUsd === null
                          ? t("费用未知，确认运行？", "The price is unknown. Run it?")
                          : order.preview.decision.bounded
                            ? t("最多扣费 ", "Costs at most ") + money(quote.priceUsd)
                            : t("预计扣费 ", "Estimated cost ") + money(quote.priceUsd)}
                      </p>
                      {!order.preview.decision.bounded && (
                        <p className="text-muted-foreground">
                          {e.gateway === "fal"
                            ? t("fal 按实际用量计费。", "fal bills by actual usage.")
                            : t(
                                "使用你自己的上游密钥时，上游可能另行扣费。",
                                "If you use your own upstream key, that provider may bill you separately.",
                              )}
                        </p>
                      )}
                    </div>
                  )}
                  <Notice task={task} />
                  {run && <ResultView run={run} />}
                  {followError && (
                    <p role="alert">
                      {t(
                        "请求已提交，但暂时读不到最新状态。请到“记录”页查看，不要重复运行。",
                        "The request was sent but its latest status is unavailable. Check Activity instead of running it again.",
                      )}
                    </p>
                  )}
                </div>
              </DialogBody>
              <DialogFooter className="flex-wrap pt-4">
                <span className="mr-auto text-sm">
                  <Price e={entry} />
                </span>
                {e.availability === "connect" ? (
                  <Button type="button" onClick={() => navigateToApp("connections")}>
                    {status.label}
                  </Button>
                ) : (
                  <>
                    {order && !task.busy && (
                      <Button type="button" variant="outline" onClick={() => setOrder(undefined)}>
                        {t("取消", "Cancel")}
                      </Button>
                    )}
                    <Button
                      type="submit"
                      variant={run && !order ? "outline" : "default"}
                      disabled={task.busy || missing}
                    >
                      {task.busy ? <LoaderCircle className="animate-spin" /> : <Play />}
                      {task.busy
                        ? t("运行中", "Running")
                        : order
                          ? t("确认运行", "Confirm and run")
                          : run
                            ? t("再次运行", "Run again")
                            : t("运行", "Run")}
                    </Button>
                  </>
                )}
              </DialogFooter>
            </form>
          </TabsContent>
        )}
        <TabsContent value="about">
          <DialogBody className="grid max-h-[62vh] min-w-0 gap-4 pt-1 pb-6 text-sm">
            <p>
              <Badge variant={status.variant}>{status.label}</Badge>{" "}
              <span className="text-muted-foreground">{status.hint}</span>
            </p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              <Fact label={t("功能", "Purpose")}>{entry.description}</Fact>
              {entry.outputSummary && entry.outputSummary !== entry.description && (
                <Fact label={t("返回", "Returns")}>{entry.outputSummary}</Fact>
              )}
              <Fact label={t("价格", "Price")}>
                <Price e={entry} />
              </Fact>
              <Fact label={t("操作名", "Operation")}>
                <code>{entry.operation}</code>
              </Fact>
              <Fact label={t("接口 ID", "Route ID")}>
                <code>{entry.routeId}</code>
              </Fact>
            </dl>
            {entry.limitations.length > 0 && (
              <ul className="grid list-disc gap-1 pl-5 text-muted-foreground">
                {entry.limitations.map((s) => (
                  <li key={s}>{noteText(s, t)}</li>
                ))}
              </ul>
            )}
            <div className="grid min-w-0 gap-2">
              <span className="font-medium">{t("参数定义", "Input schema")}</span>
              {detail || detailError ? (
                <Json data={detail?.schema ?? entry.fields} />
              ) : (
                <p className="text-muted-foreground">{t("正在读取…", "Loading…")}</p>
              )}
            </div>
          </DialogBody>
        </TabsContent>
      </Tabs>
    </Dialog>
  );
}
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}
const english = (_zh: string, en: string) => en;
function Parameter({
  field: f,
  value,
  example,
  disabled,
  onChange,
}: {
  field: Field;
  value: Params[string] | undefined;
  example?: string;
  disabled: boolean;
  onChange: (value: Params[string] | undefined) => void;
}) {
  const t = useLanguage();
  const label = fieldLabel(f.name, t);
  const choices = f.enum ?? (f.type === "boolean" ? [true, false] : undefined);
  return (
    <label className="grid gap-1.5">
      <span className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{label}</span>
        {label !== f.name && <code className="text-xs text-muted-foreground">{f.name}</code>}
        {!f.required && <span className="text-xs text-muted-foreground">{t("选填", "Optional")}</span>}
      </span>
      {choices ? (
        <select
          disabled={disabled}
          className="h-[var(--control-h-md)] rounded-[var(--control-r-md)] border border-input bg-background px-2"
          value={String(value ?? "")}
          onChange={(ev) => onChange(choices.find((v) => String(v) === ev.target.value))}
        >
          <option value="">—</option>
          {choices.map((v) => (
            <option key={String(v)} value={String(v)}>
              {String(v)}
            </option>
          ))}
        </select>
      ) : (
        <Input
          disabled={disabled}
          type={f.type === "string" ? "text" : "number"}
          step={f.type === "number" ? "any" : undefined}
          placeholder={example && t("例如 ", "e.g. ") + example}
          value={String(value ?? "")}
          onChange={(ev) =>
            onChange(
              !ev.target.value ? undefined : f.type === "string" ? ev.target.value : Number(ev.target.value),
            )
          }
        />
      )}
      {f.description && f.description.toLowerCase() !== fieldLabel(f.name, english).toLowerCase() && (
        <span className="text-xs text-muted-foreground">{f.description}</span>
      )}
    </label>
  );
}
