import { Button } from "@rome-os/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@rome-os/ui/dialog";
import type { Strings } from "../lib/i18n";

export function ConfirmDelete({ title, t, busy, error, onConfirm, onClose }: { title: string | null; t: Strings; busy: boolean; error: string | null; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog open={title !== null} onClose={onClose} size="sm">
      <DialogHeader>
        <DialogTitle>{t.deleteTitle(title ?? "")}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <p className="text-muted-foreground">{t.deleteBody}</p>
        {error ? <p className="mt-2 text-destructive">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{t.cancel}</Button>
        <Button variant="destructive" disabled={busy} onClick={onConfirm}>{t.delete}</Button>
      </DialogFooter>
    </Dialog>
  );
}
