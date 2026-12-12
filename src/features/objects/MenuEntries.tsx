import { createContext, useContext, useRef, type ComponentProps, type ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { formatCombo } from "@/lib/keys/combo";
import { useLockStore } from "@/features/lock/store";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import type { MenuEntry } from "./menu";

type PendingAction = { isCurrent: () => boolean; run: () => void };

const MenuCloseAction = createContext<{
  queue: (run: () => void) => void;
  take: () => PendingAction | null;
} | null>(null);

/** A template action runs after its root menu releases focus, even from a nested submenu. */
export function ObjectMenu({
  kind = "context",
  children,
}: {
  kind?: "context" | "dropdown";
  children: ReactNode;
}) {
  const pending = useRef<PendingAction | null>(null);
  const queue = (run: () => void) => {
    const { activeId: connectionId, byId } = useConnectionsStore.getState();
    const connection = connectionId ? byId[connectionId] : undefined;
    const tabId = useTabsStore.getState().activeId;
    const view = useUiStore.getState().view;
    const lockCount = useLockStore.getState().lockCount;
    pending.current = {
      run,
      isCurrent: () => {
        const now = useConnectionsStore.getState();
        const live = connectionId ? now.byId[connectionId] : undefined;
        const lock = useLockStore.getState();
        return (
          now.activeId === connectionId &&
          live?.info.profileId === connection?.info.profileId &&
          live?.info.currentDatabase === connection?.info.currentDatabase &&
          live?.currentSchema === connection?.currentSchema &&
          !live?.switchingDatabase &&
          (connectionId === null || !now.disconnecting.includes(connectionId)) &&
          useTabsStore.getState().activeId === tabId &&
          useUiStore.getState().view === view &&
          lock.status === "unlocked" &&
          lock.lockCount === lockCount
        );
      },
    };
  };
  const take = () => {
    const action = pending.current;
    pending.current = null;
    return action;
  };
  const Root = kind === "dropdown" ? DropdownMenu : ContextMenu;
  return (
    <MenuCloseAction.Provider value={{ queue, take }}>
      <Root
        onOpenChange={(open) => {
          if (open) pending.current = null;
        }}
      >
        {children}
      </Root>
    </MenuCloseAction.Provider>
  );
}

function useMenuCloseAction(onCloseAutoFocus?: (event: Event) => void) {
  const menu = useContext(MenuCloseAction);
  return (event: Event) => {
    const action = menu?.take();
    if (action?.isCurrent()) {
      event.preventDefault();
      action.run();
    }
    onCloseAutoFocus?.(event);
  };
}

export function ObjectContextMenuContent({
  onCloseAutoFocus,
  ...props
}: ComponentProps<typeof ContextMenuContent>) {
  const close = useMenuCloseAction(onCloseAutoFocus);
  return <ContextMenuContent {...props} onCloseAutoFocus={close} />;
}

export function ObjectDropdownMenuContent({
  onCloseAutoFocus,
  ...props
}: ComponentProps<typeof DropdownMenuContent>) {
  const close = useMenuCloseAction(onCloseAutoFocus);
  return <DropdownMenuContent {...props} onCloseAutoFocus={close} />;
}

/** Renders a menu model inside a `ContextMenuContent`. */
export function ContextMenuEntries({ entries }: { entries: readonly MenuEntry[] }) {
  const menu = useContext(MenuCloseAction);
  return entries.map((e) => {
    switch (e.kind) {
      case "separator":
        return <ContextMenuSeparator key={e.id} />;
      case "label":
        return <ContextMenuLabel key={e.id}>{e.label}</ContextMenuLabel>;
      case "check":
        return (
          <ContextMenuCheckboxItem
            key={e.id}
            checked={e.checked}
            onCheckedChange={(v) => e.onChange(v === true)}
          >
            {e.label}
          </ContextMenuCheckboxItem>
        );
      case "radio":
        return (
          <ContextMenuRadioGroup key={e.id} value={e.value} onValueChange={e.onChange}>
            {e.options.map((o) => (
              <ContextMenuRadioItem key={o.value} value={o.value}>
                {o.label}
              </ContextMenuRadioItem>
            ))}
          </ContextMenuRadioGroup>
        );
      case "sub":
        return (
          <ContextMenuSub key={e.id}>
            <ContextMenuSubTrigger>
              {e.icon && <e.icon />} {e.label}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuEntries entries={e.items} />
            </ContextMenuSubContent>
          </ContextMenuSub>
        );
      case "item":
        return (
          <ContextMenuItem
            key={e.id}
            disabled={e.disabled}
            variant={e.destructive ? "destructive" : "default"}
            onSelect={e.afterClose && menu ? () => menu.queue(e.onSelect) : e.onSelect}
          >
            {e.icon && <e.icon />} {e.label}
            {e.shortcut && <ContextMenuShortcut>{formatCombo(e.shortcut)}</ContextMenuShortcut>}
          </ContextMenuItem>
        );
    }
  });
}

/** Renders a menu model inside a `DropdownMenuContent`. */
export function DropdownMenuEntries({ entries }: { entries: readonly MenuEntry[] }) {
  const menu = useContext(MenuCloseAction);
  return entries.map((e) => {
    switch (e.kind) {
      case "separator":
        return <DropdownMenuSeparator key={e.id} />;
      case "label":
        return <DropdownMenuLabel key={e.id}>{e.label}</DropdownMenuLabel>;
      case "check":
        return (
          <DropdownMenuCheckboxItem
            key={e.id}
            checked={e.checked}
            onCheckedChange={(v) => e.onChange(v === true)}
          >
            {e.label}
          </DropdownMenuCheckboxItem>
        );
      case "radio":
        return (
          <DropdownMenuRadioGroup key={e.id} value={e.value} onValueChange={e.onChange}>
            {e.options.map((o) => (
              <DropdownMenuRadioItem key={o.value} value={o.value}>
                {o.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        );
      case "sub":
        return (
          <DropdownMenuSub key={e.id}>
            <DropdownMenuSubTrigger>
              {e.icon && <e.icon />} {e.label}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuEntries entries={e.items} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        );
      case "item":
        return (
          <DropdownMenuItem
            key={e.id}
            disabled={e.disabled}
            variant={e.destructive ? "destructive" : "default"}
            onSelect={e.afterClose && menu ? () => menu.queue(e.onSelect) : e.onSelect}
          >
            {e.icon && <e.icon />} {e.label}
            {e.shortcut && <DropdownMenuShortcut>{formatCombo(e.shortcut)}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        );
    }
  });
}
