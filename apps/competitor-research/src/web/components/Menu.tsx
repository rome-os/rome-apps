import { MoreHorizontal, Trash2 } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@rome-os/ui/dropdown-menu";
import { IconButton } from "@rome-os/ui/icon-button";
import { cn } from "@/lib/utils";
import type { Strings } from "../lib/i18n";

/** The ⋯ menu with the one thing it holds: delete. Confirmation is the caller's. */
export function RowMenu({ t, onDelete, className }: { t: Strings; onDelete: () => void; className?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton size="sm" label={t.more} icon={<MoreHorizontal />} className={className} onClick={(e) => e.stopPropagation()} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 />
          {t.delete}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const reveal = (picking: boolean) => cn("transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 data-[state=open]:opacity-100", picking && "sm:opacity-100");
