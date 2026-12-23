import { useEffect, useRef, useState } from "react";
import { Button } from "@rome-os/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@rome-os/ui/dialog";
import { Textarea } from "@rome-os/ui/textarea";
import { Spinner } from "@rome-os/ui/spinner";
import { startResearch, type Item } from "../lib/api";
import type { Strings } from "../lib/i18n";

/** The New research dialog. With reports attached it is Analyze together. */
export function NewDialog({ open, attached, t, apiBase, onClose }: { open: boolean; attached: Item[]; t: Strings; apiBase: string; onClose: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (open) { setText(""); setError(null); } }, [open]);

  const submit = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      await startResearch(attached.length ? `${body}\n\n${t.analyzeBlock(attached.map((i) => ({ title: i.title, id: i.id, folder: i.folder })))}` : body);
      onClose();
    } catch (e) {
      setError(`${t.startFailed} ${e instanceof Error ? e.message : ""}`.trim());
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} initialFocusRef={ref}>
      <DialogHeader>
        <DialogTitle>{attached.length ? t.analyze : t.newResearch}</DialogTitle>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        {attached.length ? (
          <ul className="flex flex-col gap-2 pb-1">
            {attached.map((i) => (
              <li key={i.id} className="flex items-center gap-2.5">
                <img src={`${apiBase}/research/${i.id}/cover`} alt="" className="h-7 w-11 rounded border border-border object-cover object-top" />
                <span className="min-w-0 truncate">{i.title}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <Textarea
          ref={ref}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
          placeholder={attached.length ? t.analyzePlaceholder : t.placeholder}
          aria-label={attached.length ? t.analyze : t.newResearch}
          className="min-h-24 resize-none rounded-xl border border-border-strong bg-card px-3.5 py-3 text-base"
        />
        {error ? <p className="text-destructive">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{t.cancel}</Button>
        <Button disabled={!text.trim() || busy} onClick={() => void submit()}>
          {busy ? <Spinner size="sm" /> : null}
          {t.start}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
