import "./styles.css";
import { useEffect, useState } from "react";
import {
  buildAppUrl,
  getCurrentAppPath,
  navigateToApp,
  subscribeToAppPath,
  type RomeAppBootstrap,
} from "@rome-os/app-web-sdk";
import { Button } from "@rome-os/ui/button";
import { Input } from "@rome-os/ui/input";
import {
  Measure,
  Page,
  PageDescription,
  PageHeader,
  PageHeading,
  PageNav,
  PageNavLink,
  PageTitle,
  SectionTitle,
} from "@rome-os/ui/page";
import { KeyRound } from "lucide-react";
import type { Call } from "../lib/runtime";
import { Explorer } from "./Explorer";
import { ErrorText, Json, money, statusText, useLanguage, useRequest, useCurrent } from "./ui";

type Settings = { configured: boolean };
type Balance = { balanceUsd: number; heldUsd?: number };

export default function App(_props: { bootstrap: RomeAppBootstrap }) {
  const t = useLanguage();
  const [path, setPath] = useState(getCurrentAppPath);
  const settings = useRequest<Settings>();
  const balance = useRequest<Balance>();
  const configured = !!settings.data?.configured;
  const nav = [
    ["", t("接口", "Catalog")],
    ["calls", t("调用记录", "History")],
    ["settings", t("设置", "Settings")],
  ];
  useEffect(() => subscribeToAppPath(setPath), []);
  useEffect(() => {
    void settings.load("settings");
  }, []);
  const active = path === "calls" || path === "settings" ? path : "";
  return (
    <Page className="min-h-full bg-[var(--app-canvas)]">
      <PageHeader>
        <PageHeading>
          <PageTitle>
            <button onClick={() => navigateToApp("")}>Monid</button>
          </PageTitle>
          <PageDescription>
            {t(
              "查找公开数据接口，比较单价并追踪运行结果。",
              "Find public data endpoints, compare prices and track your runs.",
            )}
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <PageNav aria-label="Monid">
        {nav.map(([route, label]) => (
          <PageNavLink
            key={route}
            href={buildAppUrl(route)}
            active={active === route}
            onClick={(e) => {
              e.preventDefault();
              navigateToApp(route);
            }}
          >
            {label}
          </PageNavLink>
        ))}
      </PageNav>
      <Measure className="flex flex-col gap-5 pb-32">
        <ErrorText error={settings.error} />
        {!settings.data && settings.busy && <p>{t("加载中…", "Loading…")}</p>}
        {settings.data && active !== "settings" && !configured && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted p-3 text-sm">
            <p className="min-w-44 flex-1">
              {t(
                "配置 Monid API Key 后即可搜索、预览和调用。",
                "Add a Monid API key to search, preview and run endpoints.",
              )}
            </p>
            <Button variant="outline" size="sm" onClick={() => navigateToApp("settings")}>
              <KeyRound />
              {t("去设置", "Open settings")}
            </Button>
          </div>
        )}
        {settings.data && active === "" && (
          <Explorer configured={configured} id={path.startsWith("endpoint/") ? path.slice(9) : ""} />
        )}
        {active === "calls" && <History configured={configured} />}
        {settings.data && active === "settings" && (
          <>
            <Credential
              configured={configured}
              save={async (credential) => {
                const saved = await settings.load("settings", { credential });
                if (saved) balance.reset();
                return !!saved;
              }}
            />
            {configured && (
              <div className="flex flex-col gap-3">
                <SectionTitle>{t("钱包", "Wallet")}</SectionTitle>
                {balance.data && (
                  <p className="text-lg font-semibold tabular-nums">
                    {money(balance.data.balanceUsd)}
                    <span className="ml-3 text-sm font-normal text-muted-foreground">
                      {t("冻结", "Held")} {money(balance.data.heldUsd)}
                    </span>
                  </p>
                )}
                <Button
                  className="self-start"
                  variant="outline"
                  disabled={balance.busy}
                  onClick={() => void balance.load("account", {})}
                >
                  {balance.busy
                    ? t("查询中…", "Checking…")
                    : t("测试连接并查询余额", "Test connection and check balance")}
                </Button>
                <ErrorText error={balance.error} />
              </div>
            )}
          </>
        )}
      </Measure>
    </Page>
  );
}

function Credential({ configured, save }: { configured: boolean; save: (v: string | null) => Promise<boolean> }) {
  const t = useLanguage();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [saved, setSaved] = useState(false);
  async function update(next: string | null) {
    setBusy(true);
    if (await save(next)) {
      setValue("");
      setRemove(false);
      setSaved(true);
    }
    setBusy(false);
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() && !busy) void update(value.trim());
      }}
    >
      <SectionTitle>
        Monid API Key · {configured ? t("已配置", "Configured") : t("未配置", "Not configured")}
      </SectionTitle>
      <p className="text-sm text-muted-foreground">
        {t(
          "凭据以明文保存在本机应用数据库。请勿粘贴到聊天中。",
          "Stored in plain text in this app’s local database. Keep credentials out of chat.",
        )}
      </p>
      <Input
        type="password"
        autoComplete="off"
        aria-label="API Key"
        disabled={busy}
        value={value}
        placeholder={configured ? t("输入新凭据以替换", "Enter a replacement") : "API Key"}
        onChange={(e) => {
          setValue(e.target.value);
          setSaved(false);
          setRemove(false);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !value.trim()}>
          {busy ? t("处理中…", "Working…") : t("保存", "Save")}
        </Button>
        {configured && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => (remove ? void update(null) : setRemove(true))}
          >
            {remove ? t("确认移除凭据", "Confirm removal") : t("移除", "Remove")}
          </Button>
        )}
        {remove && (
          <Button type="button" variant="ghost" onClick={() => setRemove(false)}>
            {t("取消", "Cancel")}
          </Button>
        )}
      </div>
      {saved && (
        <p role="status" className="text-sm">
          {configured ? t("凭据已保存。", "Credential saved.") : t("凭据已移除。", "Credential removed.")}
        </p>
      )}
    </form>
  );
}

function History({ configured }: Settings) {
  const t = useLanguage();
  const [offset, setOffset] = useState(0);
  const path = "calls?offset=" + offset;
  const { data, error, busy, load } = useCurrent<{ items: Call[]; more: boolean }>(path);
  const result = useRequest<unknown>();
  const [selected, setSelected] = useState("");
  const rows = data?.items ?? [];
  const unknown = rows.filter((row) => row.costUsd === null).length;
  return (
    <>
      <ErrorText error={error} />
      {!data && busy && <p>{t("加载中…", "Loading…")}</p>}
      {data && !rows.length && (
        <p className="text-muted-foreground">
          {t("暂无调用记录。免费预览不会写入记录。", "No calls yet. Previews are not recorded.")}
        </p>
      )}
      {rows.length > 0 && (
        <div>
          <p className="text-sm text-muted-foreground">
            {t("本页已知费用", "Known charges on this page")} · {rows.length} {t("次调用", "calls")}
          </p>
          <p className="mt-1 text-xl font-semibold tabular-nums">
            {money(unknown === rows.length ? null : rows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0))}
          </p>
          {unknown > 0 && (
            <p className="text-sm">
              {unknown} {t("次费用未知，未计入合计", "unknown charges excluded")}
            </p>
          )}
        </div>
      )}
      <div className="divide-y">
        {rows.map((row) => (
          <div key={row.id} className="flex flex-col gap-2 py-4 text-sm">
            <div className="flex items-start justify-between gap-2">
              <span className="break-all font-mono">{row.endpoint}</span>
              <strong className="shrink-0 tabular-nums">{money(row.costUsd)}</strong>
            </div>
            <p>
              {statusText(row.status, t)} · {new Date(row.createdAt).toLocaleString()} · {row.source}
              {row.httpStatus && " · HTTP " + row.httpStatus} · {t("上限", "Limit")} {money(row.maxCostUsd)}
              {row.providerStatus && " · Provider " + row.providerStatus}
            </p>

            {row.remoteId && (
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all text-xs text-muted-foreground">{row.remoteId}</code>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!configured || result.busy}
                  onClick={async () => {
                    setSelected(row.id);
                    result.reset();
                    await result.load("result", { remoteId: row.remoteId });
                    await load(path);
                  }}
                >
                  {selected === row.id && result.busy ? t("查询中…", "Checking…") : t("查询运行结果", "Check run")}
                </Button>
              </div>
            )}
            {selected === row.id && (
              <>
                <ErrorText error={result.error} />
                {result.data != null && <Json value={result.data} />}
              </>
            )}
          </div>
        ))}
      </div>
      {(offset > 0 || data?.more) && (
        <div className="flex gap-2">
          <Button variant="outline" disabled={busy || !offset} onClick={() => setOffset(offset - 50)}>
            {t("上一页", "Previous")}
          </Button>
          <Button variant="outline" disabled={busy || !data?.more} onClick={() => setOffset(offset + 50)}>
            {t("下一页", "Next")}
          </Button>
        </div>
      )}
    </>
  );
}
