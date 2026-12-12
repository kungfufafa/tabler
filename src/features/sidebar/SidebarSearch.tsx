import { Search, X } from "lucide-react";
import { useImperativeHandle, useRef, type FocusEventHandler, type Ref } from "react";
import { Kbd } from "@/components/Kbd";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { MenuEntry } from "@/features/objects/menu";
import { DropdownMenuEntries } from "@/features/objects/MenuEntries";
import { shortcutFor, useKeymapVersion } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";

const ITEMS_LABEL = "Search for item";
/** The item search's syntax (`compileSearch`), as the field's tooltip. */
export const ITEMS_SEARCH_HINT =
  'Fuzzy match. ^name$ anchors the start / end, | or , separates alternatives, "quotes" match exactly.';

/**
 * The sidebar's search field. Esc clears it, and leaves it once it is empty; ↓ hands focus to the
 * list below (`onArrowDown`), Enter acts on it (`onEnter`). Shows its focus shortcut (`kbdHint`)
 * while empty. With `menu`, the magnifier opens the field's menu (TablePlus: Search in Database…,
 * Matching Strategy ▸, Settings ▸).
 */
export function SidebarSearch({
  value,
  onChange,
  onFocus,
  onArrowDown,
  onEnter,
  preserveCellDraftOnFocus = false,
  placeholder = `${ITEMS_LABEL}...`,
  label = ITEMS_LABEL,
  hint = label === ITEMS_LABEL ? ITEMS_SEARCH_HINT : undefined,
  kbdHint = true,
  menu,
  className,
  ref,
}: {
  value: string;
  onChange: (v: string) => void;
  onFocus?: FocusEventHandler<HTMLInputElement>;
  onArrowDown?: () => void;
  /** Enter in the field (the Items search opens its first match). */
  onEnter?: () => void;
  preserveCellDraftOnFocus?: boolean;
  placeholder?: string;
  label?: string;
  /** Tooltip of the field (the item search explains its syntax). */
  hint?: string;
  kbdHint?: boolean;
  /** The field's menu (the magnifier becomes its trigger). */
  menu?: () => MenuEntry[];
  className?: string;
  ref?: Ref<HTMLInputElement>;
}) {
  // Read at render: the user can remap it (Settings ▸ Shortcuts).
  useKeymapVersion();
  const focusCombo = shortcutFor("sidebar.focus-search");
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => inputRef.current!, []);
  return (
    // A size container: the shortcut badge shows only where it fits beside the placeholder.
    <div className={cn("@container/search relative min-w-0 flex-1", className)}>
      {menu ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label="Search options"
            title="Search options"
            className="text-foreground hover:bg-accent data-[state=open]:bg-accent focus-visible:ring-sidebar-ring absolute top-1/2 left-[5px] z-10 flex size-5 -translate-y-1/2 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
          >
            <Search aria-hidden className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            <SearchMenuEntries build={menu} />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Search
          aria-hidden
          className="text-foreground pointer-events-none absolute top-1/2 left-[9px] size-3 -translate-y-1/2"
        />
      )}
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={onFocus}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            // A first Esc clears the text and stays, so the next search can be typed at once;
            // Esc on an empty field leaves it.
            if (value) onChange("");
            else (e.target as HTMLInputElement).blur();
          } else if (e.key === "ArrowDown" && onArrowDown) {
            e.preventDefault();
            onArrowDown();
          } else if (e.key === "Enter" && onEnter && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onEnter();
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        title={hint}
        className={cn(
          // Room on the right for the clear button, or for the badge once it shows.
          "bg-field dark:bg-field placeholder:text-muted-foreground focus-visible:ring-ring h-[25px] rounded-full border-0 pr-8 pl-[30px] text-xs shadow-none focus-visible:ring-1 md:text-xs",
          kbdHint && !value && "@min-[15rem]/search:pr-24",
        )}
        data-scope="sidebar"
        data-preserve-cell-draft={preserveCellDraftOnFocus || undefined}
      />
      <div className="pointer-events-none absolute top-1/2 right-1 -translate-y-1/2">
        {value ? (
          <button
            type="button"
            className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-sidebar-ring pointer-events-auto flex size-5 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
            onClick={() => {
              onChange("");
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        ) : (
          kbdHint &&
          focusCombo && (
            <Kbd combo={focusCombo} className="hidden @min-[15rem]/search:inline-flex" />
          )
        )}
      </div>
    </div>
  );
}

/** Builds the menu only while it is open (the content mounts on open). */
function SearchMenuEntries({ build }: { build: () => MenuEntry[] }) {
  return <DropdownMenuEntries entries={build()} />;
}
