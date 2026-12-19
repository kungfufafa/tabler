import { Plug, SlidersHorizontal } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import { Button } from "@/components/ui/button";
import { DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  searchMenu,
  searchSettingsEntries,
  settingsEntries,
  type MenuEntry,
} from "@/features/objects/menu";
import {
  DropdownMenuEntries,
  ObjectDropdownMenuContent,
  ObjectMenu,
} from "@/features/objects/MenuEntries";
import { searchHint } from "@/features/objects/search";
import { useAction } from "@/features/palette/actions";
import { usePaletteStore } from "@/features/palette/store";
import { QueriesPane } from "@/features/queries/QueriesPane";
import {
  showSidebarPane,
  useSidebarPaneId,
  type SidebarPaneId,
} from "@/features/queries/sidebarPane";
import { shortcutFor } from "@/lib/keys/keymap";
import { useUiText } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";
import { capsOf } from "@/lib/caps";
import { useActiveConnection, type OpenConnection } from "@/stores/connections";
import { pinScope, usePinned } from "@/stores/pins";
import { EMPTY_RECENT, useRecent } from "@/stores/recent";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { GroupDialogHost } from "./GroupDialog";
import { useGroups } from "./groups";
import { HistoryPane } from "./HistoryPane";
import { lazyKey, useLazyLoad } from "./lazyLoad";
import { SchemaTree, type SchemaTreeHandle } from "./SchemaTree";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarSearch } from "./SidebarSearch";
import { setMatchStrategy, useSidebarPrefs } from "./sidebarPrefs";
import { useLazySchemaTree } from "./useLazySchemaTree";
import { useCurrentSchema, useSchemas, useTables, useTreeRows } from "./useSchemaTree";
import { useSidebarSettings } from "./useSidebarSettings";

const PANES: Array<{ id: SidebarPaneId; label: string }> = [
  { id: "items", label: "Items" },
  { id: "queries", label: "Queries" },
  { id: "history", label: "History" },
];

/**
 * TablePlus's "Items | Queries | History" tabs at the top of the sidebar: plain labels, the
 * active one on a small filled pill.
 */
function PaneSwitch({ pane }: { pane: SidebarPaneId }) {
  const t = useUiText();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")];
    const current = buttons.findIndex((button) => button === e.target);
    if (current < 0) return;
    const step = e.key === "ArrowRight" ? 1 : -1;
    const next = (current + step + PANES.length) % PANES.length;
    buttons[next]?.focus();
    showSidebarPane(PANES[next]!.id);
  };
  return (
    <div
      role="radiogroup"
      aria-label={t("Sidebar pane")}
      aria-orientation="horizontal"
      className="grid w-full grid-cols-3"
      onKeyDown={onKeyDown}
    >
      {PANES.map((p) => {
        const checked = p.id === pane;
        return (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => showSidebarPane(p.id)}
            className={cn(
              "focus-visible:ring-sidebar-ring mx-1 h-[19px] min-w-0 truncate rounded-[4px] border-0 px-1 text-xs leading-[19px] font-normal transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset",
              checked
                ? "bg-pill text-foreground shadow-[inset_0_1px_0_0_var(--glass-highlight),0_1px_2px_0_rgb(0_0_0/0.12)] forced-colors:outline forced-colors:outline-1 forced-colors:outline-[Highlight]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t(p.label)}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The sliders button right of the item search (TablePlus): the sidebar's view options (Show
 * Recent, Show Columns, row counts, Lazy Load…). While the lone "Tables" header is hidden, its
 * menu (Item Overview, Generate Diagram…, New ▸) leads here too, so it never depends on finding
 * empty list space to right-click.
 */
function SidebarOptionsMenu({ entries }: { entries: () => MenuEntry[] }) {
  const t = useUiText();
  return (
    <ObjectMenu kind="dropdown">
      <DropdownMenuTrigger
        aria-label={t("Sidebar options")}
        title={t("Sidebar options")}
        className="text-foreground/90 hover:bg-accent hover:text-foreground data-[state=open]:bg-accent focus-visible:ring-sidebar-ring flex size-6 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
      >
        <SlidersHorizontal aria-hidden className="size-4" />
      </DropdownMenuTrigger>
      <ObjectDropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel>{t("Sidebar")}</DropdownMenuLabel>
        <OptionEntries build={entries} />
      </ObjectDropdownMenuContent>
    </ObjectMenu>
  );
}

/** Builds the menu only while it is open (the content mounts on open). */
function OptionEntries({ build }: { build: () => MenuEntry[] }) {
  return <DropdownMenuEntries entries={build()} />;
}

/**
 * The Items pane: the search field (with its menu) and the schema tree (Recent, Pinned, Tables,
 * Views…), or with "Lazy Load Schema Items" one node per schema / database.
 */
function DatabaseItemsPane({
  connection,
  hidden,
  focusSearch,
}: {
  connection: OpenConnection;
  hidden: boolean;
  /** Bumped to focus (and select) the search field. */
  focusSearch: number;
}) {
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<SchemaTreeHandle>(null);
  const searchDraft = useRef<{ editor: HTMLElement; tabId: string } | null>(null);
  const connectionId = connection.info.connectionId;
  const lazy = useLazyLoad(connection);
  const schemas = useSchemas(connectionId);
  const schema = useCurrentSchema(connectionId);
  const tables = useTables(connectionId, lazy ? null : schema);
  // The tables query waits for a schema, so loading also covers the schema list: otherwise the
  // tree says "No tables" while the schemas are still on their way.
  const loading = schemas.isPending || (schema !== null && tables.isPending);
  const error = tables.isError
    ? tables.error.message
    : schemas.isError
      ? schemas.error.message
      : null;
  const collapsed = useSidebarPrefs((s) => s.collapsed);
  const showRecent = useSidebarPrefs((s) => s.options.showRecent);
  const showRowCounts = useSidebarPrefs((s) => s.options.showRowCounts);
  const groupByKind = useSidebarPrefs((s) => s.options.groupByKind);
  const strategy = useSidebarPrefs((s) => s.matchStrategy);
  const { settings, set } = useSidebarSettings(connection);
  // Pins and recent tables follow the saved connection and its database, not the (per-session)
  // connection id.
  const scope = pinScope(connection.info.profileId, connection.info.currentDatabase);
  const pinned = usePinned(scope);
  const recent = useRecent(scope);
  const groups = useGroups(scope);
  const shownRecent = showRecent ? recent : EMPTY_RECENT;
  const regularRows = useTreeRows(
    lazy ? undefined : tables.data,
    search,
    pinned,
    shownRecent,
    collapsed,
    groups,
    strategy,
    groupByKind,
  );
  const lazyTree = useLazySchemaTree(connection, lazy, {
    search,
    strategy,
    pinned,
    recent: shownRecent,
    collapsed,
    groups,
  });
  const rows = lazy ? lazyTree.rows : regularRows;
  // Every object of the database, in schemas not loaded too, starting from this search.
  const searchInDatabase = () => usePaletteStore.getState().openPalette("objects", search.trim());
  /** Error state's Retry: loads again what failed (the schema list also roots the lazy tree). */
  const retry = () => {
    if (schemas.isError) void schemas.refetch();
    if (tables.isError) void tables.refetch();
  };
  /** The search field's menu: Search in Database…, Matching Strategy ▸, Settings ▸. */
  const menu = () =>
    searchMenu(
      {
        strategy,
        settings: searchSettingsEntries(connection.info.driver, settings, set),
        canSearchDatabase: true,
      },
      { searchInDatabase, setStrategy: setMatchStrategy },
    );

  /** The options button's menu: the hidden "Tables" header's entries, then the view options. */
  const optionEntries = (): MenuEntry[] => {
    const header = treeRef.current?.hiddenHeaderMenu() ?? null;
    const options = settingsEntries(connection.info.driver, settings, set);
    return header ? [...header, { kind: "separator", id: "options" }, ...options] : options;
  };

  // Only a bump after mounting focuses: a remount (another connection) must not take focus.
  const focusedFor = useRef(focusSearch);
  useEffect(() => {
    if (focusedFor.current === focusSearch) return;
    focusedFor.current = focusSearch;
    searchRef.current?.focus();
    searchRef.current?.select();
  }, [focusSearch]);

  const openSearchResult = () => {
    const result = treeRef.current?.openFirstRow();
    if (result === "opened") searchDraft.current = null;
    const draft = searchDraft.current;
    if (
      result === "rejected" &&
      draft?.editor.isConnected &&
      !draft.editor.closest("[inert]") &&
      useTabsStore.getState().activeId === draft.tabId &&
      draft.editor.ownerDocument.activeElement === searchRef.current
    )
      draft.editor.focus({ preventScroll: true });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" hidden={hidden}>
      <div className="flex shrink-0 items-center gap-2 pr-2 pb-[3px] pl-[9px]">
        <SidebarSearch
          ref={searchRef}
          value={search}
          onChange={setSearch}
          onFocus={(event) => {
            const editor = event.relatedTarget;
            const tabId = useTabsStore.getState().activeId;
            if (
              tabId &&
              editor instanceof HTMLElement &&
              editor.closest('[data-scope="grid-edit"]')
            )
              searchDraft.current = { editor, tabId };
          }}
          onArrowDown={() => treeRef.current?.focusFirstRow()}
          onEnter={openSearchResult}
          preserveCellDraftOnFocus
          hint={searchHint(strategy)}
          menu={menu}
        />
        <SidebarOptionsMenu entries={optionEntries} />
      </div>
      <SchemaTree
        ref={treeRef}
        connectionId={connectionId}
        rows={rows}
        loading={lazy ? lazyTree.loading : loading}
        error={lazy ? lazyTree.error : error}
        search={search}
        pinScope={scope}
        pinned={pinned}
        showRowCounts={showRowCounts}
        groups={groups}
        strategy={strategy}
        lazyKey={lazy ? lazyKey(connectionId, connection.info.currentDatabase) : null}
        onRetry={retry}
        onSearchDatabase={searchInDatabase}
        hideLoneTablesHeader
      />
    </div>
  );
}

function ItemsPane(props: Parameters<typeof DatabaseItemsPane>[0]) {
  const { info } = props.connection;
  if (capsOf(info).namespaces.databases && info.currentDatabase === null)
    return (
      // TablePlus (Windows 27.2, MySQL without a database): this line alone, no button; the
      // database list opens from Ctrl+K or the toolbar.
      <div
        hidden={props.hidden}
        className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-4 text-center text-xs"
      >
        <p>
          No database selected, press{" "}
          <Kbd
            combo={shortcutFor("palette.databases") ?? "Mod+K"}
            className="mx-0.5 align-middle"
          />{" "}
          to select a database
        </p>
      </div>
    );
  return <DatabaseItemsPane {...props} />;
}

export function Sidebar() {
  const active = useActiveConnection();
  const setView = useUiStore((s) => s.setView);
  const pane = useSidebarPaneId();
  const [focusSearch, setFocusSearch] = useState(0);

  // ⇧⌘F: the Items search, from any pane.
  useAction("sidebar.focus-search", () => {
    showSidebarPane("items");
    setFocusSearch((n) => n + 1);
  });

  return (
    <aside
      aria-label="Database sidebar"
      className="bg-sidebar text-sidebar-foreground glass-sidebar flex h-full flex-col"
      data-scope="sidebar"
    >
      {active ? (
        <>
          <div className="flex h-[34px] shrink-0 items-start pt-[7px]">
            <PaneSwitch pane={pane} />
          </div>
          <ItemsPane
            // An in-place switch keeps the connection ID but shows a different tree.
            key={JSON.stringify([active.info.connectionId, active.info.currentDatabase])}
            connection={active}
            hidden={pane !== "items"}
            focusSearch={focusSearch}
          />
          {pane === "queries" && <QueriesPane connection={active} />}
          {pane === "history" && <HistoryPane connection={active} />}
          <SidebarFooter connection={active} />
          {/* New Group… / Edit Group…. */}
          <GroupDialogHost />
        </>
      ) : (
        <EmptyState
          icon={Plug}
          title="No connection"
          description="Open a connection to browse its tables."
        >
          <Button size="sm" variant="outline" onClick={() => setView("launcher")}>
            Connections
          </Button>
        </EmptyState>
      )}
    </aside>
  );
}
