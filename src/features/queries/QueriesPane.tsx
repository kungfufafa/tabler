import { useQueryClient } from "@tanstack/react-query";
import {
  BookmarkPlus,
  ChevronRight,
  Copy,
  FileCode2,
  FileDown,
  FileInput,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Pencil,
  Play,
  Plus,
  Settings,
  SquarePen,
  SquareStack,
  TextCursorInput,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { QuietStatus } from "@/components/QuietLoading";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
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
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarSearch } from "@/features/sidebar/SidebarSearch";
import { toIpcError, type QueryFolder, type SavedQuery } from "@/lib/ipc";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { FILE_MANAGER, isWindows, REVEAL_LABEL } from "@/lib/platform";
import { cn } from "@/lib/utils";
import type { OpenConnection } from "@/stores/connections";
import { setPref, usePrefs } from "@/stores/prefs";
import { openAddToQueries, openEditSavedQuery } from "./dialogStore";
import { pickFolder, pickQueryFiles } from "./files";
import {
  copySavedQuery,
  importSavedQuery,
  insertSavedQuery,
  openSavedQuery,
  runSavedQuery,
} from "./open";
import {
  addQueryFolderFromDisk,
  deleteQueryFolder,
  deleteSavedQuery,
  ensureSavedQueries,
  importSavedQueryFiles,
  moveSavedQuery,
  putQueryFolder,
  queriesFor,
  refreshSavedQueries,
  renameSavedQuery,
  revealSavedQuery,
  uniqueName,
  useSavedQueriesStore,
} from "./store";
import { folderOptions, folderSubtree, visibleRows, type QueryRow } from "./tree";

/** localStorage key of the collapsed folders (a list of folder ids). */
export const COLLAPSED_FOLDERS_KEY = "tabler.queries.collapsed";
/** Drag payloads: a saved query or a folder id. */
const DRAG_QUERY = "application/x-tabler-saved-query";
const DRAG_FOLDER = "application/x-tabler-query-folder";

function readCollapsed(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(COLLAPSED_FOLDERS_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCollapsed(ids: ReadonlySet<string>): void {
  try {
    globalThis.localStorage?.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...ids]));
  } catch {
    // Not persisted.
  }
}

type Renaming = { kind: "query" | "folder"; id: string } | null;
type DeleteOrigin = { element: HTMLElement; index: number };

const rowKey = (r: QueryRow) => (r.kind === "folder" ? `f:${r.folder.id}` : `q:${r.query.id}`);
const rowElements = (list: HTMLElement | null) =>
  Array.from(list?.querySelectorAll<HTMLElement>("[data-query-row]") ?? []);
const INDENT = 12;
/** The options menu item that opens the library folder, worded for this system's file manager. */
const REVEAL_LIBRARY_LABEL =
  isMac || isWindows ? `Show Queries Folder in ${FILE_MANAGER}` : "Open Queries Folder";
/** A row's look: the clicked (focused) row keeps a fill, like the History and Items lists. */
const rowClass = (selected: boolean) =>
  cn(
    "focus-visible:ring-sidebar-ring flex h-6 w-full cursor-default items-center pr-2.5 text-left text-xs transition-colors outline-none select-none focus-visible:ring-1 focus-visible:ring-inset",
    selected
      ? // Grey while the list is not focused, the sidebar accent while it is.
        "bg-accent text-accent-foreground group-focus-within/queries:bg-sidebar-accent group-focus-within/queries:text-sidebar-accent-foreground"
      : "hover:bg-row-hover",
  );

/** The inline name editor of a row (Rename…, New Folder…): ↩ / blur keeps it, Esc cancels. */
function RenameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      autoFocus
      aria-label="Name"
      value={value}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          if (e.repeat) return;
          const row = e.currentTarget.closest<HTMLElement>("[data-query-row]");
          finish(e.key === "Enter" ? value : null);
          row?.focus();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      className="bg-background border-ring focus-visible:ring-ring/50 h-5 min-w-0 flex-1 rounded-sm border px-1 text-xs outline-none focus-visible:ring-2"
    />
  );
}

/**
 * The sidebar's Queries pane (TablePlus's "Queries", formerly "Favorites"): the saved queries of
 * the active connection and of every connection, in folders. Double-click (or ↩) runs one in a
 * new tab, or inserts it into the SQL editor with ⚙ ▸ Double Click to Insert; right-click for the
 * rest (Import… runs a query's file through the SQL import wizard; "Add Files to Queries…" is the
 * other direction: `.sql` files from disk become queries). Queries and folders can be dragged
 * into folders.
 */
export function QueriesPane({ connection }: { connection: OpenConnection }) {
  const qc = useQueryClient();
  const allQueries = useSavedQueriesStore((s) => s.queries);
  const folders = useSavedQueriesStore((s) => s.folders);
  const loaded = useSavedQueriesStore((s) => s.loaded);
  const error = useSavedQueriesStore((s) => s.error);
  const doubleClickInserts = usePrefs((p) => p.queriesDoubleClickInsert);
  const autoSave = usePrefs((p) => p.queriesAutoSave);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [renaming, setRenaming] = useState<Renaming>(null);
  const [pendingDelete, setPendingDelete] = useState<QueryRow | null>(null);
  const deleteOrigin = useRef<DeleteOrigin | null>(null);
  const [deletedOrigin, setDeletedOrigin] = useState<DeleteOrigin | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  /** The row a click or the arrow keys last landed on: what Delete, ⌘C and F2 act on. */
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** A menu item starts an inline rename: the closing menu must not take the focus back. */
  const keepFocus = useRef(false);
  const onMenuCloseAutoFocus = (e: Event) => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    e.preventDefault();
  };
  const startRename = (target: NonNullable<Renaming>) => {
    keepFocus.current = true;
    setRenaming(target);
  };
  const { profileId, name: connectionName } = connection.info;
  const draftConnection = useMemo(
    () => ({ profileId, name: connectionName }),
    [profileId, connectionName],
  );

  useEffect(() => void ensureSavedQueries(), []);

  const queries = useMemo(() => queriesFor(allQueries, profileId), [allQueries, profileId]);
  const rows = useMemo(
    () => visibleRows(folders, queries, collapsed, search),
    [folders, queries, collapsed, search],
  );
  const moveTargets = useMemo(() => folderOptions(folders), [folders]);

  const restoreDeleteFocus = useCallback((origin: DeleteOrigin | null) => {
    if (!origin || !listRef.current) return;
    const elements = rowElements(listRef.current);
    const nearest = elements[Math.min(origin.index, elements.length - 1)];
    const target = origin.element.isConnected ? origin.element : (nearest ?? searchRef.current);
    target?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!deletedOrigin || deletedOrigin.element.isConnected) return;
    const doc = deletedOrigin.element.ownerDocument;
    if (doc.activeElement === doc.body) restoreDeleteFocus(deletedOrigin);
    setDeletedOrigin(null);
  }, [deletedOrigin, restoreDeleteFocus, rows]);

  const fail = (what: string) => (e: unknown) =>
    toast.error(what, { description: toIpcError(e).message });

  const setFolderOpen = (id: string, open: boolean) => {
    setCollapsed((prev) => {
      if (prev.has(id) !== open) return prev;
      const next = new Set(prev);
      if (open) next.delete(id);
      else next.add(id);
      writeCollapsed(next);
      return next;
    });
  };

  const activate = (q: SavedQuery) => {
    if (doubleClickInserts) insertSavedQuery(connection, q);
    else runSavedQuery(qc, connection, q);
  };

  const newQuery = (folderId: string | null = null) =>
    openAddToQueries({ sql: "", connection: draftConnection, folderId });

  const newFolder = (parentId: string | null = null) => {
    keepFocus.current = true;
    const siblings = folders.filter((f) => f.parentId === parentId).map((f) => f.name);
    void putQueryFolder({ id: null, name: uniqueName("New Folder", siblings), parentId }).then(
      (f) => {
        if (parentId) setFolderOpen(parentId, true);
        setRenaming({ kind: "folder", id: f.id });
      },
      fail("Could not create the folder"),
    );
  };

  const rename = (target: NonNullable<Renaming>, name: string | null) => {
    setRenaming(null);
    const trimmed = name?.trim();
    if (!trimmed) return;
    if (target.kind === "query") {
      const q = allQueries.find((x) => x.id === target.id);
      if (q && q.name !== trimmed)
        void renameSavedQuery(q, trimmed).catch(fail("Could not rename"));
    } else {
      const f = folders.find((x) => x.id === target.id);
      if (f && f.name !== trimmed)
        void putQueryFolder({ id: f.id, name: trimmed, parentId: f.parentId }).catch(
          fail("Could not rename"),
        );
    }
  };

  const moveQuery = (q: SavedQuery, folderId: string | null) => {
    if (q.folderId === folderId) return;
    if (folderId) setFolderOpen(folderId, true);
    void moveSavedQuery(q, folderId).catch(fail("Could not move the query"));
  };

  const moveFolder = (f: QueryFolder, parentId: string | null) => {
    if (f.parentId === parentId) return;
    if (parentId && folderSubtree(folders, f.id).has(parentId)) {
      toast.message("A folder cannot be moved into itself");
      return;
    }
    if (parentId) setFolderOpen(parentId, true);
    void putQueryFolder({ id: f.id, name: f.name, parentId }).catch(
      fail("Could not move the folder"),
    );
  };

  /** Add Files to Queries…: `.sql` files picked on disk become queries (in `folderId`). */
  const importFiles = (folderId: string | null = null) => {
    void pickQueryFiles().then((paths) => {
      if (paths.length === 0) return;
      void importSavedQueryFiles(paths, folderId).then((added) => {
        if (folderId) setFolderOpen(folderId, true);
        toast.success(
          added.length === 1 ? `Imported “${added[0]!.name}”` : `Imported ${added.length} queries`,
        );
      }, fail("Could not import"));
    });
  };

  /** Add Folder to Favorites…: a folder of `.sql` files is copied in (under `parentId`). */
  const addFolder = (parentId: string | null = null) => {
    void pickFolder("Add Folder to Favorites").then((path) => {
      if (!path) return;
      void addQueryFolderFromDisk(path, parentId).then((f) => {
        if (parentId) setFolderOpen(parentId, true);
        setFolderOpen(f.id, true);
        toast.success(`Added the folder “${f.name}”`);
      }, fail("Could not add the folder"));
    });
  };

  const reveal = (target: { kind: "query" | "folder"; id: string } | null) =>
    void revealSavedQuery(target).catch(fail(`Could not show it in ${FILE_MANAGER}`));

  const askDelete = (row: QueryRow) => {
    const index = rows.indexOf(row);
    const element = rowElements(listRef.current)[index];
    deleteOrigin.current = element ? { element, index } : null;
    setPendingDelete(row);
  };
  const focusAfterPrompt = () => {
    restoreDeleteFocus(deleteOrigin.current);
    deleteOrigin.current = null;
  };
  const confirmDelete = () => {
    const target = pendingDelete;
    const origin = deleteOrigin.current;
    setPendingDelete(null);
    if (!target) return;
    const remove =
      target.kind === "query"
        ? deleteSavedQuery(target.query.id)
        : deleteQueryFolder(target.folder.id);
    void remove.then(() => setDeletedOrigin(origin), fail(`Could not delete the ${target.kind}`));
  };

  // --- keyboard ---------------------------------------------------------------------------

  const rowEls = () => rowElements(listRef.current);
  const focusRow = (index: number) => {
    const els = rowEls();
    els[Math.max(0, Math.min(els.length - 1, index))]?.focus();
  };

  const onRowKeyDown = (ev: KeyboardEvent<HTMLDivElement>, row: QueryRow) => {
    if (renaming || ev.defaultPrevented || ev.nativeEvent.isComposing) return;
    const mod = ev.metaKey || ev.ctrlKey;
    const els = rowEls();
    const i = els.indexOf(ev.currentTarget);
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (ev.key === "ArrowUp" && i <= 0) searchRef.current?.focus();
      else focusRow(i + (ev.key === "ArrowDown" ? 1 : -1));
    } else if (ev.key === "ArrowRight" && row.kind === "folder") {
      ev.preventDefault();
      if (!row.open) setFolderOpen(row.folder.id, true);
      else if (rows[i + 1]?.depth === row.depth + 1) focusRow(i + 1);
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      if (row.kind === "folder" && row.open) setFolderOpen(row.folder.id, false);
      else {
        // To the enclosing folder.
        for (let j = rows.indexOf(row) - 1; j >= 0; j--) {
          const r = rows[j]!;
          if (r.kind === "folder" && r.depth < row.depth) return focusRow(j);
        }
      }
    } else if (ev.key === "Enter" && (!mod || row.kind === "query")) {
      ev.preventDefault();
      if (ev.repeat) return;
      if (row.kind === "folder") setFolderOpen(row.folder.id, !row.open);
      else if (mod) runSavedQuery(qc, connection, row.query);
      else activate(row.query);
    } else if (mod && ev.key.toLowerCase() === "c" && row.kind === "query") {
      ev.preventDefault();
      copySavedQuery(row.query);
    } else if (ev.key === "F2" || (mod && ev.key.toLowerCase() === "r")) {
      ev.preventDefault();
      setRenaming(
        row.kind === "folder"
          ? { kind: "folder", id: row.folder.id }
          : { kind: "query", id: row.query.id },
      );
    } else if (ev.key === "Delete" || (mod && ev.key === "Backspace")) {
      ev.preventDefault();
      if (!ev.repeat) askDelete(row);
    }
  };

  // --- drag and drop --------------------------------------------------------------------------

  const dragKind = (e: DragEvent) =>
    e.dataTransfer.types.includes(DRAG_QUERY)
      ? "query"
      : e.dataTransfer.types.includes(DRAG_FOLDER)
        ? "folder"
        : null;

  const onDragOver = (e: DragEvent, target: string | null) => {
    if (!dragKind(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDropTarget(target ?? "");
  };

  const onDrop = (e: DragEvent, target: string | null) => {
    const kind = dragKind(e);
    if (!kind) return;
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    if (kind === "query") {
      const q = allQueries.find((x) => x.id === e.dataTransfer.getData(DRAG_QUERY));
      if (q) moveQuery(q, target);
    } else {
      const f = folders.find((x) => x.id === e.dataTransfer.getData(DRAG_FOLDER));
      if (f && f.id !== target) moveFolder(f, target);
    }
  };

  // --- rows -----------------------------------------------------------------------------------

  const folderRow = (row: Extract<QueryRow, { kind: "folder" }>) => {
    const f = row.folder;
    const editing = renaming?.kind === "folder" && renaming.id === f.id;
    return (
      <ContextMenu key={rowKey(row)}>
        <ContextMenuTrigger asChild>
          <div
            role="treeitem"
            aria-expanded={row.open}
            aria-level={row.depth + 1}
            aria-label={f.name}
            aria-selected={selectedKey === rowKey(row)}
            tabIndex={0}
            data-query-row
            onFocus={() => setSelectedKey(rowKey(row))}
            draggable={!editing}
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_FOLDER, f.id);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => setDropTarget(null)}
            onDragOver={(e) => onDragOver(e, f.id)}
            onDragLeave={() => setDropTarget((t) => (t === f.id ? null : t))}
            onDrop={(e) => onDrop(e, f.id)}
            onClick={() => !editing && setFolderOpen(f.id, !row.open)}
            onKeyDown={(e) => onRowKeyDown(e, row)}
            style={{ paddingLeft: 6 + row.depth * INDENT }}
            className={cn(
              rowClass(selectedKey === rowKey(row)),
              "gap-1",
              dropTarget === f.id && "bg-brand-soft ring-brand/50 ring-1 ring-inset",
            )}
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                row.open && "rotate-90",
              )}
            />
            {row.open ? (
              <FolderOpen aria-hidden className="text-muted-foreground size-4 shrink-0" />
            ) : (
              <Folder aria-hidden className="text-muted-foreground size-4 shrink-0" />
            )}
            {editing ? (
              <RenameInput
                initial={f.name}
                onDone={(n) => rename({ kind: "folder", id: f.id }, n)}
              />
            ) : (
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
            )}
            {!editing && row.count > 0 && (
              <span className="text-muted-foreground shrink-0 text-[10px] tabular-nums">
                {row.count}
              </span>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" onCloseAutoFocus={onMenuCloseAutoFocus}>
          <ContextMenuItem onSelect={() => newQuery(f.id)}>
            <BookmarkPlus /> New Query…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => newFolder(f.id)}>
            <FolderPlus /> New Folder…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => importFiles(f.id)}>
            <FileDown /> Add Files to Queries…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => addFolder(f.id)}>
            <FolderInput /> Add Folder to Favorites…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => reveal({ kind: "folder", id: f.id })}>
            <FolderSearch /> {REVEAL_LABEL}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => startRename({ kind: "folder", id: f.id })}>
            <Pencil /> Rename…
          </ContextMenuItem>
          <MoveMenu
            current={f.parentId}
            options={moveTargets}
            exclude={folderSubtree(folders, f.id)}
            onMove={(target) => moveFolder(f, target)}
          />
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={() => askDelete(row)}>
            <Trash2 /> Delete Folder
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  const queryRow = (row: Extract<QueryRow, { kind: "query" }>) => {
    const q = row.query;
    const editing = renaming?.kind === "query" && renaming.id === q.id;
    return (
      <ContextMenu key={rowKey(row)}>
        <ContextMenuTrigger asChild>
          <div
            role="treeitem"
            aria-level={row.depth + 1}
            aria-label={q.name}
            aria-selected={selectedKey === rowKey(row)}
            tabIndex={0}
            data-query-row
            onFocus={() => setSelectedKey(rowKey(row))}
            title={q.sql.length > 600 ? `${q.sql.slice(0, 600)}…` : q.sql}
            draggable={!editing}
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_QUERY, q.id);
              e.dataTransfer.setData("text/plain", q.sql);
              e.dataTransfer.effectAllowed = "copyMove";
            }}
            onDragEnd={() => setDropTarget(null)}
            // Dropping on a query puts it next to it, in the same folder.
            onDragOver={(e) => onDragOver(e, q.folderId)}
            onDrop={(e) => onDrop(e, q.folderId)}
            onDoubleClick={() => !editing && activate(q)}
            onKeyDown={(e) => onRowKeyDown(e, row)}
            style={{ paddingLeft: 6 + row.depth * INDENT + 18 }}
            className={cn(rowClass(selectedKey === rowKey(row)), "gap-1.5")}
          >
            <FileCode2 aria-hidden className="text-muted-foreground size-4 shrink-0" />
            {editing ? (
              <RenameInput
                initial={q.name}
                onDone={(n) => rename({ kind: "query", id: q.id }, n)}
              />
            ) : (
              <span className="min-w-0 flex-1 truncate">{q.name}</span>
            )}
            {!editing && q.keyword && (
              <span
                className="text-muted-foreground border-border inline-flex h-4 shrink-0 items-center rounded-sm border px-1 font-mono text-[10px] leading-none font-medium"
                title={`Keyword: type “${q.keyword}” in the SQL editor`}
              >
                {q.keyword}
              </span>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56" onCloseAutoFocus={onMenuCloseAutoFocus}>
          <ContextMenuItem onSelect={() => runSavedQuery(qc, connection, q)}>
            <Play /> Run
            <ContextMenuShortcut>{formatCombo("Mod+Enter")}</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => copySavedQuery(q)}>
            <Copy /> Copy
            <ContextMenuShortcut>{formatCombo("Mod+C")}</ContextMenuShortcut>
          </ContextMenuItem>
          {/* Through the SQL import wizard (not the "Add Files to Queries…" of the folder menu). */}
          <ContextMenuItem onSelect={() => void importSavedQuery(connection, q)}>
            <FileInput /> Import…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => openSavedQuery(connection, q)}>
            <SquareStack /> Open in New Tab
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => insertSavedQuery(connection, q)}>
            <TextCursorInput /> Insert to SQL Editor
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => openEditSavedQuery(q, draftConnection)}>
            <SquarePen /> Edit…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => startRename({ kind: "query", id: q.id })}>
            <Pencil /> Rename…
          </ContextMenuItem>
          <MoveMenu
            current={q.folderId}
            options={moveTargets}
            onMove={(target) => moveQuery(q, target)}
          />
          <ContextMenuItem onSelect={() => reveal({ kind: "query", id: q.id })}>
            <FolderSearch /> {REVEAL_LABEL}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={() => askDelete(row)}>
            <Trash2 /> Delete
            <ContextMenuShortcut>{formatCombo("Mod+Backspace")}</ContextMenuShortcut>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  let body;
  if (error && allQueries.length === 0) {
    body = (
      <EmptyState title="Could not load the queries" description={error}>
        <Button size="sm" variant="outline" onClick={() => void refreshSavedQueries()}>
          Retry
        </Button>
      </EmptyState>
    );
  } else if (!loaded) {
    // The library is local and usually here at once; only a slow read says "Loading…".
    body = <QuietStatus delay={400}>Loading queries</QuietStatus>;
  } else if (rows.length === 0) {
    body = search.trim() ? (
      <EmptyState title="No matches" description={`No saved query contains “${search.trim()}”.`} />
    ) : (
      // TablePlus: "No query added, 'Right click' to add a new query" (the list has that menu).
      <EmptyState
        icon={BookmarkPlus}
        title="No saved queries"
        description={`Right-click or use + to add a query, or Add to Queries… (${formatCombo("Mod+Alt+S")}) in the SQL editor.`}
      >
        <Button size="sm" variant="outline" onClick={() => newQuery()}>
          New Query…
        </Button>
      </EmptyState>
    );
  } else {
    body = rows.map((r) => (r.kind === "folder" ? folderRow(r) : queryRow(r)));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
        <SidebarSearch
          ref={searchRef}
          value={search}
          onChange={setSearch}
          onArrowDown={() => focusRow(0)}
          placeholder="Search queries"
          label="Search queries"
          kbdHint={false}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="New"
              title="New query or folder"
              className="text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground focus-visible:ring-sidebar-ring flex size-6 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
            >
              <Plus aria-hidden className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52" onCloseAutoFocus={onMenuCloseAutoFocus}>
            <DropdownMenuItem onSelect={() => newQuery()}>
              <BookmarkPlus /> Query…
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => newFolder()}>
              <FolderPlus /> Folder…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => importFiles()}>
              <FileDown /> Add Files to Queries…
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => addFolder()}>
              <FolderInput /> Add Folder to Favorites…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Queries options"
              title="Options"
              className="text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground focus-visible:ring-sidebar-ring flex size-6 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
            >
              <Settings aria-hidden className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuCheckboxItem
              checked={doubleClickInserts}
              onCheckedChange={(v) => setPref("queriesDoubleClickInsert", v === true)}
            >
              Double Click to Insert
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={autoSave}
              onCheckedChange={(v) => setPref("queriesAutoSave", v === true)}
            >
              Auto Save Favorite
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => reveal(null)}>
              <FolderSearch /> {REVEAL_LIBRARY_LABEL}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* Right-clicking the empty part of the list adds at the top level (a row's own menu wins). */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={listRef}
            role="tree"
            aria-label="Saved queries"
            className={cn(
              "group/queries relative min-h-0 flex-1 overflow-auto pb-1",
              dropTarget === "" && "bg-brand-soft ring-brand/50 ring-1 ring-inset",
            )}
            // Dropping on the empty part of the list moves to the top level.
            onDragOver={(e) => onDragOver(e, null)}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
            }}
            onDrop={(e) => onDrop(e, null)}
          >
            {body}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" onCloseAutoFocus={onMenuCloseAutoFocus}>
          <ContextMenuItem onSelect={() => newQuery()}>
            <BookmarkPlus /> New Query…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => newFolder()}>
            <FolderPlus /> New Folder…
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => importFiles()}>
            <FileDown /> Add Files to Queries…
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => addFolder()}>
            <FolderInput /> Add Folder to Favorites…
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <NativePromptGate
        requestId={
          pendingDelete
            ? pendingDelete.kind === "folder"
              ? `folder:${pendingDelete.folder.id}`
              : `query:${pendingDelete.query.id}`
            : null
        }
        spec={
          pendingDelete
            ? {
                title:
                  pendingDelete.kind === "folder"
                    ? `Delete the folder “${pendingDelete.folder.name}”?`
                    : `Delete “${pendingDelete.query.name}”?`,
                message:
                  pendingDelete.kind === "folder" && pendingDelete.count > 0
                    ? `The ${pendingDelete.count === 1 ? "query" : `${pendingDelete.count} queries`} inside it will be deleted too. This cannot be undone.`
                    : "This cannot be undone.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: "Cancel", variant: "outline" },
                  { id: "delete", label: "Delete", variant: "destructive" },
                ],
              }
            : null
        }
        onResult={(result) => {
          if (result?.buttonId === "delete") confirmDelete();
          else setPendingDelete(null);
          focusAfterPrompt();
        }}
      >
        <AlertDialog
          open={pendingDelete !== null}
          onOpenChange={(o) => !o && setPendingDelete(null)}
        >
          <AlertDialogContent
            className="data-[size=default]:sm:max-w-md"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              focusAfterPrompt();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                {pendingDelete?.kind === "folder"
                  ? `Delete the folder “${pendingDelete.folder.name}”?`
                  : `Delete “${pendingDelete?.query.name ?? ""}”?`}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                {pendingDelete?.kind === "folder" && pendingDelete.count > 0
                  ? `The ${pendingDelete.count === 1 ? "query" : `${pendingDelete.count} queries`} inside it will be deleted too. This cannot be undone.`
                  : "This cannot be undone."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
              <AlertDialogAction size="sm" variant="destructive" onClick={confirmDelete}>
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </div>
  );
}

/** "Move to Folder ▸": the top level and every folder (but `exclude`). */
function MoveMenu({
  current,
  options,
  exclude,
  onMove,
}: {
  current: string | null;
  options: { folder: QueryFolder; depth: number }[];
  exclude?: ReadonlySet<string>;
  onMove: (folderId: string | null) => void;
}) {
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <FolderInput /> Move to Folder
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="max-h-80 w-48 overflow-auto">
        <ContextMenuItem disabled={current === null} onSelect={() => onMove(null)}>
          Top Level
        </ContextMenuItem>
        {options.length > 0 && <ContextMenuSeparator />}
        {options.map(({ folder, depth }) => (
          <ContextMenuItem
            key={folder.id}
            disabled={folder.id === current || exclude?.has(folder.id)}
            onSelect={() => onMove(folder.id)}
          >
            <span style={{ paddingLeft: depth * 10 }} className="truncate">
              {folder.name}
            </span>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
