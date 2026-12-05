import { Check, Lock, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ColorDot } from "@/components/ColorDot";
import { TagPill } from "@/features/connections/badges";
import { useProfiles } from "@/features/connections/useConnections";
import { Kbd } from "@/components/Kbd";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { actions, useAction } from "@/features/palette/actions";
import { focusTabSurface } from "@/features/palette/focus";
import { DRIVER_SHORT } from "@/app/connectionLabels";
import { comboFromEvent } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import {
  showWorkspace,
  toggleWorkspaceSwitcher,
  useRailOrder,
  useWorkspaceSwitcher,
  workspaceEntries,
} from "./workspaces";

function Switcher({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  // Rail order (the user may have dragged it).
  const order = useRailOrder();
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
  const entries = useMemo(() => {
    const tags = new Map(profiles?.map((p) => [p.id, p.options.tag ?? null]));
    return workspaceEntries(order, byId, tabCounts, query, (id) => tags.get(id) ?? null);
  }, [order, byId, tabCounts, query, profiles]);
  // The last row opens the connection manager ("add a workspace").
  const total = entries.length + 1;
  const [selected, setSelected] = useState(() =>
    Math.max(
      0,
      entries.findIndex((e) => e.connectionId === activeId),
    ),
  );
  const index = Math.min(selected, total - 1);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  const choose = (i: number) => {
    onClose();
    const entry = entries[i];
    if (entry) showWorkspace(entry.connectionId);
    else void actions.run("ui.launcher");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const combo = comboFromEvent(e.nativeEvent);
    // Global shortcuts are inert in dialogs: the opener closes it again here.
    if (combo === shortcutFor("workspace.show")) {
      e.preventDefault();
      onClose();
      return;
    }
    const digit = /^Mod\+([1-9])$/.exec(combo)?.[1];
    if (digit && Number(digit) <= entries.length) {
      e.preventDefault();
      choose(Number(digit) - 1);
      return;
    }
    if (e.key === "ArrowDown" || combo === "Ctrl+N") {
      e.preventDefault();
      setSelected((index + 1) % total);
    } else if (e.key === "ArrowUp" || combo === "Ctrl+P") {
      e.preventDefault();
      setSelected((index - 1 + total) % total);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(index);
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
            setQuery(e.target.value);
            setSelected(0);
          }}
          placeholder="Switch to workspace…"
          aria-label="Search workspaces"
          aria-controls="workspace-list"
          aria-activedescendant={`workspace-option-${index}`}
          spellCheck={false}
          autoComplete="off"
          className="placeholder:text-muted-foreground h-full min-w-0 flex-1 bg-transparent text-sm outline-none"
        />
      </div>
      <div
        ref={listRef}
        id="workspace-list"
        role="listbox"
        aria-label="Open workspaces"
        className="max-h-80 min-h-0 overflow-y-auto p-1.5"
      >
        {entries.length === 0 && (
          <div className="text-muted-foreground px-3 py-2 text-xs">
            {order.length === 0 ? "No open workspaces" : "No matches"}
          </div>
        )}
        {entries.map((e, i) => {
          const current = !launcher && e.connectionId === activeId;
          return (
            <div
              key={e.connectionId}
              id={`workspace-option-${i}`}
              role="option"
              aria-selected={i === index}
              data-index={i}
              data-connection-id={e.connectionId}
              onMouseMove={() => setSelected(i)}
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
              {e.database && (
                <span className="text-muted-foreground min-w-0 shrink-[3] truncate text-xs">
                  {e.database}
                </span>
              )}
              {e.tag && <TagPill tag={e.tag} />}
              {e.readOnly && (
                <Lock className="text-muted-foreground size-3 shrink-0" aria-label="Read-only" />
              )}
              <span className="ml-auto flex shrink-0 items-center gap-2 pl-3">
                <span className="text-muted-foreground text-xs tabular-nums">
                  {e.tabCount === 1 ? "1 tab" : `${e.tabCount} tabs`}
                </span>
                {current && <Check className="text-brand size-3.5 shrink-0" aria-label="Current" />}
                {i < 9 && <Kbd combo={`Mod+${i + 1}`} className="bg-transparent" />}
              </span>
            </div>
          );
        })}
        <div
          id={`workspace-option-${entries.length}`}
          role="option"
          aria-selected={index === entries.length}
          data-index={entries.length}
          onMouseMove={() => setSelected(entries.length)}
          onClick={() => choose(entries.length)}
          className={cn(
            "text-muted-foreground flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm select-none",
            index === entries.length && "bg-brand-soft text-foreground",
          )}
        >
          <Plus className="size-3.5 shrink-0" aria-hidden />
          Open Connection…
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
  const open = useWorkspaceSwitcher((s) => s.open);
  const order = useRailOrder();
  const byId = useConnectionsStore((s) => s.byId);
  const activeId = useConnectionsStore((s) => s.activeId);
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
  const previousFocus = useRef<{
    element: HTMLElement | null;
    connectionId: string | null;
    view: string;
  } | null>(null);
  useEffect(
    () =>
      useWorkspaceSwitcher.subscribe((state, previous) => {
        if (!state.open || previous.open) return;
        const element = document.activeElement;
        // A quick reopen during the closing animation must keep the original target.
        if (element instanceof HTMLElement && element.closest("[data-workspace-switcher]")) return;
        previousFocus.current = {
          element: element instanceof HTMLElement && element !== document.body ? element : null,
          connectionId: useConnectionsStore.getState().activeId,
          view: useUiStore.getState().view,
        };
      }),
    [],
  );
  useAction("workspace.show", toggleWorkspaceSwitcher);
  const close = () => useWorkspaceSwitcher.setState({ open: false });
  const selectedWorkspace = entries.some((entry) => entry.connectionId === activeId)
    ? activeId!
    : (entries[0]?.connectionId ?? "open");
  const nativeSpec = {
    title: "Show Workspaces",
    message: "Choose an open workspace or open another connection.",
    fields: [
      {
        id: "workspace",
        label: "Workspace",
        type: "select" as const,
        value: selectedWorkspace,
        required: true,
        options: [
          ...entries.map((entry) => ({
            value: entry.connectionId,
            label: [
              entry.name,
              entry.database,
              `${entry.tabCount} ${entry.tabCount === 1 ? "tab" : "tabs"}`,
              entry.tag,
              entry.readOnly ? "Read-only" : null,
            ]
              .filter(Boolean)
              .join(" · "),
          })),
          { value: "open", label: "Open Connection…" },
        ],
      },
    ],
    defaultButtonId: "switch",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" as const },
      { id: "switch", label: "Open" },
    ],
    width: 560,
    height: 260,
  };
  return (
    <NativePromptGate
      requestId={open ? "workspace-switcher" : null}
      spec={nativeSpec}
      onResult={(result) => {
        close();
        if (result?.buttonId !== "switch") return;
        const choice = result.values.workspace;
        if (choice === "open") void actions.run("ui.launcher");
        else if (typeof choice === "string") showWorkspace(choice);
      }}
    >
      <Dialog open={open} onOpenChange={(o) => useWorkspaceSwitcher.setState({ open: o })}>
        <DialogContent
          showCloseButton={false}
          data-scope="dialog"
          data-workspace-switcher=""
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (useWorkspaceSwitcher.getState().open) return;
            const previous = previousFocus.current;
            previousFocus.current = null;
            const view = useUiStore.getState().view;
            const sameWorkspace =
              previous?.view === view &&
              previous.connectionId === useConnectionsStore.getState().activeId;
            if (sameWorkspace && previous.element?.isConnected) {
              previous.element.focus({ preventScroll: true });
            } else if (view === "workspace") {
              focusTabSurface();
            }
          }}
          className="bg-popover ring-foreground/10 top-[14dvh] flex max-h-[calc(86dvh-1rem)] max-w-[calc(100%-2rem)] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-[480px]"
        >
          <DialogTitle className="sr-only">Show Workspaces</DialogTitle>
          <DialogDescription className="sr-only">
            Switch to an open workspace or open another connection.
          </DialogDescription>
          {open && <Switcher onClose={close} />}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
