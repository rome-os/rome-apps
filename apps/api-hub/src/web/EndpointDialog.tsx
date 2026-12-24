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
import { Textarea } from "@rome-os/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rome-os/ui/tabs";
import { LoaderCircle, Play } from "lucide-react";
import type { Candidate, inspect } from "../lib/catalog";
import type { call } from "../lib/runs";
import {
  extraCharges,
  filled,
  identified,
  identityNames,
  purchaseTotal,
  type Field,
  type Input as Params,
} from "../lib/types";
import { api, useLanguage } from "./helpers";
import { access, billerText, headings, noteText, providerText } from "./labels";
import { keepInput, parseInput, sameInput } from "./result";
import { ResultView, type RunView } from "./ResultView";
import {
  ApiError,
  fits,
  keepOrder,
  previewOrder,
  refused,
  settleOrder,
  submitOrder,
  unresolvedOrder,
} from "./submit";
import {
  decisionText,
  dialogClass,
  Json,
  money,
  Notice,
  Price,
  Pricing,
  RouteBadge,
  useFirstField,
  useTask,
} from "./shared";

type Preview = Extract<Awaited<ReturnType<typeof call>>, { status: "preview" }>;
// Keep one request ID per order, so pressing the button again after a lost response checks the same request instead of placing a second one.
type Order = {
  routeId: string;
  requestId: string;
  input: Params;
  quote: string;
  approvalOnly: boolean;
  maxCostUsd?: number | null;
};
type Detail = Awaited<ReturnType<typeof inspect>> & {
  quote: string;
  availability: Candidate["availability"];
};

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
  const [detail, setDetail] = useState<Detail>(),
    [detailError, setDetailError] = useState(false),
    [restored] = useState(() => unresolvedOrder<Order>(e.routeId)),
    [order, setOrder] = useState(restored?.order),
    [approved, setApproved] = useState(restored?.approved),
    [input, setInput] = useState<Params>(order?.input ?? {}),
    // JSON as typed. The form unmounts while About is open, so keep it here.
    [drafts, setDrafts] = useState<Record<string, string>>(() =>
      Object.fromEntries(Object.entries(order?.input ?? {}).map(([name, value]) => [name, shown(value)])),
    ),
    [accepted, setAccepted] = useState(false),
    [run, setRun] = useState<RunView>(),
    // What the response on screen was requested with.
    [sent, setSent] = useState<Params>(),
    [followError, setFollowError] = useState(false),
    [stale, setStale] = useState(false);
  // The definitions the current values were typed for.
  const typedFor = useRef<Field[]>(restored?.fields ?? []);
  const open = useRef(true),
    outcome = useRef<HTMLDivElement>(null);
  const { container, target } = useFirstField();
  const entry = detail?.entry ?? e;
  const { title, subtitle } = headings(entry);
  // Checking an unconfirmed request uses the price and inputs it was approved with, not the latest.
  const priced = (order && approved) || entry;
  const values = order?.input ?? input;
  const total = purchaseTotal(priced, values);
  // The live inspection replaces what the search result said.
  const availability = detail?.availability ?? e.availability;
  const status = access({ ...e, ...entry, availability }, t);
  const usable = entry.supported && availability !== "catalog_only";
  // An unconfirmed request can always be checked, and its answer stays readable afterwards.
  const runnable = usable || !!order || !!run || task.busy || !!task.error;
  const loading = !detail && !detailError;
  // The platform may change something for good, or leaves open whether it does.
  const risky = entry.detailed && entry.effect !== "read";
  const missing =
    entry.fields.some(
      (f) => f.required && (f.nonEmpty ? !filled(input[f.name]) : input[f.name] === undefined),
    ) || !identified(entry.identity, input);

  const unfinished = entry.fields.some(
    (f) => f.type === "json" && typeof input[f.name] === "string" && /^\s*[[{]/.test(String(input[f.name])),
  );
  // Inputs the call cannot go without come first. The rest keep their published order.
  const rankField = (f: Field) => Number(f.required || !!priced.identity?.flat().includes(f.name));
  // Nothing can run until its current price and terms are on screen.
  const blocked = missing || unfinished || !detail || !entry.detailed || !usable || (risky && !accepted);

  // The price on screen and the quote that Run submits always come from the latest inspection.
  // A failure removes both, and a slower earlier reply changes neither.
  const inspection = useRef(0);
  async function load() {
    const current = ++inspection.current;
    const latest = () => open.current && current === inspection.current;
    setDetailError(false);
    setAccepted(false);
    try {
      const value = await api<Detail>("inspect", { routeId: e.routeId });
      if (latest()) show(value);
    } catch {
      if (!latest()) return;
      setDetail(undefined);
      setDetailError(true);
    }
  }
  function show(value: Detail) {
    const before = typedFor.current,
      { fields } = value.entry;
    typedFor.current = fields;
    // An unconfirmed order keeps its own copy as it was sent.
    setInput((old) => keepInput(old, before, fields));
    setDrafts((old) => keepInput(old, before, fields));
    setDetail(value);
  }
  useEffect(() => {
    open.current = true;
    void load();
    return () => {
      open.current = false;
    };
  }, [e.routeId]);

  // Bring the result into view below a long form.
  // Keep the braces: newer browsers return a promise here, which React would call as a cleanup.
  useEffect(() => {
    outcome.current?.scrollIntoView({ block: "nearest" });
  }, [run, task.error]);

  function update(name: string, value: Params[string] | undefined) {
    setAccepted(false);
    // The last response belongs to the inputs it was sent with. Activity keeps it.
    setRun(undefined);
    setFollowError(false);
    setInput((old) => {
      const next = { ...old };
      if (value === undefined) delete next[name];
      else next[name] = value;
      return next;
    });
  }
  function settle(done: Order) {
    settleOrder(done, open.current);
    setOrder(undefined);
  }
  async function outdated() {
    // The old terms no longer apply. Nothing can run until the new ones are on screen.
    setDetail(undefined);
    await load();
    return new Error(
      t(
        "价格、接口定义或设置刚刚有变化，这次没有提交。请核对后再运行一次。",
        "The price, endpoint or your settings just changed, so nothing was sent. Check them and run again.",
      ),
    );
  }
  async function follow(result: RunView) {
    setRun(result);
    setAccepted(false);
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
    } catch {
      setFollowError(true);
    }
    // The other pages can fail to load even though this result is certain.
    await reload().catch(() => setStale(true));
  }
  async function place(next: Order) {
    let result: RunView;
    try {
      result = await submitOrder(api, next);
    } catch (error) {
      // Only a confirmed refusal frees the inputs. Otherwise keep the same request ID.
      if (!refused(error))
        throw new Error(
          t(
            "暂时无法确认这笔请求是否已提交。请检查网络和登录状态，再点“重试这笔请求”。如果它还没有送到平台，会按显示的价格批准并提交；已经送到平台就不会再调用一次。",
            "It is unclear whether this request was sent. Check your connection and sign-in, then press Retry this request. If it has not reached the provider yet, this approves and submits it at the price shown. Otherwise the provider is not called again.",
          ),
        );
      settle(next);
      if (error instanceof ApiError && error.status === 409) throw await outdated();
      throw error;
    }
    settle(next);
    setSent(next.input);
    await follow(result);
  }
  function start() {
    setRun(undefined);
    setFollowError(false);
    setStale(false);
    return task.run(async () => {
      const quote = detail?.quote;
      const preview = await previewOrder<Preview>(
        api,
        { routeId: e.routeId, input, quote },
        () => open.current,
      ).catch(async (error: unknown) => {
        throw error instanceof ApiError && error.status === 409 ? await outdated() : error;
      });
      if (!preview) return;
      // Only submit the terms that were on screen. The server checks the same quote again.
      if (preview.quote !== quote) throw await outdated();
      if (!preview.decision.allowed)
        throw new Error(
          decisionText(preview.decision.reason, t) +
            t(
              "。可在“预算”页调整，或到“记录”页核对费用。",
              " Adjust it in Budget or check charges in Activity.",
            ),
        );
      const next: Order = {
        routeId: e.routeId,
        requestId: crypto.randomUUID(),
        input,
        quote: preview.quote,
        approvalOnly: !preview.decision.auto,
        ...(preview.decision.bounded ? { maxCostUsd: preview.entry.priceUsd } : {}),
      };
      if (!fits(next))
        throw new Error(
          t("参数内容过长，请缩短后再运行。", "The inputs are too large. Shorten them and run again."),
        );
      keepOrder(next, entry.fields, entry);
      setApproved(entry);
      setOrder(next);
      await place(next);
    });
  }
  // Shown in both tabs, because an endpoint that cannot run has no Run tab.
  const unread = detailError && availability !== "connect" && (
    <div role="alert" className="flex flex-wrap items-center gap-3">
      <span>
        {t(
          "读不到这个接口的最新参数和价格，暂时不能运行。",
          "The current inputs and price could not be read, so this cannot run yet.",
        )}
      </span>
      <Button type="button" size="sm" variant="outline" onClick={load}>
        {t("重试", "Retry")}
      </Button>
    </div>
  );
  return (
    <Dialog open onClose={onClose} size="lg" className={dialogClass} initialFocusRef={target}>
      <DialogHeader onClose={onClose} closeLabel={t("关闭", "Close")}>
        <div className="flex flex-wrap items-center gap-2">
          <DialogTitle className="break-words">{title}</DialogTitle>
          <RouteBadge route={entry} />
        </div>
        {/* About shows the full text. */}
        <DialogDescription className="line-clamp-3 break-words">
          {subtitle || entry.description}
        </DialogDescription>
      </DialogHeader>
      <Tabs
        // The Run tab disappears if the live contract turns out to be unusable.
        key={String(runnable)}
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
                if (task.busy) return;
                if (order) void task.run(() => place(order));
                else if (!blocked && availability !== "connect") void start();
              }}
            >
              <DialogBody className="grid max-h-[55vh] min-w-0 gap-4 pt-1 text-sm">
                {priced.identity && priced.identity.length > 1 && (
                  <p className="text-muted-foreground">
                    {t("以下任填一项：", "Fill in any one of: ")}
                    {identityNames(priced.identity).join(t("、", ", "))}
                  </p>
                )}
                {[...priced.fields]
                  .sort((a, b) => rankField(b) - rankField(a))
                  .map((f) => (
                    <Parameter
                      key={f.name}
                      field={f}
                      value={values[f.name]}
                      draft={(order ? shown(values[f.name]) : drafts[f.name]) ?? ""}
                      onDraft={(text) => setDrafts((old) => ({ ...old, [f.name]: text }))}
                      changes={priced.effect !== "read"}
                      // Wait for the live definition. An unconfirmed request can only be checked.
                      disabled={task.busy || !detail || !!order}
                      onChange={(value) => update(f.name, value)}
                    />
                  ))}
                {loading && <p className="text-muted-foreground">{t("正在读取参数…", "Loading inputs…")}</p>}
                {!loading && !entry.detailed && availability === "connect" && (
                  <p className="text-muted-foreground">
                    {t("接入平台后才能读取参数。", "Connect the platform to load its inputs.")}
                  </p>
                )}
                {entry.detailed && entry.supported && !entry.fields.length && (
                  <p className="text-muted-foreground">{t("这个接口不需要参数。", "No inputs needed.")}</p>
                )}
                {entry.followUp && (
                  <p className="text-muted-foreground">
                    {t(
                      "这个接口只返回任务凭证。完成后要用 treg 的另一个接口领取结果。API Hub 不一定能运行它，可能要到 treg 里领取：",
                      "This endpoint returns a task receipt. Fetch the result afterwards with another treg tool. API Hub may not be able to run it, so you may need treg itself: ",
                    )}
                    <code className="break-all">{entry.followUp}</code>
                  </p>
                )}
                <div ref={outcome} className="grid min-w-0 gap-4 empty:hidden">
                  <Notice task={task} />
                  {unread}
                  {order && !task.busy && !task.error && (
                    <p role="status">
                      {t(
                        "上次提交的结果还没确认。点“重试这笔请求”：如果它还没有送到平台，会按显示的价格批准并提交；已经送到平台就只查看结果。",
                        "The last submission is still unconfirmed. Press Retry this request. If it has not reached the provider yet, this approves and submits it at the price shown. Otherwise it only shows the result.",
                      )}
                    </p>
                  )}
                  {run && sent && !sameInput(sent, input) && (
                    <div className="grid min-w-0 gap-2">
                      <span className="font-medium">
                        {t("这次结果对应的参数", "Inputs of this response")}
                      </span>
                      <Json data={sent} />
                    </div>
                  )}
                  {run && <ResultView run={run} />}
                  {run?.status === "unknown" && !task.busy && (
                    <p role="alert">
                      {t(
                        "这次调用的结果未知，但可能已经扣费。再次运行会重新提交并可能再扣一次，请先到“记录”页或平台核对。",
                        "The outcome of this call is unknown, but it may have been billed. Running again submits a new request and can be billed again, so check Activity or the provider first.",
                      )}
                    </p>
                  )}
                  {followError && (
                    <p role="alert">
                      {t(
                        "请求已提交，但暂时读不到最新状态。请到“记录”页查看，不要重复运行。",
                        "The request was sent but its latest status is unavailable. Check Activity instead of running it again.",
                      )}
                    </p>
                  )}
                  {run && ["submitting", "pending"].includes(run.status) && !task.busy && !followError && (
                    <p role="status">
                      {t(
                        "这笔请求还在处理，这里已停止自动更新。请到“记录”页点“更新进度”。“再次运行”会另外提交一笔，可能再次扣费。",
                        "This request is still running, but it is no longer updated here. Use Check status in Activity. Run again submits another request, which can be billed too.",
                      )}
                    </p>
                  )}
                  {stale && (
                    <p role="status">
                      {t(
                        "这次的结果没有问题，但预算和记录页没能更新，请稍后刷新。",
                        "This result is not affected, but Budget and Activity could not be updated. Refresh later.",
                      )}
                    </p>
                  )}
                </div>
              </DialogBody>
              {extraCharges(priced.limitations).map((note) => (
                <p key={note} className="mx-6 mt-3 text-sm">
                  {noteText(note, t)}
                </p>
              ))}
              {risky && entry.supported && (
                <label className="mx-6 mt-3 flex items-start gap-2 rounded-lg border p-3 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={accepted}
                    disabled={task.busy || !detail || !!order}
                    onChange={(event) => setAccepted(event.target.checked)}
                  />
                  <span>
                    {entry.effect === "write"
                      ? t(
                          "这个接口会写入、发送或删除内容，可能无法撤销。我确认要运行。",
                          "This endpoint writes, sends or deletes something and may be irreversible. Run it.",
                        )
                      : t(
                          "平台没有说明这个接口是否会修改数据。我确认要运行。",
                          "The platform does not say whether this endpoint changes data. Run it.",
                        )}
                  </span>
                </label>
              )}
              <DialogFooter className="flex-wrap pt-4">
                <span className="mr-auto text-sm">
                  {detailError && priced === entry ? (
                    t("价格待重新读取", "Price not available")
                  ) : total ? (
                    <span className="font-medium tabular-nums">
                      {t("预计扣费 ", "Estimated cost ") + money(total)}
                    </span>
                  ) : priced.priceUsd !== null && priced.unit === "call" && !priced.startingPrice ? (
                    <span className="font-medium tabular-nums">
                      {t("预计扣费 ", "Estimated cost ") + money(priced.priceUsd)}
                    </span>
                  ) : (
                    <Price e={priced} />
                  )}
                </span>
                {availability === "connect" && !order ? (
                  <Button type="button" onClick={() => navigateToApp("connections")}>
                    {status.label}
                  </Button>
                ) : (
                  <>
                    <Button
                      type="submit"
                      variant={run && !order ? "outline" : "default"}
                      disabled={task.busy || (!order && blocked)}
                    >
                      {task.busy ? <LoaderCircle className="animate-spin" /> : <Play />}
                      {task.busy
                        ? t("运行中", "Running")
                        : order
                          ? t("重试这笔请求", "Retry this request")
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
            {unread}
            {/* Without a live inspection, the search result cannot vouch for this. */}
            {(detail || availability === "connect") && (
              <p>
                <Badge variant={status.variant}>{status.label}</Badge>{" "}
                <span className="text-muted-foreground">{status.hint}</span>
              </p>
            )}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
              <Fact label={t("功能", "Purpose")}>{entry.description}</Fact>
              {entry.outputSummary && entry.outputSummary !== entry.description && (
                <Fact label={t("返回", "Returns")}>{entry.outputSummary}</Fact>
              )}
              <Fact label={t("价格", "Price")}>
                {detailError ? t("价格待重新读取", "Price not available") : <Price e={entry} />}
              </Fact>
              <Fact label={t("扣费方", "Billed by")}>{billerText(entry.biller, t)}</Fact>
              <Fact label={t("提供方", "Provider")}>{providerText(entry, t)}</Fact>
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
            {!entry.fixed && <Pricing rule={detail?.pricing} />}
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
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
function Parameter({
  field: f,
  value,
  draft,
  onDraft,
  changes,
  disabled: locked,
  onChange,
}: {
  field: Field;
  value: Params[string] | undefined;
  draft: string;
  onDraft: (text: string) => void;
  // Whether the call may change something.
  changes: boolean;
  disabled: boolean;
  onChange: (value: Params[string] | undefined) => void;
}) {
  const t = useLanguage();
  const disabled = locked || (value === null && f.type !== "json");
  const choices = f.enum ?? (f.type === "boolean" ? [true, false] : undefined);
  // A single-line input would drop the line breaks of a message or a file.
  const multiline =
    f.type === "string" &&
    f.in === "body" &&
    (f.maxLength ?? Infinity) > 100 &&
    !/(?:url|uri|link|id|email|domain)s?$/i.test(f.key ?? f.name);
  const hint =
    f.default !== undefined
      ? t("默认 ", "Default ") + shown(f.default)
      : f.example !== undefined
        ? t("例如 ", "e.g. ") + shown(f.example)
        : undefined;
  // Leaving an optional input empty omits it. For a call that only reads, that means the same as null,
  // unless there is a default. In a change, null can clear what is stored.
  const clearable =
    f.nullable && f.type !== "json" && (f.required || changes || (f.default ?? null) !== null);
  const control = (
    <label className="grid min-w-0 gap-1.5">
      <span className="flex flex-wrap items-baseline gap-x-2">
        <code className="break-all font-medium">{f.name}</code>
        {f.type === "json" && <span className="text-xs text-muted-foreground">JSON</span>}
        {!f.required && <span className="text-xs text-muted-foreground">{t("选填", "Optional")}</span>}
      </span>
      {choices ? (
        <select
          disabled={disabled}
          className="h-[var(--control-h-md)] rounded-[var(--control-r-md)] border border-input bg-background px-2"
          value={String(value ?? "")}
          onChange={(ev) => onChange(choices.find((v) => String(v) === ev.target.value))}
        >
          <option value="">{hint ?? "—"}</option>
          {choices.map((v) => (
            <option key={String(v)} value={String(v)}>
              {String(v)}
            </option>
          ))}
        </select>
      ) : f.type === "json" ? (
        // Nested values are edited as text. Anything that is not JSON is sent as plain text.
        <Textarea
          className="font-mono text-xs"
          disabled={disabled}
          placeholder={hint}
          value={draft}
          onChange={(ev) => {
            const text = ev.target.value;
            onDraft(text);
            const parsed = text.trim() ? parseInput(text) : undefined;
            onChange(parsed === null && !f.nullable ? undefined : parsed);
          }}
        />
      ) : multiline ? (
        <Textarea
          rows={1}
          className="min-h-[var(--control-h-md)]"
          disabled={disabled}
          placeholder={hint}
          value={String(value ?? "")}
          onChange={(ev) => onChange(ev.target.value || undefined)}
        />
      ) : (
        <Input
          disabled={disabled}
          type={f.type === "string" ? "text" : "number"}
          step={f.type === "number" ? "any" : undefined}
          placeholder={hint}
          value={String(value ?? "")}
          onChange={(ev) =>
            onChange(
              !ev.target.value ? undefined : f.type === "string" ? ev.target.value : Number(ev.target.value),
            )
          }
        />
      )}
      {f.type === "json" && typeof value === "string" && /^\s*[[{]/.test(value) && (
        <span role="alert" className="text-xs text-destructive">
          {t("JSON 格式不完整。", "This JSON is incomplete.")}
        </span>
      )}
      {f.description && <span className="break-words text-xs text-muted-foreground">{f.description}</span>}
    </label>
  );
  if (!clearable) return control;
  return (
    <div className="grid min-w-0 gap-1.5">
      {control}
      <label className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          disabled={locked}
          checked={value === null}
          onChange={(ev) => onChange(ev.target.checked ? null : undefined)}
        />
        {t("提交空值 null（通常表示清除）", "Send null, which usually clears the setting")}
      </label>
    </div>
  );
}
