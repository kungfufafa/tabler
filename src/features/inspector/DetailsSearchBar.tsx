import { ChevronDown, Search, SlidersHorizontal } from "lucide-react";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatCombo } from "@/lib/keys/combo";
import { useUiText } from "@/lib/i18n/messages";
import { shortcutFor } from "@/lib/keys/keymap";
import type { InspectorMode } from "@/stores/inspector";
import { useUiStore } from "@/stores/ui";
import { focusDetailsField } from "./fields";

/**
 * TablePlus's row-detail search row: a round "Search for field" pill (magnifier + chevron), and a
 * sliders button whose menu switches Details / Cell View and closes the sidebar. Without `onQuery`
 * (a driver's own row view, which has no field list to filter) only the options button shows.
 */
export function DetailsSearchBar({
  query = "",
  onQuery,
  mode,
  onMode,
}: {
  query?: string;
  onQuery?: (query: string) => void;
  mode: InspectorMode;
  onMode: (mode: InspectorMode) => boolean;
}) {
  const t = useUiText();
  const toggle = useUiStore((s) => s.toggleInspector);
  const closeKeys = shortcutFor("ui.toggle-inspector");
  const controls = useRef<HTMLDivElement>(null);
  const rejected = useRef(false);
  return (
    <div ref={controls} className="flex h-6 shrink-0 items-center justify-end gap-1.5 pr-1.5 pl-2">
      {onQuery && (
        <div className="relative min-w-0 flex-1">
          <span
            aria-hidden
            className="text-foreground pointer-events-none absolute top-1/2 left-[7px] flex -translate-y-1/2 items-center"
          >
            <Search className="size-3.5" strokeWidth={2} />
            <ChevronDown className="-ml-px size-2.5" strokeWidth={2.5} />
          </span>
          <input
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query !== "") {
                e.preventDefault();
                onQuery("");
              }
            }}
            placeholder={t("Search for field")}
            aria-label={t("Search for field")}
            spellCheck={false}
            autoComplete="off"
            className="bg-field text-foreground placeholder:text-muted-foreground focus-visible:ring-ring/50 h-6 w-full min-w-0 rounded-full border border-transparent pr-2.5 pl-[31px] text-[12px] transition-colors outline-none focus-visible:ring-2 [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("Details options")}
            title={t("Details options")}
            className="text-foreground hover:bg-accent dark:hover:bg-accent size-6 shrink-0 rounded-md"
          >
            <SlidersHorizontal className="size-[18px]" strokeWidth={1.5} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-44"
          data-row-details=""
          onCloseAutoFocus={(event) => {
            if (!rejected.current) return;
            rejected.current = false;
            const draft = controls.current?.closest("aside")?.querySelector("[data-details-draft]");
            if (focusDetailsField(draft)) event.preventDefault();
          }}
        >
          <DropdownMenuRadioGroup
            value={mode}
            onValueChange={(v) => {
              rejected.current = !onMode(v === "cell" ? "cell" : "row");
            }}
          >
            <DropdownMenuRadioItem value="row">{t("Details")}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="cell">{t("Cell View")}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              rejected.current = !toggle();
            }}
          >
            {t("Close Row Details")}
            {closeKeys && <DropdownMenuShortcut>{formatCombo(closeKeys)}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
