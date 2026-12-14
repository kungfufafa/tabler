import { Columns3, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ColumnMeta } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor, useKeymapVersion } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { BAR_HOVER, BarTooltip } from "./BarParts";

/**
 * TablePlus's Columns menu: Columns to Show… opens an applied column filter; Jump and Replace
 * stay quick actions in the menu. The picker builds an explicit list of columns to show; an empty
 * list means the default, all columns visible.
 */
export function ColumnsMenu({
  columns,
  hidden,
  open,
  onOpenChange,
  onApplyColumns,
  onJumpToColumn,
  onSearchReplace,
}: {
  columns: ColumnMeta[];
  hidden: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplyColumns: (visible: string[]) => void;
  onJumpToColumn: () => void;
  onSearchReplace: () => void;
}) {
  const keymapVersion = useKeymapVersion();
  void keymapVersion;
  const returnFocus = useRef<HTMLElement | null>(null);
  const openPickerAfterMenu = useRef(false);
  const addColumn = useRef<HTMLButtonElement>(null);
  const selectedColumns = useRef<HTMLDivElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [addValue, setAddValue] = useState("");

  useLayoutEffect(() => {
    if (!open) return;
    const el = document.activeElement;
    returnFocus.current = el instanceof HTMLElement && el !== document.body ? el : null;
  }, [open]);

  const allNames = columns.map((column) => column.name);
  const visibleNames = allNames.filter((name) => !hidden.includes(name));
  const startPicker = () => {
    // Like TablePlus, an empty list means the default: show every column.
    setDraft(hidden.length === 0 ? [] : visibleNames);
    openPickerAfterMenu.current = true;
  };
  const apply = () => {
    const chosen = draft.length > 0 ? draft.filter((name) => allNames.includes(name)) : allNames;
    if (chosen.length === 0) return;
    onApplyColumns(chosen);
    setPickerOpen(false);
  };
  const requireFreshEnter = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  };
  const removeColumn = (name: string, button: HTMLButtonElement) => {
    if (button.ownerDocument.activeElement === button) {
      // Move to an existing control before removing the focused row.
      const buttons = selectedColumns.current?.querySelectorAll("button");
      const index = draft.indexOf(name);
      const next = buttons?.[index + 1] ?? buttons?.[index - 1] ?? addColumn.current;
      next?.focus({ preventScroll: true });
    }
    setDraft((current) => current.filter((item) => item !== name));
  };

  return (
    <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <BarTooltip label="Show / hide columns" action="grid.columns">
          <DropdownMenuTrigger asChild>
            <PopoverAnchor asChild>
              <Button
                variant="ghost"
                size="xs"
                aria-label="Columns"
                aria-pressed={hidden.length > 0}
                className={cn(
                  "text-muted-foreground hover:text-foreground transition-colors @max-sm:px-1",
                  BAR_HOVER,
                  hidden.length > 0 && "text-brand-foreground hover:text-brand-foreground",
                )}
              >
                <Columns3 />
                <span className="@max-3xl:hidden">Columns</span>
                {hidden.length > 0 && (
                  <span className="tabular-nums">
                    {visibleNames.length}/{columns.length}
                  </span>
                )}
              </Button>
            </PopoverAnchor>
          </DropdownMenuTrigger>
        </BarTooltip>
        <DropdownMenuContent
          side="top"
          align="end"
          className="w-64"
          onCloseAutoFocus={(event) => {
            if (!openPickerAfterMenu.current) return;
            // Wait for the menu's focus scope to close before opening the anchored picker.
            event.preventDefault();
            openPickerAfterMenu.current = false;
            setPickerOpen(true);
          }}
        >
          <DropdownMenuItem onSelect={startPicker}>Columns to Show…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => window.setTimeout(onJumpToColumn, 0)}>
            Jump to Column…
            <DropdownMenuShortcut>
              {formatCombo(shortcutFor("grid.jump-column") ?? "")}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => window.setTimeout(onSearchReplace, 0)}>
            Search and Replace Within Table…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PopoverContent
        side="top"
        align="end"
        className="w-80 gap-2.5 p-2.5"
        onInteractOutside={(event) => {
          // The user has chosen another focus target, so closing the picker should leave it there.
          if (!event.defaultPrevented) returnFocus.current = null;
        }}
        onCloseAutoFocus={(event) => {
          const element = returnFocus.current;
          returnFocus.current = null;
          if (!element?.isConnected) return;
          event.preventDefault();
          element.focus({ preventScroll: true });
        }}
      >
        <Select
          value={addValue}
          onValueChange={(value) => {
            setAddValue("");
            if (value === "all") setDraft([]);
            else {
              const name = value.slice("column:".length);
              setDraft((current) => (current.includes(name) ? current : [...current, name]));
            }
          }}
        >
          <SelectTrigger
            ref={addColumn}
            aria-label="Add a column"
            size="sm"
            onKeyDown={requireFreshEnter}
            className="w-full"
          >
            <SelectValue placeholder="Add a column" />
          </SelectTrigger>
          <SelectContent align="start" position="popper">
            <SelectItem value="all">All columns</SelectItem>
            {columns.map((column) => (
              <SelectItem key={column.name} value={`column:${column.name}`}>
                {column.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div
          ref={selectedColumns}
          aria-label="Selected columns"
          className="border-input/60 bg-background/40 flex h-32 flex-col gap-0.5 overflow-auto rounded-md border p-1.5"
        >
          {draft.map((name) => (
            <div key={name} className="flex min-h-6 items-center justify-between gap-1">
              <span className="text-muted-foreground truncate font-mono text-xs">{name}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${name}`}
                onKeyDown={requireFreshEnter}
                onClick={(event) => removeColumn(name, event.currentTarget)}
              >
                <X />
              </Button>
            </div>
          ))}
        </div>
        <div className="flex justify-between">
          <Button variant="outline" size="xs" onClick={() => setDraft([])}>
            Clear
          </Button>
          <Button size="xs" onClick={apply}>
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
