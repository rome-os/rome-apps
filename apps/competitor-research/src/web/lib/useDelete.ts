import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { deleteItem } from "./api";

/** Delete with a confirmation step: ask(item) opens it, confirm() deletes. */
export function useDelete(onDone?: () => void) {
  const qc = useQueryClient();
  const [target, setTarget] = useState<{ id: string; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    target,
    busy,
    error,
    ask: (item: { id: string; title: string }) => { setError(null); setTarget(item); },
    close: () => setTarget(null),
    confirm: async () => {
      if (!target) return;
      setBusy(true);
      setError(null);
      try {
        await deleteItem(target.id);
        setTarget(null);
        await qc.invalidateQueries({ queryKey: ["items"] });
        onDone?.();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
  };
}
