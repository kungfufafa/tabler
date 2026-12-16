import { Check, Lock, Plus, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ColorDot } from "@/components/ColorDot";
import { TagPill } from "@/features/connections/badges";
import { useProfiles } from "@/features/connections/useConnections";
import { Kbd } from "@/components/Kbd";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { activeEditorKey } from "@/features/editor/split";
import { useAction } from "@/features/palette/actions";
import { focusTabSurface } from "@/features/palette/focus";
import { databaseDisplay, DRIVER_SHORT } from "@/app/connectionLabels";
import { useUiText } from "@/lib/i18n/messages";
import { comboFromEvent } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import {
  connectionWorkspaceKey,
  isSelectableWorkspace,
  railOrder,
  showConnectionManager,
  showWorkspace,
  toggleWorkspaceSwitcher,
  useRailOrder,
  useWorkspaceSwitcher,
  workspaceEntries,
  workspaceSearchText,
  type WorkspaceEntry,
} from "./workspaces";

function tabCount(count: number, text: ReturnType<typeof useUiText>): string {
  return text(count === 1 ? "{count} tab" : "{count} tabs").replace("{count}", String(count));
}

function workspaceDatabase({ database, driver, name }: WorkspaceEntry, entries: WorkspaceEntry[]) {
  const { label, path } = databaseDisplay({ driver, currentDatabase: database });
  if (!path) return { label, path };

  const normalized = path.replaceAll("\\", "/");
  const peers = entries.flatMap((entry) => {
    if (entry.name !== name) return [];
    const { path: peerPath } = databaseDisplay({
      driver: entry.driver,
      currentDatabase: entry.database,
    });
    if (!peerPath) return [];
    const peer = peerPath.replaceAll("\\", "/");
    return peer === normalized ? [] : [peer];
  });
  // Reveal just enough of the path to distinguish matching filenames and connection names.
  let suffix = label;
  for (const folder of normalized.split("/").slice(0, -1).reverse()) {
    if (!peers.some((peer) => peer === suffix || peer.endsWith(`/${suffix}`))) break;
    suffix = `${folder}/${suffix}`;
  }
  const display = path.includes("\\") ? suffix.replaceAll("/", "\\") : suffix;
  return { label: display === name ? "" : display, path };
}

/** A connection can keep its id when it switches to another database. */
function workspaceChoice(id: string, connection: OpenConnection): string {
  return JSON.stringify([id, connectionWorkspaceKey(connection)]);
}

function liveConnectionForChoice(choice: string): string | null {
  const { byId, disconnecting } = useConnectionsStore.getState();
  return (
    Object.entries(byId).find(
      ([id, connection]) =>
        isSelectableWorkspace(connection, disconnecting.includes(id)) &&
        workspaceChoice(id, connection) === choice,
    )?.[0] ?? null
  );
}

function defaultNativeChoice(): string {
  const { activeId, byId, disconnecting } = useConnectionsStore.getState();
  const available = (id: string) => isSelectableWorkspace(byId[id], disconnecting.includes(id));
  const id = activeId && available(activeId) ? activeId : railOrder().find(available);
  return id && byId[id] ? workspaceChoice(id, byId[id]) : "open";
}

/** Both workspace groups and both SQL panes in a split can stay mounted after focus changes. */
function captureWorkspaceFocusContext(): () => boolean {
  const view = useUiStore.getState().view;
  const { activeId: connectionId, byId } = useConnectionsStore.getState();
  const database = connectionId ? byId[connectionId]?.info.currentDatabase : undefined;
  const tabId = useTabsStore.getState().activeId;
  const pane = tabId && activeEditorKey(tabId);
  return () => {
    const current = useConnectionsStore.getState();
    return (
      useUiStore.getState().view === view &&
      current.activeId === connectionId &&
      (connectionId ? current.byId[connectionId]?.info.currentDatabase : undefined) === database &&
      (view !== "workspace" ||
        (useTabsStore.getState().activeId === tabId && (!tabId || activeEditorKey(tabId) === pane)))
    );
  };
}

function useWorkspaceChoiceOrder(): string[] {
  const order = useRailOrder();
  const byId = useConnectionsStore((s) => s.byId);
  const disconnecting = useConnectionsStore((s) => s.disconnecting);
  return useMemo(
    () => order.filter((id) => isSelectableWorkspace(byId[id], disconnecting.includes(id))),
    [order, byId, disconnecting],
  );
}

function Switcher({ onClose }: { onClose: () => void }) {
  const text = useUiText();
  const [query, setQuery] = useState("");
  // Rail order (the user may have dragged it).
  const order = useWorkspaceChoiceOrder();
  const byId = useConnectionsStore((s) => s.byId);
  const activeId = useConnectionsStore((s) => s.activeId);
  const launcher = useUiStore((s) => s.view === "launcher");
  const counts = useTabsStore(useShallow((s) => s.tabs.map((t) => t.connectionId)));
  const tabCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const id of counts) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [counts]);
  const profiles = useProfiles().data;
  const searchEntries = useCallback(
    (query: string) => {
      const tags = new Map(profiles?.map((p) => [p.id, p.options.tag ?? null]));
      return workspaceEntries(order, byId, tabCounts, query, (id) => tags.get(id) ?? null);
    },
    [order, byId, tabCounts, profiles],
  );
  const entries = useMemo(() => searchEntries(query), [searchEntries, query]);
  const allEntries = useMemo(() => searchEntries(""), [searchEntries]);
  // Keep the selection attached to the same workspace as the list changes.
  const choices = [
    ...entries.map(({ connectionId }) => workspaceChoice(connectionId, byId[connectionId]!)),
    null,
  ];
  const [selected, setSelected] = useState<string | null | undefined>(
    () => choices[entries.findIndex((entry) => entry.connectionId === activeId)] ?? choices[0],
  );
  const index = selected === undefined ? -1 : choices.indexOf(selected);
  // Forget a selection removed by a live update. A returning workspace needs a fresh choice.
  if (selected !== undefined && index < 0) setSelected(undefined);
  const listRef = useRef<HTMLDivElement>(null);
  const opener = shortcutFor("workspace.show");

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  const choose = (i: number) => {
    const choice = choices[i];
    if (choice === undefined) return;
    const connectionId = choice === null ? null : liveConnectionForChoice(choice);
    if (choice !== null && !connectionId) return;
    onClose();
    if (connectionId) showWorkspace(connectionId);
    else showConnectionManager();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    const combo = comboFromEvent(e.nativeEvent);
    // Global shortcuts are inert in dialogs: the opener closes it again here.
    if (combo === opener) {
      e.preventDefault();
      if (!e.repeat) onClose();
      return;
    }
    const digit = /^Mod\+([1-9])$/.exec(combo)?.[1];
    if (digit && Number(digit) <= entries.length) {
      e.preventDefault();
      if (!e.repeat) choose(Number(digit) - 1);
      return;
    }
    if (e.key === "ArrowDown" || combo === "Ctrl+N") {
      e.preventDefault();
      setSelected(choices[(index + 1) % choices.length]);
    } else if (e.key === "ArrowUp" || combo === "Ctrl+P") {
      e.preventDefault();
      setSelected(choices[index <= 0 ? choices.length - 1 : index - 1]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat && combo === "Enter") choose(index);
    }
  };

  return (
    <div className="flex min-h-0 flex-col" onKeyDown={onKeyDown}>
      <div className="border-border flex h-10 shrink-0 items-center gap-2.5 border-b px-3.5">
        <Search aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            const next = e.target.value;
            const first = searchEntries(next)[0];
            setQuery(next);
            setSelected(
              first
                ? workspaceChoice(first.connectionId, byId[first.connectionId]!)
                : next.trim() === ""
                  ? null
                  : undefined,
            );
          }}
          placeholder={text("Switch to workspace…")}
          aria-label={text("Search workspaces")}
          aria-controls="workspace-list"
          aria-activedescendant={index < 0 ? undefined : `workspace-option-${index}`}
          spellCheck={false}
          autoComplete="off"
          className="placeholder:text-muted-foreground h-full min-w-0 flex-1 bg-transparent text-sm outline-none"
        />
      </div>
      {entries.length === 0 && (
        <div role="status" className="text-muted-foreground px-3 py-2 text-xs">
          {text(order.length === 0 ? "No open workspaces" : "No matches")}
        </div>
      )}
      <div
        ref={listRef}
        id="workspace-list"
        role="listbox"
        aria-label={text("Open workspaces")}
        className="max-h-80 min-h-0 overflow-y-auto p-1.5"
      >
        {entries.map((e, i) => {
          const current = !launcher && e.connectionId === activeId;
          const shortcut = `Mod+${i + 1}`;
          const database = workspaceDatabase(e, allEntries);
          return (
            <div
              key={e.connectionId}
              id={`workspace-option-${i}`}
              role="option"
              aria-selected={i === index}
              data-index={i}
              data-connection-id={e.connectionId}
              title={database.path}
              onMouseMove={() => setSelected(choices[i])}
              onClick={() => choose(i)}
              className={cn(
                "flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm select-none",
                i === index && "bg-brand-soft",
              )}
            >
              <ColorDot color={e.color} size={9} />
              <span className="text-muted-foreground w-5 shrink-0 text-[10px] font-medium">
                {DRIVER_SHORT[e.driver]}
              </span>
              <span className="min-w-0 truncate font-medium">{e.name}</span>
              {database.label && (
                <span className="text-muted-foreground min-w-0 shrink-[3] truncate text-xs">
                  {database.label}
                </span>
              )}
              {e.tag && <TagPill tag={e.tag} />}
              {e.readOnly && (
                <Lock
                  className="text-muted-foreground size-3 shrink-0"
                  aria-label={text("Read-only")}
                />
              )}
              <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
                <span className="text-muted-foreground text-xs tabular-nums">
                  {tabCount(e.tabCount, text)}
                </span>
                {current && (
                  <Check
                    className="text-brand-foreground size-3.5 shrink-0"
                    aria-label={text("Current")}
                  />
                )}
                {i < 9 && shortcut !== opener && (
                  <Kbd combo={shortcut} className="bg-transparent" />
                )}
              </span>
            </div>
          );
        })}
        <div
          id={`workspace-option-${entries.length}`}
          role="option"
          aria-selected={index === entries.length}
          data-index={entries.length}
          onMouseMove={() => setSelected(null)}
          onClick={() => choose(entries.length)}
          className={cn(
            "text-muted-foreground flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm select-none",
            index === entries.length && "bg-brand-soft text-foreground",
          )}
        >
          <Plus className="size-3.5 shrink-0" aria-hidden />
          {text("Open Connection…")}
        </div>
      </div>
    </div>
  );
}

/**
 * Show Workspaces (TablePlus toolbar / ⇧⌘\): the open workspaces with their connection colour,
 * database and tab count; ↑↓ and ↩ (or ⌘1…9, or a click) switch, the last row opens the
 * connection manager to add one. Mounted once by the app shell; registers `workspace.show`.
 */
export function WorkspaceSwitcherHost() {
  const text = useUiText();
  const open = useWorkspaceSwitcher((s) => s.open);
  const order = useWorkspaceChoiceOrder();
  const byId = useConnectionsStore((s) => s.byId);
  const counts = useTabsStore(useShallow((s) => s.tabs.map((t) => t.connectionId)));
  const tabCounts = useMemo(() => {
    const result = new Map<string, number>();
    for (const id of counts) result.set(id, (result.get(id) ?? 0) + 1);
    return result;
  }, [counts]);
  const profiles = useProfiles().data;
  const entries = useMemo(() => {
    const tags = new Map(profiles?.map((profile) => [profile.id, profile.options.tag ?? null]));
    return workspaceEntries(order, byId, tabCounts, "", (id) => tags.get(id) ?? null);
  }, [order, byId, tabCounts, profiles]);
  const [nativeDefault, setNativeDefault] = useState(defaultNativeChoice);
  const [nativeRequest, setNativeRequest] = useState(0);
  const previousFocus = useRef<{
    element: HTMLElement | null;
    isCurrent: () => boolean;
  } | null>(null);
  useEffect(
    () =>
      useWorkspaceSwitcher.subscribe((state, previous) => {
        if (!state.open || previous.open) return;
        // Only set the default when opening. Live updates can change the options without
        // overwriting a workspace the person has already chosen in the native window.
        setNativeDefault(defaultNativeChoice());
        const active = document.activeElement;
        const element = active instanceof HTMLElement && active !== document.body ? active : null;
        const pendingFocus = previousFocus.current;
        // On a quick reopen, closing may already have removed the search field before restoring focus.
        if (
          element?.closest("[data-workspace-switcher]") ||
          (!element && pendingFocus?.element?.isConnected && pendingFocus.isCurrent())
        )
          return;
        previousFocus.current = { element, isCurrent: captureWorkspaceFocusContext() };
      }),
    [],
  );
  useAction("workspace.show", toggleWorkspaceSwitcher);
  const close = () => useWorkspaceSwitcher.setState({ open: false });
  const restoreFocus = (focusWorkspace: boolean) => {
    if (useWorkspaceSwitcher.getState().open) return;
    const previous = previousFocus.current;
    previousFocus.current = null;
    const current = document.activeElement;
    // Leave another control alone if it took focus while this prompt was closing.
    if (current && current !== document.body && current !== previous?.element) return;
    if (previous?.element?.isConnected && previous.isCurrent()) {
      previous.element.focus({ preventScroll: true });
    } else if (focusWorkspace && useUiStore.getState().view === "workspace") {
      const isCurrent = captureWorkspaceFocusContext();
      focusTabSurface(() => !useWorkspaceSwitcher.getState().open && isCurrent());
    }
  };
  const shortcut = shortcutFor("workspace.show");
  const nativeSpec = {
    title: text("Show Workspaces"),
    message: text("Choose an open workspace or open another connection."),
    fields: [
      {
        id: "workspace",
        label: text("Workspace"),
        type: "select" as const,
        value: nativeDefault,
        placeholder: text("Choose a workspace…"),
        required: true,
        selectSearch: {
          placeholder: text("Switch to workspace…"),
          emptyMessage: text(entries.length === 0 ? "No open workspaces" : "No matches"),
          pinnedValue: "open",
          numberedShortcuts: true,
        },
        options: [
          ...entries.map((entry) => {
            const database = workspaceDatabase(entry, entries);
            return {
              value: workspaceChoice(entry.connectionId, byId[entry.connectionId]!),
              searchText: workspaceSearchText(entry),
              title: database.path,
              label: [
                entry.name,
                database.label,
                tabCount(entry.tabCount, text),
                entry.tag,
                entry.readOnly ? text("Read-only") : null,
              ]
                .filter(Boolean)
                .join(" · "),
            };
          }),
          { value: "open", label: text("Open Connection…") },
        ],
      },
    ],
    defaultButtonId: "switch",
    shortcuts: shortcut ? [{ combo: shortcut, buttonId: "cancel" }] : undefined,
    buttons: [
      { id: "cancel", label: text("Cancel"), variant: "outline" as const },
      { id: "switch", label: text("Open") },
    ],
    width: 560,
    height: 415,
  };
  return (
    <NativePromptGate
      requestId={open ? nativeRequest : null}
      spec={nativeSpec}
      onResult={(result) => {
        const choice = result?.buttonId === "switch" ? result.values.workspace : null;
        const connectionId =
          typeof choice === "string" && choice !== "open" ? liveConnectionForChoice(choice) : null;
        if (typeof choice === "string" && choice !== "open" && !connectionId) {
          // The workspace is unavailable or its database changed since the window refreshed.
          setNativeDefault("");
          setNativeRequest((request) => request + 1);
          return;
        }
        close();
        if (choice === "open") showConnectionManager();
        else if (connectionId) showWorkspace(connectionId);
        restoreFocus(choice !== "open");
      }}
    >
      <Dialog open={open} onOpenChange={(o) => useWorkspaceSwitcher.setState({ open: o })}>
        <DialogContent
          showCloseButton={false}
          data-scope="dialog"
          data-preserve-cell-draft=""
          data-workspace-switcher=""
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.repeat) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocus(true);
          }}
          className="bg-popover ring-foreground/10 top-[14dvh] flex max-h-[calc(86dvh-1rem)] max-w-[calc(100%-2rem)] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-[480px]"
        >
          <DialogTitle className="sr-only">{nativeSpec.title}</DialogTitle>
          <DialogDescription className="sr-only">{nativeSpec.message}</DialogDescription>
          {open && <Switcher onClose={close} />}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
