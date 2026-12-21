import { useEffect, useRef, useState } from "react";
import { fetchAppApi, getBootstrap } from "@rome-os/app-web-sdk";

export type Translate = (zh: string, en: string) => string;

export function useLanguage(): Translate {
  const language = () => document.documentElement.lang || getBootstrap().shell?.locale || navigator.language;
  const [lang, setLang] = useState(language);
  useEffect(() => {
    const observer = new MutationObserver(() => setLang(language()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    return () => observer.disconnect();
  }, []);
  return (zh, en) => (lang.startsWith("zh") ? zh : en);
}

export async function api<T>(path: string, args?: unknown): Promise<T> {
  const res = await fetchAppApi(
    path,
    args === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args),
        },
  );
  const value = await res.json();
  if (!res.ok) throw new Error(value.error ?? "HTTP " + res.status);
  return value as T;
}

export function useRequest<T>() {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  async function load(path: string, args?: unknown) {
    const request = ++version.current;
    setBusy(true);
    setError("");
    try {
      const next = await api<T>(path, args);
      if (request !== version.current) return;
      setData(next);
      return next;
    } catch (e) {
      if (request === version.current) setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      if (request === version.current) setBusy(false);
    }
  }
  return {
    data,
    busy,
    load,
    error,
    reset: () => {
      ++version.current;
      setBusy(false);
      setData(undefined);
      setError("");
    },
  };
}

export function useCurrent<T>(path: string) {
  const request = useRequest<T>();
  useEffect(() => {
    const read = () => {
      if (!document.hidden) void request.load(path);
    };
    read();
    const timer = setInterval(read, 30_000);
    window.addEventListener("focus", read);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [path]);
  return request;
}

export function money(value: number | null | undefined) {
  return value == null ? "—" : "$" + Number(value.toFixed(8));
}

export function Json({ value }: { value: unknown }) {
  return (
    <pre className="max-h-96 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function ErrorText({ error }: { error: string }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive break-words">
      {error}
    </p>
  ) : null;
}

export function statusText(status: string, t: Translate) {
  const labels: Record<string, string> = {
    ok: t("成功", "Success"),
    unknown: t("结果未知，请先核对账单", "Unknown outcome. Check billing first."),
    pending: t("进行中", "Pending"),
    failed: t("失败", "Failed"),
    empty: t("无匹配结果", "No match"),
    preview: t("请求预览", "Request preview"),
  };
  return labels[status] ?? status;
}
