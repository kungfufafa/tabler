import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useQuery } from "@tanstack/react-query";
import { ownTitleBar } from "@/app/titleBar";
import { AppMenuButton, WindowControls } from "@/app/WindowControls";
import {
  AppWindow,
  ArchiveRestore,
  ArrowRight,
  ArrowUpDown,
  ChevronRight,
  Copy,
  DatabaseBackup,
  Folder,
  FolderInput,
  FolderPlus,
  FolderUp,
  History,
  Import,
  Link2,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Search,
  Shapes,
  Share,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";
import appIcon from "../../../design/app-icon.svg";
import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import { KbdHint } from "@/components/KbdHint";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { QuietLoading } from "@/components/QuietLoading";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { openBackupWindow } from "@/features/backup/open";
import { actions } from "@/features/palette/actions";
import { kindOf } from "@/features/drivers/catalog";
import { usePaletteStore } from "@/features/palette/store";
import { AvailableUpdateButton } from "@/features/updater/AvailableUpdateButton";
import { copyConnectionUrl } from "@/features/safety/copyUrl";
import { openProfileInNewWindow } from "@/features/tabs/windowHandoff";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { useUiText } from "@/lib/i18n/messages";
import { comboFromEvent, isMac } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { buildLabel } from "@/stores/appInfo";
import { useConnectionsStore } from "@/stores/connections";
import { useIsWelcomeWindow } from "@/stores/windowShape";
import { DriverBadge, GroupIcon } from "./badges";
import { ConnectionRow, INDENT_PX } from "./ConnectionRow";
import {
  childPath,
  GROUP_ICONS,
  iconOf,
  imageOf,
  idsInSubtree,
  isWithin,
  knownGroups,
  leafName,
  moveGroupError,
  parentPath,
  pathDepth,
  useGroupActions,
  useStoredGroups,
  type GroupIconId,
} from "./groups";
import { openExportConnections, openGroupDialog, startImportConnections } from "./ioStore";
import {
  buildConnectionTree,
  collapseStep,
  CONNECTION_SORT_LABEL,
  CONNECTION_SORTS,
  connectionRowId,
  draggedGroup,
  expandStep,
  groupDragId,
  groupDropId,
  groupOfDropTarget,
  groupPathOf,
  searchProfiles,
  visibleProfiles,
  type ConnectionSort,
  type GroupNode,
} from "./list";
import { ContextMenuEntries, DropdownMenuEntries, type MenuEntry } from "./menuModel";
import { useOpenProfile } from "./openProfile";
import {
  openConnectionDialog,
  openConnectionPicker,
  openNewConnectionInGroup,
  useConnectionDialog,
  useLauncherPrefs,
} from "./store";
import { useDeleteProfile, useDuplicateProfile, useProfiles } from "./useConnections";

function WelcomeAction({
  icon: Icon,
  combo,
  variant = "ghost",
  compactAtSmallWidths,
  onClick,
  children,
}: {
  icon: LucideIcon;
  combo?: string;
  variant?: "default" | "outline" | "ghost";
  compactAtSmallWidths: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <Button
      type="button"
      variant={variant}
      title={children}
      onClick={onClick}
      className={cn(
        "w-full justify-start gap-2 px-2 text-left transition-colors",
        compactAtSmallWidths && "max-[560px]:h-auto max-[560px]:min-h-8 max-[560px]:py-1",
      )}
    >
      <Icon aria-hidden />
      <span
        className={cn(
          "flex-1",
          compactAtSmallWidths &&
            "max-[560px]:min-w-0 max-[560px]:wrap-anywhere max-[560px]:whitespace-normal",
        )}
      >
        {children}
      </span>
      {combo &&
        (variant === "default" ? (
          <KbdHint combo={combo} className="shrink-0" />
        ) : (
          <Kbd combo={combo} className="shrink-0" />
        ))}
    </Button>
  );
}

/**
 * A group's header: chevron, icon, name and the number of connections in it and its subgroups
 * (indented by its level). A click collapses it. Connections dragged onto it move into the group;
 * another group's header dragged onto it nests that group here. The header itself can be dragged
 * onto another group (or the top-level strip).
 */
function GroupHeader({
  node,
  icon,
  image,
  collapsed,
  dropDisabled,
  menu,
  onToggle,
}: {
  node: GroupNode;
  icon: GroupIconId | null;
  /** The group's own image: it is shown instead of the icon. */
  image: string | null;
  collapsed: boolean;
  /** While this group, or one enclosing it, is dragged (it cannot go into itself). */
  dropDisabled: boolean;
  menu: readonly MenuEntry[];
  onToggle: () => void;
}) {
  const drop = useDroppable({ id: groupDropId(node.path), disabled: dropDisabled });
  const drag = useDraggable({ id: groupDragId(node.path), data: { group: node.path } });
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          ref={(el) => {
            drop.setNodeRef(el);
            drag.setNodeRef(el);
          }}
          type="button"
          tabIndex={-1}
          aria-expanded={!collapsed}
          data-drop-over={drop.isOver || undefined}
          data-dragging={drag.isDragging || undefined}
          // Keep the focus on the list (its keyboard handling) when clicked.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={
            drag.listeners?.onPointerDown as React.PointerEventHandler<HTMLElement> | undefined
          }
          onClick={onToggle}
          style={{ paddingLeft: 8 + node.depth * INDENT_PX }}
          className={cn(
            "text-muted-foreground hover:text-foreground hover:bg-row-hover flex h-7 w-full items-center gap-2 rounded-md pr-2 text-left text-[12px] leading-4 font-medium transition-colors",
            drop.isOver && "bg-brand-soft ring-brand/50 ring-1 ring-inset",
            drag.isDragging && "opacity-50",
          )}
        >
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              !collapsed && "rotate-90",
            )}
          />
          <GroupIcon icon={icon} image={image} />
          <span className="truncate">{node.name}</span>
          <span className="shrink-0 text-xs font-normal tabular-nums">{node.count}</span>
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ContextMenuEntries entries={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * While a grouped connection or a nested group is dragged: drop it here to take it out of its
 * group (to the top level).
 */
function TopLevelDropZone({ label }: { label: string }) {
  const drop = useDroppable({ id: groupDropId("") });
  return (
    <div
      ref={drop.setNodeRef}
      data-drop-over={drop.isOver || undefined}
      className={cn(
        "border-border text-muted-foreground mb-2 flex h-8 items-center justify-center rounded-md border border-dashed text-xs",
        drop.isOver && "bg-brand-soft ring-brand/50 border-transparent ring-1 ring-inset",
      )}
    >
      {label}
    </div>
  );
}

/** What is being dragged in the list: a connection row or a group header. */
type Dragging =
  { kind: "connection"; profile: ConnectionProfile } | { kind: "group"; path: string };

/** A group's icon as a menu icon (the plain folder when it has none). */
const menuIconOf = (icon: GroupIconId | null): LucideIcon =>
  icon ? GROUP_ICONS[icon].icon : Folder;

const separator: MenuEntry = { kind: "separator" };

/**
 * The list's own keys, also shown in the row menus. Edit… is ⌘I (Get Info) on macOS and F2 on
 * Windows / Linux, like editing an item in Finder / File Explorer; neither is a launcher shortcut
 * in the keymap (⌘I is New Row / Beautify only inside a grid or editor).
 */
const ROW_KEYS = {
  connect: "Enter",
  edit: isMac ? "Mod+I" : "F2",
  copyUrl: "Mod+C",
  delete: isMac ? "Backspace" : "Delete",
} as const;

const fileNameOf = (s: string) => s.replace(/[/\\:*?"<>|]+/g, "-").trim() || "Connections";

/**
 * The welcome screen and connection manager: the first screen, and reachable later from the
 * workspace rail's Connection manager button, File ▸ Connection Manager and the command palette.
 * Drawn as a compact centred window (like TablePlus's welcome window) on the window background;
 * with connections open it fills its panel instead, flush like the rest of the workspace. On
 * macOS a window with nothing open *is* the Welcome window (`stores/windowShape`): the list fills
 * it edge to edge, and its header is the window's toolbar (new connection, new group, search)
 * beside the traffic lights.
 * On Windows, the app menu, connections, backups, and update button sit above the branding in
 * the left column. The Welcome list toolbar holds the window controls at its right edge.
 * Right: the saved connections, the ungrouped ones first without a header, then the group tree
 * (nested, collapsible headers; empty groups too); click selects, Connect / double-click / ↩ opens,
 * ↑/↓ move, ←/→ close and open groups, ⌘I (F2 on Windows) edits, ⌘C copies as URL, ⌫ deletes,
 * ⌘F searches (matches listed flat, with their group path). New Connection has no key (⌘N / Ctrl+N
 * is New Workspace, ⇧⌘O New SQL Viewer); it is "Create a new connection…" here, the context
 * menu's New ▸ Connection… and Connection ▸ New….
 * Rows can be dragged onto a group header, headers onto another header (nesting) or the
 * top-level strip. Right-click (or "…") offers New ▸, Sort by ▸, Import / Export Connections,
 * Move to Group ▸ and the group actions. Nothing is selected on load: the list only rings its
 * keyboard target (the first row) while it has the focus.
 */
export function Launcher() {
  const t = useUiText();
  const profiles = useProfiles();
  const storedGroups = useStoredGroups();
  const groupActions = useGroupActions();
  const openProfile = useOpenProfile(true);
  // Shared with the palette: one connect per profile at a time, whoever started it.
  const connecting = usePaletteStore((s) => s.connecting);
  const remove = useDeleteProfile();
  const duplicate = useDuplicateProfile();
  const openIds = useConnectionsStore(
    useShallow((s) => Object.values(s.byId).map((c) => c.info.profileId)),
  );
  const collapsed = useLauncherPrefs((s) => s.collapsedGroups);
  const toggleGroup = useLauncherPrefs((s) => s.toggleGroup);
  const sortBy = useLauncherPrefs((s) => s.sortBy);
  const setSortBy = useLauncherPrefs((s) => s.setSortBy);
  const appInfo = useQuery({ queryKey: ["app-info"], queryFn: ipc.appInfo, staleTime: Infinity });
  const setUrlOpen = useConnectionDialog((s) => s.setUrlOpen);
  const savedId = useConnectionDialog((s) => s.savedId);
  const windowed = useIsWelcomeWindow();

  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const lastKeyboardCollapse = useRef<ReturnType<typeof collapseStep>>(null);
  // A profile the form just saved (or an import added) becomes the list's selection.
  useEffect(() => {
    if (savedId) setSelectedId(savedId);
  }, [savedId]);
  const [pendingDelete, setPendingDelete] = useState<ConnectionProfile | null>(null);
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const removedFocusedList = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const setListRef = useCallback((node: HTMLDivElement | null) => {
    // During detach, focus is still on the old list before the browser moves it to the page.
    removedFocusedList.current = !node && !!listRef.current?.contains(document.activeElement);
    listRef.current = node;
  }, []);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const all = useMemo(() => profiles.data ?? [], [profiles.data]);
  const records = useMemo(() => storedGroups.data ?? [], [storedGroups.data]);
  /** Every group path, in tree order. */
  const allGroups = useMemo(() => knownGroups(records, all), [records, all]);
  const searching = query.trim() !== "";
  const tree = useMemo(
    () => buildConnectionTree(all, { groups: allGroups, sort: sortBy }),
    [all, allGroups, sortBy],
  );
  /** Search matches, flat in list order (shown with their group path). */
  const results = useMemo(
    () => (searching ? searchProfiles(all, query, sortBy) : []),
    [all, query, searching, sortBy],
  );
  /** Rows on screen, in order (collapsed groups left out; searching shows every match). */
  const visible = useMemo(
    () => (searching ? results : visibleProfiles(tree, collapsed)),
    [searching, results, tree, collapsed],
  );
  /**
   * The row drawn as selected: the user's pick (click, ↑/↓…) while it is on screen; while
   * searching, the first match stands in so ↩ in the search field connects what is shown.
   */
  const selected =
    visible.find((p) => p.id === selectedId) ?? (searching ? (visible[0] ?? null) : null);
  const selectedConnecting = selected !== null && connecting.includes(selected.id);
  const selectedOpen = selected !== null && openIds.includes(selected.id);
  /** Where ↑/↓/↩ start from: the selection, else the first row on screen (ringed, not filled). */
  const current = selected ?? visible[0] ?? null;
  const hasList = searching
    ? results.length > 0
    : tree.ungrouped.length > 0 || tree.groups.length > 0;

  useLayoutEffect(() => {
    const returnToSearch = removedFocusedList.current;
    removedFocusedList.current = false;
    if (returnToSearch && searching && !hasList && document.activeElement === document.body)
      searchRef.current?.focus({ preventScroll: true });
  }, [hasList, searching]);

  // ⌘F search — while the launcher (or nothing) has the focus. Ctrl+N is File ▸ New Workspace,
  // handled before this listener by the shortcut layer; New Connection has no key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (comboFromEvent(e) !== "Mod+F") return;
      const t = e.target instanceof Node ? e.target : null;
      const inLauncher =
        !t ||
        t === document.body ||
        t === document.documentElement ||
        (rootRef.current?.contains(t) ?? false);
      if (!inLauncher) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Give the native Welcome window a neutral focus target until the user tabs or the list loads.
  useLayoutEffect(() => {
    if (windowed && document.activeElement === document.body)
      rootRef.current?.focus({ preventScroll: true });
  }, [windowed]);

  // Give the list the focus once it is there, so ↑/↓ and ↩ work straight away.
  const focusedOnce = useRef(false);
  useEffect(() => {
    if (!hasList || focusedOnce.current) return;
    focusedOnce.current = true;
    const active = document.activeElement;
    if (!active || active === document.body || active === rootRef.current)
      listRef.current?.focus({ preventScroll: true });
  }, [hasList]);

  const select = (p: ConnectionProfile) => {
    setSelectedId(p.id);
    document.getElementById(connectionRowId(p.id))?.scrollIntoView?.({ block: "nearest" });
  };
  const editProfile = (profile: ConnectionProfile) => {
    setSelectedId(profile.id);
    openConnectionDialog(profile, null, null, null, () => {
      if (document.activeElement === document.body)
        (listRef.current ?? searchRef.current)?.focus({ preventScroll: true });
    });
  };

  /**
   * Arrow / ↩ handling shared by the list and the search field. Returns whether it was handled.
   * With nothing selected the first ↑/↓ selects the current row (like a macOS table); ↩ connects
   * the selection, or from the list (which rings it) the current row.
   */
  const navigate = (e: React.KeyboardEvent, fromList: boolean): boolean => {
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const i = current ? visible.indexOf(current) : 0;
        const step = selected ? (e.key === "ArrowDown" ? 1 : -1) : 0;
        const p = visible[Math.max(0, Math.min(visible.length - 1, i + step))];
        if (p) select(p);
        break;
      }
      case "Enter": {
        const target = fromList ? current : selected;
        if (target && !e.repeat) openProfile(target.id);
        break;
      }
      default:
        return false;
    }
    e.preventDefault();
    return true;
  };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    // Only keys aimed at the list (or a row): React bubbles keydown from the "…" button and from
    // the portaled menu items up to here.
    const t = e.target as HTMLElement;
    if (t !== e.currentTarget && t.getAttribute("role") !== "option") return;
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    if (!plain || e.key !== "ArrowRight" || searching) lastKeyboardCollapse.current = null;
    if (navigate(e, true)) return;
    // By combo, before the modifier check below: on Windows / Linux ⌘ is Ctrl.
    const combo = comboFromEvent(e.nativeEvent);
    if (combo === ROW_KEYS.copyUrl && selected) {
      // ⌘C on a connection: Copy as URL, password included (TablePlus).
      e.preventDefault();
      void copyConnectionUrl(selected, true);
      return;
    }
    if (combo === ROW_KEYS.edit && selected) {
      e.preventDefault();
      editProfile(selected);
      return;
    }
    if (plain && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !searching) {
      e.preventDefault();
      if (e.key === "ArrowLeft") collapseCurrent();
      else expandNext();
      return;
    }
    if (e.altKey || e.ctrlKey) return;
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const p = e.key === "Home" ? visible[0] : visible.at(-1);
      if (p) select(p);
    } else if ((e.key === "Backspace" || e.key === "Delete") && selected) {
      e.preventDefault();
      setPendingDelete(selected);
    }
  };

  /** ←: closes the current row's group; the selection moves to the nearest row left on screen. */
  const collapseCurrent = () => {
    if (!current) return;
    const step = collapseStep(tree, collapsed, current.id);
    if (!step) return;
    lastKeyboardCollapse.current = step;
    toggleGroup(step.group);
    const next = step.select ? all.find((p) => p.id === step.select) : undefined;
    if (next) select(next);
    else setSelectedId(null);
  };
  /** →: reverses the last keyboard collapse, or opens a group next to the current row. */
  const expandNext = () => {
    const currentId = current?.id ?? null;
    const previous = lastKeyboardCollapse.current;
    lastKeyboardCollapse.current = null;
    const preferred = previous && previous.select === currentId ? previous.group : undefined;
    const group = expandStep(tree, collapsed, currentId, preferred);
    if (group) toggleGroup(group);
  };

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    lastKeyboardCollapse.current = null;
    if (navigate(e, false)) return;
    if (e.key === "Escape" && query !== "") {
      e.preventDefault();
      if (!e.repeat) setQuery("");
    }
  };

  // ---- menus -------------------------------------------------------------------------------

  const exportAll = () =>
    openExportConnections({
      title: "Export All Connections",
      profileIds: all.map((p) => p.id),
      groups: allGroups,
      fileName: "Connections",
    });
  /** A group with its subgroups (empty ones too) and every connection in them. */
  const exportGroup = (group: string) =>
    openExportConnections({
      title: `Export “${group}”`,
      profileIds: idsInSubtree(all, group),
      groups: allGroups.filter((g) => isWithin(g, group)),
      fileName: fileNameOf(group),
    });
  const exportOne = (p: ConnectionProfile) =>
    openExportConnections({
      title: `Export “${p.name}”`,
      profileIds: [p.id],
      groups: groupOf(p) ? [groupPathOf(p)] : [],
      fileName: fileNameOf(p.name),
    });
  const groupOf = (p: ConnectionProfile | null) => (p ? groupPathOf(p) || null : null);

  const exportMenu = (p: ConnectionProfile | null, group: string | null): MenuEntry => ({
    kind: "sub",
    label: "Export Connections",
    icon: Share,
    items: [
      { kind: "item", label: "Export All…", run: exportAll, disabled: all.length === 0 },
      {
        kind: "item",
        label: "Export This Group…",
        run: () => group && exportGroup(group),
        disabled: !group || idsInSubtree(all, group).length === 0,
      },
      {
        kind: "item",
        label: "Export This Connection…",
        run: () => p && exportOne(p),
        disabled: !p,
      },
    ],
  });
  const importItem: MenuEntry = {
    kind: "item",
    label: "Import Connections…",
    icon: Import,
    run: () => void startImportConnections(),
  };
  const backup = (mode: "backup" | "restore") =>
    void openBackupWindow({ mode, profileId: selected?.id ?? null, database: null });
  const backupItems: MenuEntry[] = [
    { kind: "item", label: "Backup…", icon: DatabaseBackup, run: () => backup("backup") },
    { kind: "item", label: "Restore…", icon: ArchiveRestore, run: () => backup("restore") },
  ];
  const newGroupItem: MenuEntry = {
    kind: "item",
    label: "Group…",
    run: () => openGroupDialog({ kind: "new", parent: "", moveIds: [] }),
  };
  const newMenu: MenuEntry = {
    kind: "sub",
    label: "New",
    icon: Plus,
    items: [
      { kind: "item", label: "Connection…", run: () => openConnectionDialog() },
      newGroupItem,
    ],
  };
  const sortMenu: MenuEntry = {
    kind: "sub",
    label: "Sort By",
    icon: ArrowUpDown,
    items: [
      {
        kind: "radio",
        value: sortBy,
        options: CONNECTION_SORTS.map((s) => ({ value: s, label: CONNECTION_SORT_LABEL[s] })),
        onChange: (v) => setSortBy(v as ConnectionSort),
      },
    ],
  };
  /** Right-click on empty space in the list. */
  const listMenu: MenuEntry[] = [
    newMenu,
    sortMenu,
    separator,
    importItem,
    exportMenu(selected, groupOf(selected)),
    separator,
    ...backupItems,
  ];
  /** The list header's overflow menu. */
  const paneMenu: MenuEntry[] = [
    { ...newGroupItem, label: "New Group…", icon: FolderPlus },
    sortMenu,
    separator,
    exportMenu(selected, groupOf(selected)),
  ];

  /** The group tree as menu items (indented by level, each with its icon). */
  const groupTreeItems = (
    run: (group: string) => void,
    disabled: (group: string) => boolean,
  ): MenuEntry[] =>
    allGroups.map((g) => ({
      kind: "item",
      label: leafName(g),
      icon: menuIconOf(iconOf(records, g)),
      indent: pathDepth(g),
      run: () => run(g),
      disabled: disabled(g),
    }));

  const moveMenu = (p: ConnectionProfile): MenuEntry => {
    const own = groupOf(p);
    return {
      kind: "sub",
      label: "Move to Group",
      icon: FolderInput,
      items: [
        ...groupTreeItems(
          (g) => void groupActions.moveTo([p.id], g),
          (g) => g === own,
        ),
        separator,
        {
          kind: "item",
          label: "New Group…",
          icon: FolderPlus,
          run: () => openGroupDialog({ kind: "new", parent: "", moveIds: [p.id] }),
        },
        {
          kind: "item",
          label: "No Group",
          run: () => void groupActions.moveTo([p.id], null),
          disabled: own === null,
        },
      ],
    };
  };

  const rowMenu = (p: ConnectionProfile): MenuEntry[] => [
    {
      kind: "item",
      label: "Connect",
      icon: Plug,
      shortcut: ROW_KEYS.connect,
      run: () => openProfile(p.id),
    },
    {
      kind: "item",
      label: "Open in New Window",
      icon: AppWindow,
      run: () => void openProfileInNewWindow(p.id),
    },
    {
      kind: "item",
      label: "Edit…",
      icon: Pencil,
      shortcut: ROW_KEYS.edit,
      run: () => editProfile(p),
    },
    {
      kind: "item",
      label: "Duplicate",
      icon: Copy,
      run: () => duplicate.mutate(p.id, { onSuccess: (copy) => setSelectedId(copy.id) }),
    },
    // TablePlus copies the password too (after the safe-mode / Touch ID checks).
    {
      kind: "item",
      label: "Copy as URL",
      icon: Link2,
      shortcut: ROW_KEYS.copyUrl,
      run: () => void copyConnectionUrl(p, true),
    },
    {
      kind: "item",
      label: "Copy as URL (Without Password)",
      run: () => void copyConnectionUrl(p, false),
    },
    separator,
    moveMenu(p),
    separator,
    exportMenu(p, groupOf(p)),
    importItem,
    separator,
    {
      kind: "item",
      label: "Delete…",
      icon: Trash2,
      shortcut: ROW_KEYS.delete,
      run: () => setPendingDelete(p),
      destructive: true,
    },
  ];

  /** Moves the group `path` into `newParent` ("" = top level), refusing impossible moves. */
  const moveGroup = (path: string, newParent: string) => {
    if (parentPath(path) === newParent) return;
    const problem = moveGroupError(path, newParent, allGroups);
    if (problem) {
      toast.error("Could not move the group", { description: problem });
      return;
    }
    const to = childPath(newParent, leafName(path));
    void groupActions.move(path, newParent).then((ok) => {
      if (ok) useLauncherPrefs.getState().renameCollapsed(path, to);
    });
  };

  const groupMenu = (group: string): MenuEntry[] => [
    {
      kind: "sub",
      label: "New",
      icon: Plus,
      items: [
        {
          kind: "item",
          label: "Connection in This Group…",
          run: () => openNewConnectionInGroup(group),
        },
        { kind: "item", label: "Connection…", run: () => openConnectionDialog() },
        newGroupItem,
      ],
    },
    {
      kind: "item",
      label: "New Subgroup…",
      icon: FolderPlus,
      run: () => openGroupDialog({ kind: "new", parent: group, moveIds: [] }),
    },
    separator,
    {
      kind: "item",
      label: "Rename Group…",
      icon: Pencil,
      run: () => openGroupDialog({ kind: "rename", group }),
    },
    {
      kind: "item",
      label: "Change Icon…",
      icon: Shapes,
      run: () => openGroupDialog({ kind: "icon", group }),
    },
    {
      kind: "sub",
      label: "Move to Group",
      icon: FolderInput,
      items: [
        ...groupTreeItems(
          (g) => moveGroup(group, g),
          (g) => isWithin(g, group) || g === parentPath(group),
        ),
        separator,
        {
          kind: "item",
          label: "Top Level",
          icon: FolderUp,
          run: () => moveGroup(group, ""),
          disabled: parentPath(group) === "",
        },
      ],
    },
    separator,
    exportMenu(null, group),
    importItem,
    separator,
    {
      kind: "item",
      label: "Delete Group",
      icon: Trash2,
      destructive: true,
      run: () => void deleteGroup(group),
    },
  ];

  /**
   * Delete Group acts at once, like TablePlus's plain Delete, but it can be undone: the toast's
   * Undo puts the group, its subgroups and its connections back (and which ones were collapsed).
   */
  const deleteGroup = async (group: string) => {
    const collapsedBefore = useLauncherPrefs.getState().collapsedGroups;
    const undo = await groupActions.remove(group);
    if (!undo) return;
    useLauncherPrefs.getState().renameCollapsed(group, null);
    toast.message(`Group “${leafName(group)}” deleted`, {
      description: "Its connections and subgroups moved up one level.",
      // sonner's 4 s default is too short to notice the toast, read it and reach Undo.
      duration: 8_000,
      action: {
        label: "Undo",
        onClick: () =>
          void undo().then((ok) => {
            if (ok) useLauncherPrefs.setState({ collapsedGroups: collapsedBefore });
          }),
      },
    });
  };

  // ---- drag and drop -----------------------------------------------------------------------

  const onDragStart = (e: DragStartEvent) => {
    const group = draggedGroup(e.active.id);
    if (group !== undefined) {
      setDragging({ kind: "group", path: group });
      return;
    }
    const p = all.find((x) => x.id === e.active.id);
    setDragging(p ? { kind: "connection", profile: p } : null);
  };
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null);
    const target = groupOfDropTarget(e.over?.id);
    if (target === undefined) return;
    const group = draggedGroup(e.active.id);
    if (group !== undefined) {
      moveGroup(group, target ?? "");
      return;
    }
    const p = all.find((x) => x.id === e.active.id);
    if (!p || groupOf(p) === target) return;
    void groupActions.moveTo([p.id], target);
  };
  const draggingGroup = dragging?.kind === "group" ? dragging.path : undefined;
  /** The top-level strip, while something nested is dragged. */
  const topLevelLabel =
    dragging?.kind === "connection"
      ? groupOf(dragging.profile) && `Drop here to take it out of “${groupOf(dragging.profile)}”`
      : dragging?.kind === "group" && pathDepth(dragging.path) > 0
        ? `Drop here to move “${leafName(dragging.path)}” to the top level`
        : null;

  // ---- rendering -------------------------------------------------------------------------

  const renderRow = (p: ConnectionProfile, indent: number, breadcrumb?: string) => (
    <ConnectionRow
      key={p.id}
      profile={p}
      selected={selected?.id === p.id}
      current={current?.id === p.id}
      connecting={connecting.includes(p.id)}
      connected={openIds.includes(p.id)}
      menu={rowMenu(p)}
      indent={indent}
      breadcrumb={breadcrumb}
      onSelect={() => setSelectedId(p.id)}
      onConnect={() => openProfile(p.id)}
    />
  );
  /** A group: its header, then (unless collapsed) its connections and its subgroups. */
  const renderGroup = (node: GroupNode): ReactNode => {
    const isCollapsed = collapsed.includes(node.path);
    return (
      <div key={node.path} role="group" aria-label={node.path} className="mt-2">
        <GroupHeader
          node={node}
          icon={iconOf(records, node.path)}
          image={imageOf(records, node.path)}
          collapsed={isCollapsed}
          dropDisabled={draggingGroup !== undefined && isWithin(node.path, draggingGroup)}
          menu={groupMenu(node.path)}
          onToggle={() => {
            toggleGroup(node.path);
            listRef.current?.focus({ preventScroll: true });
          }}
        />
        {!isCollapsed && (
          <>
            {node.profiles.map((p) => renderRow(p, node.depth))}
            {node.children.map(renderGroup)}
          </>
        )}
      </div>
    );
  };

  // The version and the commit of the build, as About Tabler names it.
  const version = buildLabel(appInfo.data);
  /**
   * With connections open (the workspace rail beside it) the manager is a panel of the workspace:
   * drawn flush to the edges like the sidebar and tabs, not as a floating welcome window.
   */
  const docked = openIds.length > 0;
  const flush = docked || windowed;
  const compactSidebar = ownTitleBar && windowed;

  const searchField = (
    <div className="relative min-w-0 flex-1">
      <Search
        aria-hidden
        className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
      />
      <Input
        ref={searchRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onSearchKeyDown}
        aria-label={t("Search connections")}
        placeholder={t("Search connections")}
        className="glass-well h-8 rounded-full pr-12 pl-8 text-sm"
        spellCheck={false}
        autoComplete="off"
      />
      <Kbd
        combo="Mod+F"
        className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2"
      />
    </div>
  );
  const newGroupButton = (
    <Button
      type="button"
      variant="ghost"
      size={windowed ? "icon-sm" : "icon"}
      aria-label={t("New group")}
      title={t("New group")}
      className="rounded-full transition-colors"
      onClick={() => openGroupDialog({ kind: "new", parent: "", moveIds: [] })}
    >
      <FolderPlus />
    </Button>
  );
  const moreButton = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={windowed ? "icon-sm" : "icon"}
          aria-label={t("More connection actions")}
          title={t("More connection actions")}
          className="rounded-full transition-colors"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuEntries entries={paneMenu} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const launcherActions = ownTitleBar && (
    <div
      data-slot="launcher-actions"
      data-tauri-drag-region={windowed || undefined}
      className="flex h-12 shrink-0 items-center gap-1"
    >
      <AppMenuButton />
      <div className="glass-capsule inline-flex h-8 items-center gap-0.5 rounded-full p-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("Connections")}
          aria-current="page"
          title={t("Connections")}
          className="bg-accent/70 rounded-full shadow-2xs transition-colors"
          onClick={() => {
            setQuery("");
            searchRef.current?.focus();
          }}
        >
          <Plug />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("Backups")}
          title={t("Backups and scheduled tasks")}
          className="rounded-full transition-colors"
          onClick={() => void actions.run("sync.schedules")}
        >
          <History />
        </Button>
      </div>
      <AvailableUpdateButton />
    </div>
  );

  return (
    <div
      ref={rootRef}
      tabIndex={windowed ? -1 : undefined}
      className={cn(
        "flex h-full min-h-0 min-w-0",
        windowed && "outline-none",
        flush ? "bg-background" : "bg-surface-2 dark:bg-background items-center justify-center p-4",
      )}
    >
      <div
        data-docked={docked || undefined}
        data-windowed={windowed || undefined}
        className={cn(
          "flex min-h-0 w-full overflow-hidden",
          flush ? "h-full" : "glass-card h-[608px] max-h-full max-w-[920px] rounded-2xl shadow-lg",
        )}
      >
        <aside
          data-tauri-drag-region={windowed || undefined}
          className={cn(
            "border-border bg-sidebar glass-sidebar flex min-w-64 shrink-0 flex-col overflow-hidden border-r px-4",
            !ownTitleBar && (windowed ? "pt-toolbar" : "pt-4"),
            compactSidebar && "max-[560px]:w-[44%] max-[560px]:min-w-0",
          )}
        >
          <header className="flex shrink-0 flex-col">
            {launcherActions}
            <div
              data-slot="welcome-brand"
              data-tauri-drag-region={windowed || undefined}
              className="flex flex-col items-center pt-4 text-center"
            >
              <img
                src={appIcon}
                alt=""
                draggable={false}
                className="pointer-events-none size-24 shrink-0"
              />
              <h1 className="pointer-events-none mt-1 text-2xl leading-8 font-bold">Tabler</h1>
              {version && (
                <p className="text-muted-foreground pointer-events-none mt-0.5 text-xs">
                  {t("Version")} {version}
                </p>
              )}
            </div>
          </header>
          <nav
            aria-label={t("Connection setup")}
            className="mt-6 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"
          >
            <WelcomeAction
              icon={Plus}
              combo={shortcutFor("connection.new")}
              compactAtSmallWidths={compactSidebar}
              variant={
                !profiles.isPending && !profiles.isError && all.length === 0 ? "default" : "outline"
              }
              onClick={() => openConnectionPicker()}
            >
              {t("Create a new connection…")}
            </WelcomeAction>
            <WelcomeAction
              icon={Link2}
              compactAtSmallWidths={compactSidebar}
              onClick={() => setUrlOpen(true)}
            >
              {t("New Connection from URL…")}
            </WelcomeAction>
            <WelcomeAction
              icon={Import}
              compactAtSmallWidths={compactSidebar}
              onClick={() => void startImportConnections()}
            >
              {t("Import Connections…")}
            </WelcomeAction>
          </nav>
          <nav
            aria-label={t("Backup and restore")}
            className={cn(
              "glass-capsule mt-auto mb-3 grid shrink-0 grid-cols-2 gap-0.5 rounded-full p-1",
              compactSidebar && "max-[560px]:grid-cols-1 max-[560px]:rounded-2xl",
            )}
          >
            <Button
              type="button"
              variant="ghost"
              className="h-7 justify-center gap-1.5 rounded-full px-2 text-xs transition-colors"
              onClick={() => backup("backup")}
              title={t("Back up a database with its native dump tool")}
            >
              <DatabaseBackup /> {t("Backup…")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="h-7 justify-center gap-1.5 rounded-full px-2 text-xs transition-colors"
              onClick={() => backup("restore")}
              title={t("Restore a database from a dump file")}
            >
              <ArchiveRestore /> {t("Restore…")}
            </Button>
          </nav>
        </aside>

        <section className="group/pane bg-surface flex min-w-0 flex-1 flex-col">
          {windowed ? (
            <header
              data-tauri-drag-region
              data-slot="welcome-toolbar"
              className={cn(
                "border-border glass-toolbar flex shrink-0 items-center gap-1.5 border-b pl-3",
                ownTitleBar
                  ? "h-12 max-[704px]:grid max-[704px]:h-auto max-[704px]:grid-cols-[auto_auto_minmax(0,1fr)] max-[704px]:grid-rows-[3rem_auto] max-[704px]:gap-y-0 max-[704px]:pb-2"
                  : "h-toolbar pr-3",
              )}
            >
              <div
                data-slot="welcome-actions-capsule"
                className="glass-capsule flex h-8 shrink-0 items-center gap-0.5 rounded-full px-0.5"
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("New connection")}
                  title={t("Create a new connection")}
                  className="rounded-full transition-colors"
                  onClick={() => openConnectionPicker()}
                >
                  <Plus />
                </Button>
                {newGroupButton}
              </div>
              <div
                className={cn(
                  "ml-1 flex min-w-0 flex-1",
                  ownTitleBar &&
                    "max-[704px]:col-span-full max-[704px]:row-start-2 max-[704px]:mr-3 max-[704px]:ml-0",
                )}
              >
                {searchField}
              </div>
              {moreButton}
              {ownTitleBar && (
                <WindowControls
                  className="ml-2 max-[704px]:col-start-3 max-[704px]:row-start-1 max-[704px]:justify-self-end"
                  maximizable={false}
                />
              )}
            </header>
          ) : (
            <header className="border-border flex shrink-0 flex-col gap-2 border-b px-4 pt-4 pb-3">
              <div className="flex min-h-8 items-center gap-2 pl-2">
                <h2 className="min-w-0 flex-1 text-xl leading-7 font-medium">{t("Connections")}</h2>
                {newGroupButton}
                {moreButton}
              </div>
              <div className="flex min-w-0">{searchField}</div>
            </header>
          )}

          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div
                data-testid="connection-list-area"
                className="min-h-0 flex-1 overflow-y-auto px-4 py-2"
              >
                {profiles.isPending ? (
                  <QuietLoading aria-label={t("Loading connections")} />
                ) : profiles.isError ? (
                  <EmptyState
                    title={t("Could not load connections")}
                    description={profiles.error.message}
                  />
                ) : !hasList ? (
                  <EmptyState
                    icon={searching ? Search : Plug}
                    title={t(searching ? "No matches" : "No connections yet")}
                    description={
                      searching
                        ? t("Try another search term.")
                        : t(
                            "Enter your database details, paste a connection URL, or import connections saved from Tabler or TablePlus.",
                          )
                    }
                  />
                ) : (
                  <DndContext
                    sensors={sensors}
                    collisionDetection={pointerWithin}
                    onDragStart={onDragStart}
                    onDragEnd={onDragEnd}
                    onDragCancel={() => setDragging(null)}
                  >
                    {topLevelLabel && <TopLevelDropZone label={topLevelLabel} />}
                    <div
                      ref={setListRef}
                      role="listbox"
                      aria-label={t("Connections")}
                      tabIndex={0}
                      aria-activedescendant={current ? connectionRowId(current.id) : undefined}
                      onKeyDown={onListKeyDown}
                      onPointerDownCapture={() => {
                        lastKeyboardCollapse.current = null;
                      }}
                      className="group/list flex flex-col outline-none"
                    >
                      {searching
                        ? results.map((p) => renderRow(p, 0, groupPathOf(p) || undefined))
                        : [
                            // Connections without a group come first, without a header.
                            ...tree.ungrouped.map((p) => renderRow(p, 0)),
                            ...tree.groups.map(renderGroup),
                          ]}
                    </div>
                    <DragOverlay dropAnimation={null}>
                      {dragging?.kind === "connection" ? (
                        <div className="bg-popover border-border flex h-12 w-56 items-center gap-2 rounded-md border px-2 shadow-sm dark:shadow-none">
                          <DriverBadge
                            kind={kindOf(dragging.profile)}
                            color={dragging.profile.color}
                          />
                          <span className="truncate text-sm font-medium">
                            {dragging.profile.name}
                          </span>
                        </div>
                      ) : dragging?.kind === "group" ? (
                        <div className="bg-popover border-border flex h-8 w-56 items-center gap-2 rounded-md border px-2 shadow-sm dark:shadow-none">
                          <GroupIcon
                            icon={iconOf(records, dragging.path)}
                            image={imageOf(records, dragging.path)}
                            fallback
                          />
                          <span className="truncate text-xs font-medium">
                            {leafName(dragging.path)}
                          </span>
                        </div>
                      ) : null}
                    </DragOverlay>
                  </DndContext>
                )}
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-52">
              <ContextMenuEntries entries={listMenu} />
            </ContextMenuContent>
          </ContextMenu>
          <footer className="border-border flex min-h-14 shrink-0 items-center gap-4 border-t px-4 py-3">
            <p
              className="text-muted-foreground min-w-0 flex-1 truncate pl-2 text-sm"
              title={selected?.name}
            >
              {selected?.name ?? (current && t("Select a connection"))}
            </p>
            <Button
              type="button"
              className="min-w-24 gap-2 px-3 transition-colors aria-disabled:cursor-wait aria-disabled:opacity-50"
              disabled={!selected}
              aria-disabled={selectedConnecting || undefined}
              aria-busy={selectedConnecting || undefined}
              onClick={() => {
                if (selected && !selectedConnecting) openProfile(selected.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.repeat) e.preventDefault();
              }}
            >
              {t(selectedConnecting ? "Connecting…" : selectedOpen ? "Open Workspace" : "Connect")}
              <ArrowRight />
            </Button>
          </footer>
        </section>
      </div>

      <NativePromptGate
        requestId={pendingDelete?.id ?? null}
        spec={
          pendingDelete
            ? {
                title: `Delete “${pendingDelete.name}”?`,
                message:
                  "The saved connection and its stored password are removed. The database itself is not touched.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: "Cancel", variant: "outline" },
                  { id: "delete", label: "Delete", variant: "destructive" },
                ],
              }
            : null
        }
        onResult={(result) => {
          const profile = pendingDelete;
          setPendingDelete(null);
          if (result?.buttonId === "delete" && profile) remove.mutate(profile.id);
        }}
      >
        <AlertDialog
          open={pendingDelete !== null}
          onOpenChange={(open) => !open && setPendingDelete(null)}
        >
          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                Delete “{pendingDelete?.name}”?
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                The saved connection and its stored password are removed. The database itself is not
                touched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
              <AlertDialogAction
                size="sm"
                variant="destructive"
                onClick={() => {
                  if (pendingDelete) remove.mutate(pendingDelete.id);
                  setPendingDelete(null);
                }}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </div>
  );
}
