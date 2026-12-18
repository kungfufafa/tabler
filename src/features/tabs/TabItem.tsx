import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { hasCellDraft } from "@/features/datagrid/useDraftWork";
import { pendingCount } from "@/features/staging/model";
import { openNewQueryTab } from "@/features/editor/newTab";
import { useSplitDraft } from "@/features/editor/split";
import { useStructureStore } from "@/features/structure/store";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { useUiText } from "@/lib/i18n/messages";
import type { ActionId } from "@/features/palette/actions";
import { windowsChrome } from "@/lib/platform";
import { accentColor } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import { isTableTab, scopeTabs, useTabsStore, type Tab } from "@/stores/tabs";
import { useTableTabsStore } from "@/stores/tableTabs";
import { startTabRename, stopTabRename, useTabRenameStore } from "./renameStore";
import { tabIcon } from "./tabIcon";
import { moveTabToNewWindow } from "./windowHandoff";

function Shortcut({ id }: { id: ActionId }) {
  const keys = shortcutFor(id);
  return keys ? <ContextMenuShortcut>{formatCombo(keys)}</ContextMenuShortcut> : null;
}

/**
 * Staged row edits plus staged DDL ops of a table's tab (both views keep their work while the other
 * one shows), or the unsaved editor buffers of a query tab.
 */
function useUnsaved(tab: Tab): number {
  const rows = useTableTabsStore((s) => {
    if (!isTableTab(tab)) return 0;
    const slice = s.slices[tab.id];
    return slice ? pendingCount(slice.staging) : 0;
  });
  const ddl = useStructureStore((s) => (isTableTab(tab) ? (s.byTab[tab.id]?.ops.length ?? 0) : 0));
  const splitDraft = useSplitDraft(tab.id);
  if (tab.kind === "query") return Number(!!tab.dirty) + Number(splitDraft);
  return rows + ddl;
}

/**
 * Whether a table tab's label carries its schema: another tab of the workspace shows a table of the
 * same name from another schema, or the table is not in the schema the workspace is on. A renamed
 * tab keeps the name it was given.
 */
function useShowSchema(tab: Tab): boolean {
  const currentSchema = useConnectionsStore((s) => s.byId[tab.connectionId]?.currentSchema ?? null);
  const clash = useTabsStore((s) =>
    isTableTab(tab)
      ? s.tabs.some(
          (o) =>
            o.id !== tab.id &&
            o.connectionId === tab.connectionId &&
            isTableTab(o) &&
            o.table.name === tab.table.name &&
            o.table.schema !== tab.table.schema,
        )
      : false,
  );
  if (!isTableTab(tab) || !tab.table.schema || tab.title !== tab.table.name) return false;
  return clash || (currentSchema !== null && tab.table.schema !== currentSchema);
}

function TabMenu({ tab }: { tab: Tab }) {
  const t = useUiText();
  // The context menu acts within the tab's workspace (its connection).
  const switchingDatabase = useConnectionsStore((s) => s.byId[tab.connectionId]?.switchingDatabase);
  const canReopen = useConnectionsStore(
    (s) =>
      s.byId[tab.connectionId]?.status === "connected" &&
      !s.byId[tab.connectionId]?.switchingDatabase &&
      !s.disconnecting.includes(tab.connectionId),
  );
  const hasClosed = useTabsStore((s) =>
    s.closed.some((entry) => entry.connectionId === tab.connectionId),
  );
  // In a split workspace Close Others / to the Right act within the tab's own group.
  const count = useTabsStore((s) => scopeTabs(s, tab.connectionId, tab).length);
  const isLast = useTabsStore((s) => {
    const own = scopeTabs(s, tab.connectionId, tab);
    return own[own.length - 1]?.id === tab.id;
  });
  const store = useTabsStore.getState;
  return (
    <ContextMenuContent
      className="min-w-48"
      // Rename Tab changes focus to the text field, not back to the tab.
      onCloseAutoFocus={(e) => {
        if (useTabRenameStore.getState().renamingId === tab.id) e.preventDefault();
      }}
    >
      <ContextMenuItem
        disabled={switchingDatabase}
        onSelect={() => openNewQueryTab(tab.connectionId)}
      >
        New Tab
        <Shortcut id="tab.new-query" />
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => void moveTabToNewWindow(tab.id)}>
        Move Tab to New Window
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => store().close(tab.id)}>
        Close Tab
        <Shortcut id="tab.close" />
      </ContextMenuItem>
      <ContextMenuItem disabled={count < 2} onSelect={() => store().closeOthers(tab.id)}>
        Close other Tabs
      </ContextMenuItem>
      <ContextMenuItem disabled={isLast} onSelect={() => store().closeToRight(tab.id)}>
        Close Tabs to the Right
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => store().closeAll(tab.connectionId)}>
        Close all Tabs
      </ContextMenuItem>
      {hasClosed && (
        <ContextMenuItem
          disabled={!canReopen}
          onSelect={() => store().reopenClosed(tab.connectionId)}
        >
          {t("Reopen Closed Tab")}
          <Shortcut id="tab.reopen-closed" />
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => startTabRename(tab.id)}>Rename Tab</ContextMenuItem>
    </ContextMenuContent>
  );
}

/** The tab's title as a text field (Rename Tab): ↩ or leaving it renames, ⎋ keeps the name. */
function TitleInput({ tab }: { tab: Tab }) {
  const [value, setValue] = useState(tab.title);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    // A closing context menu hands focus back to its trigger first; take it after that.
    const timer = setTimeout(() => {
      ref.current?.focus();
      ref.current?.select();
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  const finish = (rename: boolean, refocus = false) => {
    if (done.current) return;
    done.current = true;
    // Finished with Enter or Esc: keep the keyboard on the tab instead of dropping focus to the
    // page when the field goes away.
    if (refocus) ref.current?.closest<HTMLElement>("[role=tab]")?.focus();
    if (rename) useTabsStore.getState().rename(tab.id, value);
    stopTabRename();
  };
  return (
    <input
      ref={ref}
      aria-label="Tab name"
      value={value}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true, true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false, true);
        }
      }}
      onBlur={() => finish(true)}
      // Typing and selecting text must not drag, activate or close the tab.
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="bg-background ring-brand h-6 w-full min-w-0 rounded-md px-1 text-center text-[12px] leading-4 ring-1 outline-none select-text"
    />
  );
}

export function TabItem({
  tab,
  active,
  groupFocused = true,
  onActivate,
  onClose,
}: {
  tab: Tab;
  /** The tab its group shows. */
  active: boolean;
  /** False in the group of a split workspace that does not have the focus. */
  groupFocused?: boolean;
  onActivate: () => boolean;
  onClose: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
  });
  const color = useConnectionsStore((s) => s.byId[tab.connectionId]?.info.color ?? null);
  const pin = useTabsStore((s) => s.pin);
  const renaming = useTabRenameStore((s) => s.renamingId === tab.id);
  const unsaved = useUnsaved(tab);
  const showSchema = useShowSchema(tab);
  const Icon = tabIcon(tab);
  const subtitle = isTableTab(tab) ? (tab.table.schema ?? undefined) : undefined;
  const name = subtitle ? `${subtitle}.${tab.title}` : tab.title;
  const preview = isTableTab(tab) && tab.preview === true;
  const unsavedLabel =
    tab.kind === "query"
      ? "Unsaved changes"
      : `${unsaved} pending change${unsaved === 1 ? "" : "s"}`;
  const hint = preview ? " (preview: double-click to keep it open)" : "";
  const closeButton = (
    <button
      type="button"
      aria-label={`Close ${tab.title}`}
      // ⌘W, Delete on the focused tab and the context menu close tabs from the keyboard without
      // a stop per tab.
      tabIndex={-1}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.button === 1) {
          e.preventDefault();
          onClose();
        } else if (e.button === 0 && hasCellDraft(tab.id)) {
          // Leave the editor focused until the click can open the close confirmation.
          e.preventDefault();
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      className={cn(
        "text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset",
        // macOS puts the close button at the tab's left edge, Windows (TablePlus included) at its
        // right edge. The title keeps symmetric padding either way, so it stays centred. On
        // Windows the shown tab is already filled with the accent colour, so hover goes darker.
        windowsChrome ? "hover:bg-foreground/10 right-1" : "hover:bg-accent left-1",
        // The open tab shows its close button. Tabs with unsaved work show a dot until hover.
        unsaved === 0 && !active && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
      )}
    >
      {unsaved > 0 && (
        <span
          data-slot="tab-dirty-dot"
          className="bg-warning size-2 rounded-full group-hover:hidden group-has-[button:focus-visible]:hidden"
        />
      )}
      <X
        aria-hidden
        className={cn(
          "size-3.5",
          unsaved > 0 && "hidden group-hover:block group-has-[button:focus-visible]:block",
        )}
      />
    </button>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          style={
            {
              transform: CSS.Translate.toString(transform),
              transition,
              // The line under the visible tab is in the connection's colour.
              "--tab-accent": accentColor(color),
            } as CSSProperties
          }
          {...attributes}
          {...listeners}
          role="tab"
          aria-selected={active}
          aria-label={unsaved > 0 ? `${name} (${unsavedLabel})` : name}
          // Roving tab stop (WAI-ARIA tabs): Tab reaches the shown tab, the arrows walk the others
          // (TabStrip's tablist handles them).
          tabIndex={active ? 0 : -1}
          data-tab-id={tab.id}
          data-preview={preview || undefined}
          title={(unsaved > 0 ? `${name} — ${unsavedLabel}` : name) + hint}
          onPointerDown={(e) => {
            if (e.button === 1) {
              // Middle-click closes (and must not start autoscroll).
              e.preventDefault();
              onClose();
              return;
            }
            if (e.button !== 0) return;
            if (!onActivate()) {
              e.preventDefault();
              return;
            }
            listeners?.onPointerDown?.(e);
          }}
          onMouseDown={(e) => {
            if (e.button === 1) e.preventDefault();
          }}
          // A preview tab (italic) becomes a regular one on double-click; a query tab's title
          // turns into a text field to rename it.
          onDoubleClick={(e) => {
            if (e.target instanceof Element && e.target.closest("button")) return;
            if (!active && !onActivate()) return;
            if (preview) pin(tab.id);
            else if (tab.kind === "query") startTabRename(tab.id);
          }}
          className={cn(
            // macOS document tabs (TablePlus): the tabs share the whole bar in equal widths (one tab
            // spans it), down to 110px each; past that the row scrolls.
            "group focus-visible:ring-ring relative flex min-w-[110px] flex-[1_1_0] cursor-default items-center text-[12px] leading-4 transition-colors select-none focus-visible:ring-1 focus-visible:ring-inset",
            windowsChrome
              ? // TablePlus for Windows draws plain titles with no dividers, and the shown tab as a
                // full pill (25px) centred in the 30px bar.
                "mx-0.5 my-auto h-[25px] rounded-full"
              : "border-border h-full border-r last:border-r-0",
            active
              ? [
                  "text-foreground font-medium forced-colors:outline forced-colors:-outline-offset-1 forced-colors:outline-[Highlight]",
                  // Fainter in the group of a split workspace that does not have the focus.
                  windowsChrome
                    ? groupFocused
                      ? "bg-tab-active"
                      : "bg-tab-active/50"
                    : [
                        "bg-background after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-0.5",
                        "after:bg-(--tab-accent)",
                        !groupFocused && "after:opacity-40",
                      ],
                ]
              : [
                  "text-muted-foreground hover:text-foreground",
                  windowsChrome ? "hover:bg-accent/60" : "hover:bg-accent",
                ],
            isDragging && "bg-surface z-10 opacity-80 shadow-sm dark:shadow-none",
          )}
        >
          {!windowsChrome && closeButton}
          <span className="flex min-w-0 flex-1 items-center justify-center gap-2 px-7">
            {!windowsChrome && (
              <Icon
                className={cn(
                  "size-4 shrink-0",
                  active && groupFocused ? "text-brand-foreground" : "text-muted-foreground",
                )}
                aria-hidden
              />
            )}
            {renaming ? (
              <TitleInput tab={tab} />
            ) : (
              <span className={cn("truncate", preview && "italic")}>
                {showSchema && isTableTab(tab) && (
                  <span className="opacity-60">{tab.table.schema}.</span>
                )}
                {tab.title}
              </span>
            )}
          </span>
          {windowsChrome && closeButton}
        </div>
      </ContextMenuTrigger>
      <TabMenu tab={tab} />
    </ContextMenu>
  );
}
