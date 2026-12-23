import "./styles.css";
import { useCallback, useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { getCurrentAppPath, navigateToApp, subscribeToAppPath, type RomeAppBootstrap } from "@rome-os/app-web-sdk";
import { Alert, AlertDescription } from "@rome-os/ui/alert";
import { Spinner } from "@rome-os/ui/spinner";
import { History } from "./components/History";
import { Report } from "./components/Report";
import { listItems } from "./lib/api";
import { STRINGS, langOf } from "./lib/i18n";

// Running research shows progress without the guardian asking: poll quickly while anything is live.
const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchInterval: 30_000, refetchOnWindowFocus: true } },
});

const ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const idFromPath = (): string | null => {
  const p = getCurrentAppPath().replace(/^\/+|\/+$/g, "");
  return ID.test(p) ? p : null;
};

export default function App({ bootstrap }: { bootstrap: RomeAppBootstrap }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Page bootstrap={bootstrap} />
    </QueryClientProvider>
  );
}

function Page({ bootstrap }: { bootstrap: RomeAppBootstrap }) {
  const lang = langOf(bootstrap.shell.locale);
  const t = STRINGS[lang];
  const qc = useQueryClient();
  const [id, setId] = useState<string | null>(idFromPath);
  useEffect(() => subscribeToAppPath(() => setId(idFromPath())), []);
  const go = useCallback((next: string | null) => {
    setId(next);
    navigateToApp(next ?? "");
  }, []);

  const items = useQuery({
    queryKey: ["items"],
    queryFn: listItems,
    refetchInterval: (q) => (q.state.data?.some((i) => i.state === "running" || i.state === "waiting") ? 4_000 : 30_000),
  });

  if (items.isPending) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-muted-foreground">
        <Spinner label="Loading" />
      </div>
    );
  }
  if (!items.data) {
    return (
      <div className="mx-auto max-w-[920px] px-6 pt-8">
        <Alert variant="destructive">
          <AlertDescription>{t.loadFailed}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const open = id ? items.data.find((i) => i.id === id && i.state === "done") : undefined;
  if (open) {
    return <Report key={open.id} item={open} lang={lang} onBack={() => go(null)} onDeleted={() => { void qc.invalidateQueries({ queryKey: ["items"] }); go(null); }} />;
  }
  return (
    <History
      items={items.data}
      lang={lang}
      embedded={bootstrap.shell.mode === "embedded"}
      stale={items.isError}
      apiBase={bootstrap.apiBase}
      onOpen={(next) => go(next)}
    />
  );
}
