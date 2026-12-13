import { closestCenter, DndContext, useDroppable } from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext } from "@dnd-kit/sortable";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, type PointerEventHandler, type ReactNode } from "react";
import { KbdHint } from "@/components/KbdHint";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { keepCellEditorFocused } from "@/features/datagrid/useDraftWork";
import { keepTabBarFocusOnEditorMount } from "@/features/editor/editorStates";
import { actions } from "@/features/palette/actions";
import { isTauri } from "@/lib/ipc";
import { windowsChrome } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { shortcutFor, useKeymapVersion } from "@/lib/keys/keymap";
import { useConnectionsStore } from "@/stores/connections";
import {
  focusedGroup,
  groupTabs,
  useTabHistoryAvailability,
  useTabsStore,
  type TabGroup,
} from "@/stores/tabs";
import { groupDropId, onTabDragEnd, useTabSensors } from "./tabDrag";
import { tabCloseFocus } from "./tabCloseFocus";
import { TabItem } from "./TabItem";
import { wheelToScrollLeft } from "./wheel";

/**
 * The empty bar while no tab is open (tabs otherwise fill it): drags the window, and a
 * double-click opens a new query tab. It is deliberately not a `data-tauri-drag-region` (that would
 * also maximize the window on double-click); dragging is started by hand instead.
 */
function StripFiller() {
  return (
    <div
      data-slot="tabstrip-filler"
      aria-hidden
      className="h-full min-w-0 flex-[1_0_0]"
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        if (e.detail === 2) {
          e.preventDefault();
          void actions.run("tab.new-query");
        } else if (e.detail === 1 && isTauri()) {
          void import("@tauri-apps/api/window")
            .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
            .catch(() => undefined);
        }
      }}
    />
  );
}

function BarButton({
  label,
  combo,
  disabled,
  onClick,
  onPointerDown,
  children,
}: {
  label: string;
  combo?: string;
  disabled?: boolean;
  onClick: () => void;
  onPointerDown?: PointerEventHandler<HTMLButtonElement>;
  children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      onPointerDown={onPointerDown}
      className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50"
    >
      {children}
    </button>
  );
  // Always wrapped (a disabled button gets no pointer events, so no tooltip): toggling `disabled`
  // must not remount the button under the pointer or the keyboard focus.
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        {label}
        {combo && <KbdHint combo={combo} />}
      </TooltipContent>
    </Tooltip>
  );
}

/** The element of the tab `id` in a tab list. */
function tabElement(list: HTMLElement | null, id: string): HTMLElement | undefined {
  return Array.from(list?.children ?? []).find(
    (c): c is HTMLElement => c instanceof HTMLElement && c.dataset.tabId === id,
  );
}

/** One group's tabs: sortable, and a drop target for tabs of the other group. */
function TabList({ group, workspace }: { group: TabGroup; workspace: string | null }) {
  const allTabs = useTabsStore((s) => s.tabs);
  const splits = useTabsStore((s) => s.splits);
  const tabs = useMemo(
    () => (workspace === null ? [] : groupTabs({ tabs: allTabs, splits }, workspace, group)),
    [allTabs, splits, workspace, group],
  );
  const activeId = useTabsStore((s) => s.activeId);
  const split = workspace === null ? undefined : splits[workspace];
  // A group of a split workspace keeps showing its tab while the other group has the focus.
  const shownId = split ? split.shown[group] : activeId;
  const focused = useTabsStore((s) =>
    workspace === null || !s.splits[workspace] ? true : focusedGroup(s, workspace) === group,
  );
  const navigate = useTabsStore((s) => s.navigate);
  const close = useTabsStore((s) => s.close);
  const listRef = useRef<HTMLDivElement | null>(null);
  const { setNodeRef } = useDroppable({ id: groupDropId(group) });

  // Keep the shown tab visible (new tabs, ⌘1…9, ⌃Tab, reopen).
  useEffect(() => {
    if (!shownId) return;
    tabElement(listRef.current, shownId)?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [shownId, tabs.length]);

  // Set when Delete closed the focused tab: the tab that shows next takes the keyboard focus.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const target = refocus.current;
    refocus.current = null;
    if (target === null || shownId !== target || activeId !== target) return;
    // Only when the closed tab took the focus with it.
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost) tabElement(listRef.current, target)?.focus();
  }, [activeId, shownId, tabs]);

  /**
   * WAI-ARIA tabs on the focused tab only (never while focus is in the grid or the editor):
   * ← → Home End show and focus another tab, Delete closes it. Rename stays in the context menu
   * (Shift+F10, the Menu key) on the focused tab.
   */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || el.getAttribute("role") !== "tab") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const index = tabs.findIndex((t) => t.id === el.dataset.tabId);
    const tab = tabs[index];
    if (!tab) return;
    let next: number;
    switch (e.key) {
      case "ArrowLeft":
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      case "Delete": {
        e.preventDefault();
        // The next tab inherits focus while this same key may still be down.
        if (e.repeat) return;
        const restoreFocus = el.ownerDocument.activeElement === el;
        const priorRequest = useTabsStore.getState().closeRequest;
        close(tab.id);
        if (!restoreFocus) return;
        const remaining = useTabsStore.getState();
        const request = remaining.closeRequest;
        const nextId = remaining.activeId;
        if (remaining.tabs.some((t) => t.id === tab.id)) {
          const list = listRef.current;
          if (request && request !== priorRequest && list && workspace !== null) {
            tabCloseFocus.set(request, { tab: el, list, workspace });
          }
          return;
        }
        if (!nextId) return;
        keepTabBarFocusOnEditorMount(nextId);
        if (workspace !== null && split && !remaining.splits[workspace]) {
          // Both split bars unmount. Wait for the replacement bar to render before focusing it.
          requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            if (useTabsStore.getState().activeId !== nextId) return;
            const list = document.querySelector<HTMLElement>(
              '[data-slot="tab-bar"]:not([data-tab-group]) [role="tablist"]',
            );
            tabElement(list, nextId)?.focus();
          });
        } else {
          refocus.current = nextId;
        }
        return;
      }
      default:
        return;
    }
    const target = tabs[next];
    if (!target) return;
    e.preventDefault();
    if (navigate(target.id)) {
      keepTabBarFocusOnEditorMount(target.id);
      tabElement(listRef.current, target.id)?.focus();
    }
  };

  const onWheel = (e: React.WheelEvent) => {
    const list = listRef.current;
    if (!list) return;
    const dx = wheelToScrollLeft(e, list.clientWidth);
    if (dx !== 0) list.scrollLeft += dx;
  };

  return (
    <div className="flex min-w-0 flex-1 items-stretch" onWheel={onWheel}>
      <SortableContext items={tabs.map((t) => t.id)} strategy={horizontalListSortingStrategy}>
        <div
          ref={(el) => {
            listRef.current = el;
            setNodeRef(el);
          }}
          role="tablist"
          aria-label={split ? (group === 0 ? "Left tab group" : "Right tab group") : "Open tabs"}
          data-tab-group={group}
          onKeyDown={onKeyDown}
          className="flex h-full min-w-0 flex-1 [scrollbar-width:none] items-stretch overflow-x-auto overflow-y-hidden [&::-webkit-scrollbar]:hidden"
        >
          {tabs.map((t) => (
            <TabItem
              key={t.id}
              tab={t}
              active={t.id === shownId}
              groupFocused={focused}
              onActivate={() => navigate(t.id)}
              onClose={() => close(t.id)}
            />
          ))}
          {tabs.length === 0 && <StripFiller />}
        </div>
      </SortableContext>
    </div>
  );
}

/**
 * The workspace's tab bar (macOS document tabs, TablePlus style): ‹ › walk the tab history, the
 * tabs fill the row in equal widths, `+` opens a new query. Tabs drag to reorder, middle-click
 * closes, and the wheel scrolls the row when the tabs no longer fit.
 *
 * A split workspace has one bar per group (`group`); their tabs drag from one group to the other
 * inside the `DndContext` the workspace provides (`shared`), else the bar has its own.
 */
export function TabStrip({ group = 0, shared = false }: { group?: TabGroup; shared?: boolean }) {
  // Each connection is its own workspace (TablePlus): the bar shows the active connection's tabs.
  const workspace = useConnectionsStore((s) => s.activeId);
  const back = useTabsStore((s) => s.back);
  const forward = useTabsStore((s) => s.forward);
  const { back: backEnabled, forward: forwardEnabled } = useTabHistoryAvailability();
  const hasConnection = useConnectionsStore((s) => s.activeId !== null);
  const split = useTabsStore((s) => (workspace === null ? false : !!s.splits[workspace]));
  const sensors = useTabSensors();
  // Tooltips show the current (possibly remapped) shortcuts.
  useKeymapVersion();

  const newQuery = () => {
    // The right group's `+` opens the query there: focus that group first.
    const s = useTabsStore.getState();
    const shown = workspace === null ? null : (s.splits[workspace]?.shown[group] ?? null);
    if (shown && s.activeId !== shown && !s.navigate(shown)) return;
    void actions.run("tab.new-query");
  };

  const list = <TabList group={group} workspace={workspace} />;
  return (
    <div
      data-slot="tab-bar"
      data-tab-group={split ? group : undefined}
      className="border-pane-divider bg-tabbar flex h-[30px] shrink-0 items-stretch border-b"
    >
      {group === 0 && (
        // Windows (TablePlus) draws no dividers in the tab bar.
        <div
          data-slot="tab-history"
          className={cn(
            "border-border flex shrink-0 items-center gap-1 px-1",
            !windowsChrome && "border-r",
          )}
        >
          <BarButton
            label="Back"
            combo={shortcutFor("tab.back")}
            disabled={!backEnabled}
            onClick={back}
          >
            <ChevronLeft aria-hidden className="size-3.5" />
          </BarButton>
          <BarButton
            label="Forward"
            combo={shortcutFor("tab.forward")}
            disabled={!forwardEnabled}
            onClick={forward}
          >
            <ChevronRight aria-hidden className="size-3.5" />
          </BarButton>
        </div>
      )}
      {shared ? (
        list
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onTabDragEnd}>
          {list}
        </DndContext>
      )}
      <div
        className={cn(
          "border-border flex shrink-0 items-center px-1",
          !windowsChrome && "border-l",
        )}
      >
        <BarButton
          label="New query"
          combo={shortcutFor("tab.new-query")}
          disabled={!hasConnection}
          onClick={newQuery}
          onPointerDown={keepCellEditorFocused}
        >
          <Plus aria-hidden className="size-3.5" />
        </BarButton>
      </div>
    </div>
  );
}
