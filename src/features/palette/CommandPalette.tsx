import { Command as CommandPrimitive } from "cmdk";
import {
  Check,
  Database,
  Lock,
  Minus,
  Plus,
  FileCode2,
  Layers,
  LayoutGrid,
  Search,
  Table2,
  TableProperties,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";
import { ColorDot } from "@/components/ColorDot";
import { Kbd } from "@/components/Kbd";
import { QuietStatus } from "@/components/QuietLoading";
import { TableIcon } from "@/components/TypeIcon";
import { claimPendingFileConnection, clearPendingFiles } from "@/features/deeplink/store";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { openCreateDatabase, openDropDatabase } from "@/features/admin/store";
import { TagPill } from "@/features/connections/badges";
import { activeEditorKey } from "@/features/editor/split";
import { useUiText } from "@/lib/i18n/messages";
import { comboFromEvent, isMac } from "@/lib/keys/combo";
import { findShortcut } from "@/lib/keys/keymap";
import { accentColor } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useActiveConnection, useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import type { ActionId } from "./actions";
import { usePaletteCommands, type PaletteCommands } from "./commands";
import type { MatchRange } from "./fuzzy";
import {
  COMMAND_PREFIX,
  completionOf,
  flattenSections,
  type PaletteIcon,
  type PaletteItem,
  type PaletteMenuEntry,
  type PaletteSection,
  type RankedItem,
} from "./items";
import { focusTabSurface } from "./focus";
import { recordMru } from "./mru";
import { usePaletteStore, type PaletteMode } from "./store";
import { usePaletteItems } from "./usePaletteItems";

type PaletteRun = () => unknown;

/** The workspace and pane owning a choice while the palette animates closed. */
function capturePaletteOrigin(): () => boolean {
  const view = useUiStore.getState().view;
  const tabId = useTabsStore.getState().activeId;
  const pane = tabId && activeEditorKey(tabId);
  const { activeId: connectionId, byId } = useConnectionsStore.getState();
  const database = connectionId ? byId[connectionId]?.info.currentDatabase : undefined;
  return () => {
    const current = useConnectionsStore.getState();
    const connection = connectionId ? current.byId[connectionId] : undefined;
    return (
      useUiStore.getState().view === view &&
      useTabsStore.getState().activeId === tabId &&
      (!tabId || activeEditorKey(tabId) === pane) &&
      current.activeId === connectionId &&
      connection?.info.currentDatabase === database &&
      !connection?.switchingDatabase
    );
  };
}

function reportFailure(e: unknown) {
  toast.error("Could not run the command", {
    description: e instanceof Error ? e.message : String(e),
  });
}

/** Runs a chosen command now. Failures surface as a toast; a newly activated tab gets focus. */
function execute(fn: PaletteRun) {
  const tabBefore = useTabsStore.getState().activeId;
  const viewBefore = useUiStore.getState().view;
  let result: unknown;
  try {
    result = fn();
  } catch (e) {
    reportFailure(e);
    return;
  }
  const tabAfter = useTabsStore.getState().activeId;
  const shown = useUiStore.getState().view === "workspace";
  if (tabAfter !== null && shown && (tabAfter !== tabBefore || viewBefore !== "workspace"))
    focusTabSurface();
  Promise.resolve(result).catch(reportFailure);
}

/** The palette each opener shows. */
const OPENER_MODES: Partial<Record<ActionId, PaletteMode>> = {
  "palette.open": "all",
  "palette.databases": "databases",
  "palette.connections": "connections",
};

const MODE_TEXT: Record<
  PaletteMode,
  { title: string; description: string; placeholder: string; empty: string }
> = {
  all: {
    title: "Open Anything",
    description:
      "Search tables, views, schemas, databases, open tabs, connections and commands. Type > to list every command.",
    placeholder: "Search tables, views, databases, connections and commands",
    empty: "No items",
  },
  databases: {
    title: "Open Database",
    description: "Open a database in its own workspace, or return to one already open.",
    placeholder: "Search for database…",
    empty: "No databases on this server",
  },
  connections: {
    title: "Switch Connection",
    description: "Switch to an open connection or connect a saved one.",
    placeholder: "Switch connection…",
    empty: "No saved connections",
  },
  objects: {
    title: "Search in Database",
    description:
      "Search every table, view and function of the database, in all of its schemas, loaded or not.",
    placeholder: "Search in database…",
    empty: "No tables, views or functions",
  },
};

const TAB_ICONS = {
  table: Table2,
  structure: TableProperties,
  query: FileCode2,
  tool: LayoutGrid,
} as const;

/** Open Anything (⌘P), Switch database (⌘K), Switch connection (⇧⌘K). */
export function CommandPalette() {
  const t = useUiText();
  const open = usePaletteStore((s) => s.open);
  const mode = usePaletteStore((s) => s.mode);
  const session = usePaletteStore((s) => s.session);
  const initialQuery = usePaletteStore((s) => s.initialQuery);
  const setOpen = usePaletteStore((s) => s.setOpen);
  const toggle = usePaletteStore((s) => s.toggle);
  const commands = usePaletteCommands();
  const pending = useRef<PaletteRun | null>(null);
  const restoreFocus = useRef<{ element: HTMLElement; isCurrent: () => boolean } | null>(null);

  // Remember what had focus (grid, editor, sidebar…) synchronously at the moment of opening,
  // before the dialog's input steals it.
  useEffect(
    () =>
      usePaletteStore.subscribe((s, prev) => {
        if (!s.open || prev.open) return;
        const fn = pending.current;
        if (fn) {
          // Reopened (⌘P…) before the previous choice ran, i.e. during the close animation, when
          // the dialog never unmounts and its close-focus callback never fires. Run the choice now,
          // from where focus was, rather than behind the reopened palette or not at all.
          pending.current = null;
          const target = restoreFocus.current;
          const focused = document.activeElement;
          if (
            target?.element.isConnected &&
            target.isCurrent() &&
            (focused === document.body || focused?.closest("[cmdk-root]"))
          )
            target.element.focus({ preventScroll: true });
          execute(fn);
        }
        const el = document.activeElement;
        // A quick reopen can find the old input still closing or body focused after it unmounted.
        // Keep the pending target so onCloseAutoFocus can restore it or focus the current tab.
        if (el?.closest("[cmdk-root]") || (el === document.body && restoreFocus.current)) return;
        restoreFocus.current =
          el instanceof HTMLElement && el !== document.body
            ? { element: el, isCurrent: capturePaletteOrigin() }
            : null;
      }),
    [],
  );

  /** Runs the chosen command once focus is back where it was before the palette opened. */
  const flush = useCallback(() => {
    const fn = pending.current;
    pending.current = null;
    if (fn) window.setTimeout(() => execute(fn), 0);
  }, []);

  const runAfterClose = useCallback(
    (fn: PaletteRun, abandon?: () => void) => {
      const isCurrent = capturePaletteOrigin();
      const run = () => (isCurrent() ? fn() : abandon?.());
      pending.current = run;
      setOpen(false);
      // Safety net should the close-focus callback not fire (e.g. the shell unmounts).
      window.setTimeout(() => {
        if (pending.current === run) flush();
      }, 500);
    },
    [flush, setOpen],
  );

  const toggleMode = useCallback(
    (next: PaletteMode) => {
      // Same fallback as the global ⌘K: without a connection there are no databases to list.
      const connected = useConnectionsStore.getState().activeId !== null;
      toggle(next === "databases" && !connected ? "connections" : next);
    },
    [toggle],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) clearPendingFiles();
        setOpen(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-preserve-cell-draft
        onEscapeKeyDown={(e) => {
          if (e.isComposing || e.repeat) e.preventDefault();
        }}
        onCloseAutoFocus={(e) => {
          // A modal Radix dialog returns focus to its trigger, and the palette has none: put focus
          // back where it was ourselves, then run the chosen command from there.
          e.preventDefault();
          // A late callback from a previous closing while the palette is open again: the reopened
          // palette owns focus, and the choice already ran when it reopened.
          if (usePaletteStore.getState().open) return;
          const target = restoreFocus.current;
          restoreFocus.current = null;
          const focused = document.activeElement;
          if (target && (!focused || focused === document.body)) {
            if (target.element.isConnected && target.isCurrent())
              target.element.focus({ preventScroll: true });
            else if (useUiStore.getState().view === "workspace") focusTabSurface();
          }
          flush();
        }}
        className="bg-popover ring-foreground/10 top-[14dvh] flex max-h-[calc(86dvh-1rem)] max-w-[calc(100%-2rem)] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-[min(620px,calc(100%-2rem))]"
      >
        <DialogTitle className="sr-only">{t(MODE_TEXT[mode].title)}</DialogTitle>
        <DialogDescription className="sr-only">{t(MODE_TEXT[mode].description)}</DialogDescription>
        <PaletteBody
          key={session}
          mode={mode}
          initialQuery={initialQuery}
          commands={commands}
          onRun={runAfterClose}
          onToggle={toggleMode}
        />
      </DialogContent>
    </Dialog>
  );
}

function PaletteBody({
  mode,
  initialQuery = "",
  commands,
  onRun,
  onToggle,
}: {
  mode: PaletteMode;
  /** What the query starts as (Search in Database… hands over the sidebar's search). */
  initialQuery?: string;
  commands: PaletteCommands;
  onRun: (fn: PaletteRun, abandon?: () => void) => void;
  onToggle: (mode: PaletteMode) => void;
}) {
  const t = useUiText();
  // Not deferred on purpose: ↩ right after typing must act on the results for what was typed.
  // Ranking is cheap (a few ms for thousands of tables) and at most TABLE_LIMIT rows render.
  const [query, setQuery] = useState(initialQuery);
  const data = usePaletteItems(query, commands, mode);
  const text = MODE_TEXT[mode];
  // Switch Connection with nothing to list: offer the next step, as TablePlus's welcome window
  // always offers "Create a new connection", instead of a dead end.
  const sections = useMemo<PaletteSection[]>(
    () =>
      mode === "connections" && data.sections.length === 0
        ? [newConnectionSection(commands)]
        : data.sections,
    [mode, data.sections, commands],
  );
  const flat = useMemo(() => flattenSections(sections), [sections]);

  // Selection belongs to a query: a new query selects its best match.
  const [selection, setSelection] = useState<{ query: string; key: string } | null>(null);
  const selected =
    (selection?.query === query
      ? flat.find((item) => item.key === selection.key && !item.disabled)
      : undefined) ??
    flat.find((item) => !item.disabled) ??
    null;
  const selectedKey = selected?.key ?? "";
  const modClick = useRef(false);
  // Every list (TablePlus): a click only selects a row, a double-click or ↩ opens it, ⌘-click
  // opens it in a new tab at once. A stray click while moving the pointer opens nothing.
  const pointerSelect = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const objects = (mode === "all" || mode === "objects") && !data.commandMode;
  // Inline completion (TablePlus): the rest of the selected object's name after what was typed.
  // (Not for a command listed after the objects: Tab would put its title in the query.)
  const ghost =
    objects && selected && selected.group !== "actions" ? completionOf(query, selected.label) : "";

  // A new query selects its best match, the first row. cmdk does not scroll to it because the
  // selected value is controlled (it never sees the selection change), so reset the scroll here.
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);

  const choose = (item: PaletteItem, alt: boolean) => {
    // Keys pressed during the close animation still reach the (fading) input; ignore them.
    const { open, session } = usePaletteStore.getState();
    if (item.disabled || !open || item.destinationAvailable?.() === false) return;
    // "Load All Schemas": the list grows in place.
    if (item.keepOpen) {
      execute(item.run);
      return;
    }
    const alternative = alt ? item.runAlt : undefined;
    const choice =
      !alternative && item.acceptsWaitingSqlFiles ? claimPendingFileConnection() : undefined;
    onRun(() => {
      const result = alternative ? alternative() : item.run(choice);
      if (result === false) {
        // A destination can change while the palette closes. Keep its search unless a newer
        // session opened or the originating editor refused to leave an incomplete draft.
        const palette = usePaletteStore.getState();
        if (!palette.open && palette.session === session && item.destinationAvailable?.() === false)
          palette.openPalette(mode, query);
      } else if (!item.noRecent) recordMru(item.key);
      return result;
    }, choice?.finish);
  };

  /** A row's right-click entry: most close the palette first, Copy Name keeps it open. */
  const runMenuEntry = (entry: PaletteMenuEntry) => {
    if (!usePaletteStore.getState().open) return;
    if (entry.keepOpen) execute(entry.run);
    else onRun(entry.run);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    modClick.current = false;
    pointerSelect.current = false;
    if (e.nativeEvent.isComposing) return;
    const combo = comboFromEvent(e.nativeEvent);
    // Global openers are suppressed while a dialog has focus. Honor the current bindings here.
    const opener = findShortcut(combo, "global");
    const toggleTo = opener && OPENER_MODES[opener.id];
    if (toggleTo) {
      // A fresh press can reopen the palette while its exit animation is still running.
      e.preventDefault();
      if (!e.repeat) onToggle(toggleTo);
    } else if (e.key === "Enter" && e.repeat) {
      // The key may still be held from a choice in the previous opening.
      e.preventDefault();
    } else if (combo === "Mod+Enter" && selected) {
      e.preventDefault();
      choose(selected, true);
    } else if (ghost && selected && (combo === "Tab" || (combo === "Right" && caretAtEnd(e)))) {
      // Accept the completion.
      e.preventDefault();
      setQuery(selected.label);
    }
  };

  return (
    <CommandPrimitive
      label={t(text.title)}
      shouldFilter={false}
      loop
      value={selectedKey}
      onValueChange={(key) => setSelection({ query, key })}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-col"
    >
      <div className="border-border flex h-11 shrink-0 items-center gap-2.5 border-b px-3.5">
        <Search aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <div className="relative h-full min-w-0 flex-1">
          {ghost && (
            <div
              aria-hidden
              data-testid="palette-completion"
              className="pointer-events-none absolute inset-0 flex items-center overflow-hidden text-base whitespace-pre"
            >
              <span className="invisible">{query}</span>
              <span className="text-muted-foreground">{ghost}</span>
            </div>
          )}
          <CommandPrimitive.Input
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={t(text.placeholder)}
            className="placeholder:text-muted-foreground relative h-full w-full bg-transparent text-base outline-none"
          />
        </div>
        {data.connection && (
          <span className="text-muted-foreground flex max-w-[40%] shrink-0 items-center gap-1.5 text-xs">
            <ColorDot color={data.connection.color} size={6} />
            <span className="truncate">
              {data.connection.name}
              {objects && data.schema && <span> · {data.schema}</span>}
            </span>
          </span>
        )}
      </div>

      <CommandPrimitive.List
        ref={listRef}
        className={cn(
          "max-h-[min(440px,58dvh)] min-h-0 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 pb-1.5",
          "**:[[cmdk-group-heading]]:text-muted-foreground **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-end **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium",
        )}
      >
        {data.sections.length === 0 && (
          <div className="text-muted-foreground px-3 py-2 text-xs">
            {t(query.trim() ? "No matches" : text.empty)}
          </div>
        )}
        {sections.map((section) => (
          <Section
            key={section.id}
            section={section}
            onChoose={choose}
            modClick={modClick}
            pointerSelect={pointerSelect}
            onMenu={(key) => setSelection({ query, key })}
            onMenuEntry={runMenuEntry}
          />
        ))}
      </CommandPrimitive.List>

      <Footer
        selected={selected}
        hint={objects && mode === "all"}
        databaseActions={mode === "databases"}
        onRun={onRun}
      />
    </CommandPrimitive>
  );
}

function caretAtEnd(e: ReactKeyboardEvent): boolean {
  const input = e.target;
  return (
    input instanceof HTMLInputElement &&
    input.selectionStart === input.value.length &&
    input.selectionEnd === input.value.length
  );
}

/** The single "New Connection…" row under an empty Switch Connection list. */
function newConnectionSection(commands: PaletteCommands): PaletteSection {
  const item: PaletteItem = {
    key: "empty:connection.new",
    group: "actions",
    label: "New Connection…",
    icon: { type: "action", icon: Plus },
    acceptsWaitingSqlFiles: true,
    run: (choice) => commands.newConnection(choice),
    verb: "Run",
    noRecent: true,
  };
  return { id: "actions", items: [{ item, ranges: [] }], more: 0 };
}

/** Stands in for items that are still loading (tables, databases…). */
function LoadingRow({ what }: { what: string }) {
  const t = useUiText();
  return <QuietStatus>{t("Loading {items}…", { items: t(what) })}</QuietStatus>;
}

/** A headed group (⌘K, ⇧⌘K), or Open Anything's flat list without a heading. */
function Section({
  section,
  onChoose,
  modClick,
  pointerSelect,
  onMenu,
  onMenuEntry,
}: {
  section: PaletteSection;
  onChoose: (item: PaletteItem, alt: boolean) => void;
  modClick: RefObject<boolean>;
  /** A click only selects (cmdk already did on hover), a double-click chooses; ⌘-click chooses. */
  pointerSelect: RefObject<boolean>;
  /** A row's context menu opens or a click lands on it: select that row. */
  onMenu: (key: string) => void;
  onMenuEntry: (entry: PaletteMenuEntry) => void;
}) {
  const t = useUiText();
  const body = (
    <>
      {section.items.map((ranked) => (
        <PaletteRow
          key={ranked.item.key}
          ranked={ranked}
          t={t}
          showKind={section.showKind ?? false}
          onPointerDown={(e) => {
            modClick.current = isMac ? e.metaKey : e.ctrlKey;
            pointerSelect.current = true;
          }}
          onSelect={() => {
            const alt = modClick.current;
            const byPointer = pointerSelect.current;
            modClick.current = false;
            pointerSelect.current = false;
            if (byPointer && !alt) {
              // A plain click: the row is selected, nothing opens (that is ↩ or a double-click).
              onMenu(ranked.item.key);
              return;
            }
            onChoose(ranked.item, alt);
          }}
          onDoubleClick={() => onChoose(ranked.item, false)}
          onMenu={() => onMenu(ranked.item.key)}
          onMenuEntry={onMenuEntry}
        />
      ))}
      {section.loading !== undefined && <LoadingRow what={section.loading} />}
      {section.more > 0 && (
        <div className="text-muted-foreground px-2 py-1 text-xs tabular-nums">
          {t("{count} more, keep typing to narrow down", { count: section.more.toLocaleString() })}
        </div>
      )}
    </>
  );
  if (section.heading === undefined) return <div className="pt-1.5">{body}</div>;
  return <CommandPrimitive.Group heading={t(section.heading)}>{body}</CommandPrimitive.Group>;
}

function PaletteRow({
  ranked,
  t,
  showKind,
  onSelect,
  onPointerDown,
  onDoubleClick,
  onMenu,
  onMenuEntry,
}: {
  ranked: RankedItem;
  t: ReturnType<typeof useUiText>;
  /** Open Anything's objects: the kind on the right instead of the detail after the label. */
  showKind: boolean;
  onSelect: () => void;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick?: () => void;
  onMenu: () => void;
  onMenuEntry: (entry: PaletteMenuEntry) => void;
}) {
  const row = (
    <PaletteItemRow
      ranked={ranked}
      t={t}
      showKind={showKind}
      onSelect={onSelect}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
    />
  );
  const menu = ranked.item.menu;
  if (!menu || menu.length === 0) return row;
  return (
    <ContextMenu onOpenChange={(open) => open && onMenu()}>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        {menu.map((entry) => (
          <Fragment key={entry.label}>
            {entry.separated && <ContextMenuSeparator />}
            <ContextMenuItem
              variant={entry.destructive ? "destructive" : "default"}
              disabled={entry.disabled}
              onSelect={() => onMenuEntry(entry)}
            >
              {t(entry.label)}
            </ContextMenuItem>
          </Fragment>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function PaletteItemRow({
  ranked: { item, ranges },
  t,
  showKind,
  onSelect,
  onPointerDown,
  onDoubleClick,
  ...rest
}: {
  ranked: RankedItem;
  t: ReturnType<typeof useUiText>;
  showKind: boolean;
  onSelect: () => void;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick?: () => void;
}) {
  return (
    <CommandPrimitive.Item
      // ContextMenuTrigger (asChild) hands its handlers and data attributes down.
      {...rest}
      value={item.key}
      disabled={item.disabled}
      onSelect={onSelect}
      // A ContextMenuTrigger parent composes its own pointer handler into this one.
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      className="data-[selected=true]:bg-brand-soft relative flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm outline-none select-none aria-disabled:opacity-60"
    >
      <ItemIcon icon={item.icon} />
      <span className="min-w-0 truncate">
        <Highlight text={item.label} ranges={ranges} />
      </span>
      {item.tag && <TagPill tag={item.tag} />}
      {item.readOnly && (
        <Lock className="text-muted-foreground size-3 shrink-0" aria-label={t("Read-only")} />
      )}
      {item.detail && !showKind && (
        <span className="text-muted-foreground min-w-0 shrink-[3] truncate text-xs">
          {item.detail}
        </span>
      )}
      {item.dirty && (
        <span
          className="bg-warning size-1.5 shrink-0 rounded-full"
          title={t("Unsaved changes")}
          aria-label={t("Unsaved changes")}
        />
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
        {item.meta && (
          <span className="text-muted-foreground font-mono text-xs tabular-nums">{item.meta}</span>
        )}
        {item.current && (
          <Check className="text-brand-foreground size-3.5 shrink-0" aria-label={t("Current")} />
        )}
        {item.combo && <Kbd combo={item.combo} />}
        {showKind && item.kind && (
          <span className="text-muted-foreground text-xs">{t(item.kind)}</span>
        )}
      </span>
    </CommandPrimitive.Item>
  );
}

function ItemIcon({ icon }: { icon: PaletteIcon }) {
  switch (icon.type) {
    case "table":
      return <TableIcon kind={icon.kind} />;
    case "tab": {
      const Icon = TAB_ICONS[icon.kind];
      return <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />;
    }
    case "connection":
      return (
        <Database
          aria-hidden
          className="size-3.5 shrink-0"
          style={{ color: accentColor(icon.color) }}
        />
      );
    case "database":
      return <Database aria-hidden className="text-muted-foreground size-3.5 shrink-0" />;
    case "schema":
      return <Layers aria-hidden className="text-muted-foreground size-3.5 shrink-0" />;
    case "action": {
      const Icon = icon.icon;
      return <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />;
    }
  }
}

/**
 * Matched characters: semibold and tinted towards the accent. Search hits use a stronger accent
 * mix than the general foreground-safe brand text to remain distinct in dense results.
 */
const MATCH_CLASS =
  "bg-transparent font-semibold text-[color-mix(in_oklab,var(--brand)_50%,var(--foreground))]";

/** Renders `text` with the fuzzy-matched ranges emphasised. */
function Highlight({ text, ranges }: { text: string; ranges: readonly MatchRange[] }) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([start, end]) => {
    if (start > pos) parts.push(text.slice(pos, start));
    parts.push(
      <mark key={start} className={MATCH_CLASS}>
        {text.slice(start, end)}
      </mark>,
    );
    pos = end;
  });
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

function Footer({
  selected,
  hint,
  databaseActions,
  onRun,
}: {
  selected: PaletteItem | null;
  /** Shows "Type > for all commands" (Open Anything's object list). */
  hint: boolean;
  /** ⌘K: the database list's + / − buttons. */
  databaseActions: boolean;
  onRun: (fn: PaletteRun) => void;
}) {
  const t = useUiText();
  const [hintBefore, hintAfter] = t("Type {prefix} for all commands").split("{prefix}");
  return (
    <div className="border-border bg-surface-2 text-muted-foreground flex h-7 shrink-0 items-center gap-3 border-t px-3 text-xs">
      {databaseActions && <DatabaseButtons selected={selected} onRun={onRun} />}
      <span className="flex items-center gap-1">
        <Kbd combo="Up" />
        <Kbd combo="Down" />
        {t("Navigate")}
      </span>
      {selected && (
        <span className="flex items-center gap-1">
          <Kbd combo="Enter" />
          {t(selected.verb)}
        </span>
      )}
      {selected?.runAlt && (
        <span className="flex items-center gap-1">
          <Kbd combo="Mod+Enter" />
          {t(selected.altLabel ?? "Alternate")}
        </span>
      )}
      {hint && (
        <span className="ml-auto flex items-center gap-1" data-testid="palette-command-hint">
          {hintBefore}
          <Kbd combo={COMMAND_PREFIX} />
          {hintAfter}
        </span>
      )}
      <span className={cn("flex items-center gap-1", !hint && "ml-auto")}>
        <Kbd combo="Escape" />
        {t("Close")}
      </span>
    </div>
  );
}

/**
 * ⌘K's "+" (New Database…) and "−" (Drop the selected database), like the buttons under
 * TablePlus's database list. PostgreSQL and MySQL only; the current database cannot be dropped.
 */
function DatabaseButtons({
  selected,
  onRun,
}: {
  selected: PaletteItem | null;
  onRun: (fn: PaletteRun) => void;
}) {
  const t = useUiText();
  const active = useActiveConnection();
  const driver = active?.info.driver;
  if (!active || (driver !== "postgres" && driver !== "mysql")) return null;
  const connectionId = active.info.connectionId;
  const database =
    selected?.group === "databases" && selected.icon.type === "database" ? selected : null;
  const dropTitle = !database
    ? "Drop Database… (select a database)"
    : database.current
      ? "The current database cannot be dropped"
      : t("Drop {name}…", { name: database.label });
  const button =
    "hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex size-5 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
  return (
    <span
      className="-ml-1.5 flex items-center gap-0.5"
      onKeyDown={(event) => {
        // Let the focused button activate before cmdk can handle Enter as a row selection.
        if (event.key === "Enter") event.stopPropagation();
      }}
    >
      <button
        type="button"
        aria-label={t("New Database…")}
        title={t("New Database…")}
        className={button}
        onClick={() => onRun(() => openCreateDatabase(connectionId))}
      >
        <Plus aria-hidden className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label={t("Drop Database…")}
        title={t(dropTitle)}
        className={button}
        disabled={!database || database.current === true}
        onClick={() => database && onRun(() => openDropDatabase(connectionId, database.label))}
      >
        <Minus aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}
