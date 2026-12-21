import { useState } from "react";
import type { Translate } from "./helpers";

export function decisionText(reason: string, t: Translate) {
  const messages: Record<string, string> = {
    "Confirmation requested": "本次调用明确要求人工确认",
    "Automatic public reads are disabled": "未开启公开内容自动读取",
    "Price meets or exceeds the automatic approval threshold": "价格达到或超过免确认阈值",
    "Confirm uncertain final cost": "最终费用不确定，需要确认",
    "Within spending policy": "符合自动调用条件",
    "Insufficient remaining budget.": "剩余预算不足",
    "Spending is paused.": "已暂停提交",
    "Cannot enforce a total cost ceiling with active limits.": "已设置限额，无法保证费用上限的请求已被拦截",
    "An earlier uncapped charge is still unknown.": "先前的调用仍有费用未确认",
  };
  return t(messages[reason] ?? reason, reason);
}

export function money(value: number | null) {
  return value === null ? "—" : "$" + value.toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");
}
export function Json({ data }: { data: unknown }) {
  return (
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
      {JSON.stringify(data, null, 2)}
    </pre>
  );
}
export function useTask() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [note, setNote] = useState("");
  async function run(fn: () => Promise<void | string>) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      setNote((await fn()) || "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, note, run };
}
export function Notice({ task }: { task: ReturnType<typeof useTask> }) {
  return task.error ? (
    <p role="alert" className="text-destructive">
      {task.error}
    </p>
  ) : task.note ? (
    <p role="status">{task.note}</p>
  ) : null;
}
