import { useEffect, useState } from "react";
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

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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
  if (!res.ok) throw new ApiError(res.status, value.error ?? "HTTP " + res.status);
  return value as T;
}
