import { useState } from "react";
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
