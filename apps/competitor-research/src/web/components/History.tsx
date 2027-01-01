import { useState } from "react";
import { Plus } from "lucide-react";
import { buildAppUrl } from "@rome-os/app-web-sdk";
import { Alert, AlertDescription } from "@rome-os/ui/alert";
import { Button } from "@rome-os/ui/button";
import { Checkbox } from "@rome-os/ui/checkbox";
import { Spinner } from "@rome-os/ui/spinner";
import { Textarea } from "@rome-os/ui/textarea";
import { cn } from "@/lib/utils";
import { openChatOf, startResearch, type Item } from "../lib/api";
import { STRINGS, formatDate, type Lang, type Strings } from "../lib/i18n";
import { useDelete } from "../lib/useDelete";
import { ConfirmDelete } from "./Confirm";
import { RowMenu, reveal } from "./Menu";
import { NewDialog } from "./NewDialog";

export function History({ items, lang, embedded, stale, apiBase, onOpen }: { items: Item[]; lang: Lang; embedded: boolean; stale: boolean; apiBase: string; onOpen: (id: string) => void }) {
  const t = STRINGS[lang];
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<"new" | "analyze" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const del = useDelete(() => setPicked((p) => new Set([...p].filter((id) => items.some((i) => i.id === id)))));
  const picking = picked.size > 0;

  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const attached = items.filter((i) => picked.has(i.id));
  const closeDialog = () => { setDialog(null); setPicked(new Set()); };
  const openChat = (item: Item) => { setProblem(null); openChatOf(item, t.editMessage(item.title, item.id, item.folder)).catch((e) => setProblem(`${t.startFailed} ${e instanceof Error ? e.message : ""}`.trim())); };

  return (
    <main className={cn("mx-auto max-w-[920px] bg-[var(--app-canvas)] pb-32", embedded ? "px-4 pt-4" : "px-4 pt-5 sm:px-6 sm:pt-8")}>
      {stale ? (
        <Alert variant="warning" className="mb-4">
          <AlertDescription>{t.loadFailed}</AlertDescription>
        </Alert>
      ) : null}
      {problem ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      {items.length === 0 ? (
        <Empty t={t} onProblem={setProblem} />
      ) : (
        <>
          <header className="mb-5 flex items-center justify-between gap-4">
            <h1 className="text-lg font-medium">{t.title}</h1>
            <Button onClick={() => { setPicked(new Set()); setDialog("new"); }}>
              <Plus />
              {t.newResearch}
            </Button>
          </header>
          <div className={cn("flex flex-col", picking && "picking")}>
            {items.map((item) =>
              item.state === "done" ? (
                <DoneRow key={item.id} item={item} t={t} lang={lang} apiBase={apiBase} checked={picked.has(item.id)} picking={picking} onToggle={() => toggle(item.id)} onOpen={() => onOpen(item.id)} onDelete={() => del.ask(item)} />
              ) : (
                <LiveRow key={item.id} item={item} t={t} onOpen={() => openChat(item)} onDelete={() => del.ask(item)} />
              ),
            )}
          </div>
        </>
      )}

      {picking && !dialog ? (
        <div className="pointer-events-none sticky bottom-6 z-10 mt-6 flex justify-center">
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-2xl border border-border bg-card py-2 pl-4 pr-2 shadow-md">
            <span className="mr-1 min-w-0 truncate sm:mr-2">{t.picked(picked.size)}</span>
            <Button variant="ghost" className="shrink-0" onClick={() => setPicked(new Set())}>{t.cancel}</Button>
            <Button className="shrink-0" onClick={() => setDialog("analyze")}>{t.analyze}</Button>
          </div>
        </div>
      ) : null}

      <NewDialog open={dialog !== null} attached={dialog === "analyze" ? attached : []} t={t} apiBase={apiBase} onClose={closeDialog} />
      <ConfirmDelete title={del.target?.title ?? null} t={t} busy={del.busy} error={del.error} onConfirm={() => void del.confirm()} onClose={del.close} />
    </main>
  );
}

function Empty({ t, onProblem }: { t: Strings; onProblem: (m: string | null) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    onProblem(null);
    try {
      await startResearch(text.trim());
    } catch (e) {
      onProblem(`${t.startFailed} ${e instanceof Error ? e.message : ""}`.trim());
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto mt-[12vh] max-w-[600px]">
      <h1 className="mb-4 text-lg font-medium">{t.emptyTitle}</h1>
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void go(); } }}
        placeholder={t.placeholder}
        aria-label={t.emptyTitle}
        className="min-h-24 resize-none rounded-xl border border-border-strong bg-card px-3.5 py-3 text-base"
      />
      <div className="mt-4 flex justify-end">
        <Button disabled={!text.trim() || busy} onClick={() => void go()}>
          {busy ? <Spinner size="sm" /> : null}
          {t.start}
        </Button>
      </div>
      <div className="mt-7">
        {t.examples.map((e) => (
          <button key={e} type="button" onClick={() => setText(e)} className="-mx-3 block w-[calc(100%+1.5rem)] rounded-[10px] px-3 py-2.5 text-left text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-ring">
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The agent may write a link such as [Browser](/desktop) into a status line; show it as one, for Rome paths only. */
function StatusLine({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]+\]\(\/(?!\/)[^)\s]*\))/g);
  return (
    <>
      {parts.map((part, i) => {
        const m = /^\[([^\]]+)\]\((\/[^)\s]*)\)$/.exec(part);
        return m ? (
          <a key={i} href={m[2]} target="_top" className="relative z-[1] underline underline-offset-2">{m[1]}</a>
        ) : (
          part
        );
      })}
    </>
  );
}

const rowBase = "group relative -mx-3 rounded-xl p-3 transition-colors hover:bg-accent";

function LiveRow({ item, t, onOpen, onDelete }: { item: Item; t: Strings; onOpen: () => void; onDelete: () => void }) {
  const running = item.state === "running";
  const line = item.state === "stopped" ? t.stopped : item.statusLine;
  return (
    <div className={cn(rowBase, "grid grid-cols-[16px_1fr_auto] items-start gap-3 py-2.5")}>
      <button type="button" onClick={onOpen} aria-label={`${item.title}, ${t.openChat}`} className="absolute inset-0 rounded-xl focus-visible:outline focus-visible:outline-1 focus-visible:outline-ring" />
      {running ? (
        <Spinner size="xs" className="mt-0.5 text-sky-600 dark:text-sky-400" />
      ) : (
        <i className="mx-1 mt-1.5 size-2 rounded-full bg-amber-500 dark:bg-amber-400" />
      )}
      <div className="min-w-0">
        <div className="text-[15px] font-medium leading-snug">{item.title}</div>
        {line ? <div className={cn("mt-1 text-pretty", item.state === "running" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-300")}><StatusLine text={line} /></div> : null}
      </div>
      <RowMenu t={t} onDelete={onDelete} className={cn("relative z-[1]", reveal(false))} />
    </div>
  );
}

function DoneRow({ item, t, lang, apiBase, checked, picking, onToggle, onOpen, onDelete }: { item: Item; t: Strings; lang: Lang; apiBase: string; checked: boolean; picking: boolean; onToggle: () => void; onOpen: () => void; onDelete: () => void }) {
  return (
    <div className={cn(rowBase, "grid grid-cols-[88px_1fr] items-start gap-x-3 gap-y-1.5 sm:grid-cols-[144px_1fr_auto] sm:items-center sm:gap-5", checked && "bg-accent")}>
      <a
        href={buildAppUrl(item.id)}
        aria-label={item.title}
        onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); onOpen(); }}
        className="absolute inset-0 rounded-xl focus-visible:outline focus-visible:outline-1 focus-visible:outline-ring"
      />
      <div className="grid h-16 w-[88px] place-items-center overflow-hidden rounded-lg border border-border bg-card sm:h-[90px] sm:w-36">
        {item.cover ? <img src={`${apiBase}/research/${item.id}/cover`} alt="" loading="lazy" className="size-full object-cover object-[50%_20%]" /> : null}
      </div>
      <div className="min-w-0">
        <div className="text-balance text-[15px] font-medium leading-snug">{item.title}</div>
        <div className="mt-0.5 max-w-[34em] text-pretty text-muted-foreground sm:mt-1">{item.conclusion}</div>
      </div>
      <div className="relative z-[1] col-start-2 flex items-center gap-3 sm:col-start-auto">
        <span className="text-[13px] tabular-nums text-muted-foreground">{formatDate(item.doneAt || item.createdAt, lang)}</span>
        <Checkbox checked={checked} onCheckedChange={onToggle} aria-label={item.title} className={cn("sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100", picking && "sm:opacity-100", checked && "sm:opacity-100")} />
        <RowMenu t={t} onDelete={onDelete} className={reveal(false)} />
      </div>
    </div>
  );
}
