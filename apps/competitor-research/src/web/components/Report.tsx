import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Download, MessageCircle } from "lucide-react";
import { Alert, AlertDescription } from "@rome-os/ui/alert";
import { Button } from "@rome-os/ui/button";
import { Spinner } from "@rome-os/ui/spinner";
import { exportPdf, openChatOf, readReport, type Item } from "../lib/api";
import { STRINGS, type Lang } from "../lib/i18n";
import { useDelete } from "../lib/useDelete";
import { ConfirmDelete } from "./Confirm";
import { RowMenu } from "./Menu";

export function Report({ item, lang, onBack, onDeleted }: { item: Item; lang: Lang; onBack: () => void; onDeleted: () => void }) {
  const t = STRINGS[lang];
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const del = useDelete(onDeleted);
  // The report never changes while it is open, except when it is edited in the chat: refetch when the tab regains focus.
  const report = useQuery({ queryKey: ["report", item.id, item.doneAt], queryFn: () => readReport(item.id), refetchInterval: false, staleTime: 0 });

  const pdf = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await exportPdf(item.id, item.title);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const chat = () => {
    setProblem(null);
    openChatOf(item, t.editMessage(item.title, item.id, item.folder)).catch((e) => setProblem(`${t.startFailed} ${e instanceof Error ? e.message : ""}`.trim()));
  };

  return (
    <div className="flex h-[calc(100dvh-var(--app-top-offset,0px))] min-h-[480px] flex-col bg-[var(--app-canvas)]">
      <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-2 sm:px-4">
        <Button variant="ghost" className="-ml-1.5 pl-1.5" onClick={onBack}>
          <ChevronLeft />
          {t.back}
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={chat}>
            <MessageCircle />
            {t.askOrEdit}
          </Button>
          <Button disabled={busy} onClick={() => void pdf()}>
            {busy ? <Spinner size="sm" /> : <Download />}
            {t.exportPdf}
          </Button>
          <RowMenu t={t} onDelete={() => del.ask(item)} />
        </div>
      </div>
      {problem ? (
        <Alert variant="destructive" className="m-3 mb-0">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      {report.isPending ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Spinner label="Loading" />
        </div>
      ) : report.data ? (
        <iframe title={item.title} sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={report.data} className="w-full flex-1 border-0 bg-white" />
      ) : (
        <Alert variant="destructive" className="m-3">
          <AlertDescription>{t.reportFailed}</AlertDescription>
        </Alert>
      )}
      <ConfirmDelete title={del.target?.title ?? null} t={t} busy={del.busy} error={del.error} onConfirm={() => void del.confirm()} onClose={del.close} />
    </div>
  );
}
