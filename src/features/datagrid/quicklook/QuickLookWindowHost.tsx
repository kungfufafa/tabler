import { useEffect, useState } from "react";
import { pendingCount, setCell } from "@/features/staging/model";
import { rememberRowKey, rowContextOf } from "@/features/commit/rowContext";
import { ipc, type Value } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { fkFilterText } from "@/features/table-tab/gridActions";
import { fkPairs } from "@/features/datagrid/types";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { isTableTab, registerWindowWork, sameTable, useTabsStore } from "@/stores/tabs";
import type { QuickLookWindowContext, QuickLookWindowMessage } from "./windowContext";

const contexts = new Map<string, QuickLookWindowContext>();
const readyQuickLooks = new Set<string>();
const readyWaiters = new Map<string, Set<(ready: boolean) => void>>();
const replacementWaiters = new Map<string, { child: string; finish: (ok: boolean) => void }>();
const replacingQuickLooks = new Set<string>();

const QUICK_LOOK_HANDSHAKE_MS = 10_000;

function waitForQuickLook(child: string): Promise<boolean> {
  if (readyQuickLooks.has(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiters = readyWaiters.get(child) ?? new Set<(ready: boolean) => void>();
    let timer = 0;
    const finish = (ready: boolean) => {
      window.clearTimeout(timer);
      waiters.delete(finish);
      if (waiters.size === 0) readyWaiters.delete(child);
      resolve(ready);
    };
    timer = window.setTimeout(() => finish(false), QUICK_LOOK_HANDSHAKE_MS);
    waiters.add(finish);
    readyWaiters.set(child, waiters);
  });
}

function replaceQuickLook(child: string, context: QuickLookWindowContext): Promise<boolean> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    let timer = 0;
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      replacementWaiters.delete(requestId);
      resolve(ok);
    };
    timer = window.setTimeout(() => finish(false), QUICK_LOOK_HANDSHAKE_MS);
    replacementWaiters.set(requestId, { child, finish });
    void ipc.windows
      .quickLookMessage(child, { type: "replace", requestId, context })
      .catch(() => finish(false));
  });
}

/** Opens or reuses the native Quick Look; false lets the browser mock use its panel. */
export async function openQuickLookWindow(context: QuickLookWindowContext): Promise<boolean> {
  try {
    const opened = await ipc.windows.openQuickLook(context);
    if (!opened.reused) {
      contexts.set(opened.child, context);
      return true;
    }
    if (replacingQuickLooks.has(opened.child)) return false;
    replacingQuickLooks.add(opened.child);
    try {
      if (!(await waitForQuickLook(opened.child))) return false;
      if (!(await replaceQuickLook(opened.child, context))) return false;
      contexts.set(opened.child, context);
      return true;
    } finally {
      replacingQuickLooks.delete(opened.child);
    }
  } catch (error) {
    console.warn("[quick-look] native window unavailable", error);
    return false;
  }
}

function stage(context: QuickLookWindowContext, value: Value): boolean {
  if (!context.editable || !context.column.editable) return false;
  const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === context.tabId);
  if (
    !isTableTab(tab) ||
    tab.connectionId !== context.connectionId ||
    !sameTable(tab.table, context.table)
  )
    return false;
  const rowContext = rowContextOf(tab.id);
  const openedSignature = context.columns.map((column) => column.name).join("\u0000");
  if (!rowContext || rowContext.signature !== openedSignature) return false;
  if (context.backendKey) rememberRowKey(tab.id, context.rowKey, context.backendKey);
  const store = useTableTabsStore.getState();
  store.ensure(context.tabId);
  store.update(context.tabId, (current) => ({
    staging: setCell(
      current.staging,
      context.rowKey,
      context.columnIndex,
      value,
      context.original ?? undefined,
    ),
    stagedOn: pendingCount(current.staging) === 0 ? openedSignature : current.stagedOn,
  }));
  return true;
}

function openReferenced(context: QuickLookWindowContext, value: Value): void {
  const fk = context.column.fk;
  if (!fk) return;
  const filters: ReturnType<typeof newFilterRow>[] = [];
  for (const { local, ref } of fkPairs(fk, context.column.name)) {
    const part =
      local === context.column.name
        ? value
        : context.rowCells[context.columns.findIndex((column) => column.name === local)];
    if (!part || part.t === "null" || part.t === "default") continue;
    const text = fkFilterText(part);
    if (text === null) return;
    filters.push(newFilterRow(ref, "eq", text));
  }
  if (filters.length === 0) return;
  const table = { schema: fk.schema ?? context.table.schema, name: fk.table };
  const tabId = useTabsStore.getState().openTable(context.connectionId, table, "table");
  const tableTabs = useTableTabsStore.getState();
  tableTabs.ensure(tabId);
  tableTabs.update(tabId, {
    filters,
    conjunction: "and",
    filtersVisible: true,
    offset: 0,
  });
}

/** Handles staging and draft guards for native Quick Look windows owned by this workspace. */
export function QuickLookWindowHost() {
  const [dirtyWindows, setDirtyWindows] = useState<Record<string, string>>({});

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenWindowEvent("quick-look:message", ({ child, message }) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      const event = message as QuickLookWindowMessage;
      if (event.type === "destroyed") {
        contexts.delete(child);
        readyQuickLooks.delete(child);
        readyWaiters.get(child)?.forEach((finish) => finish(false));
        for (const pending of replacementWaiters.values()) {
          // A destroyed child can no longer answer any replacement request.
          if (pending.child === child) pending.finish(false);
        }
        setDirtyWindows((current) => {
          if (!(child in current)) return current;
          const next = { ...current };
          delete next[child];
          return next;
        });
        return;
      }
      if (event.type === "ready") {
        readyQuickLooks.add(child);
        readyWaiters.get(child)?.forEach((finish) => finish(true));
        return;
      }
      if (event.type === "replace-result") {
        replacementWaiters.get(event.requestId)?.finish(event.ok);
        return;
      }
      if (event.type === "dirty") {
        setDirtyWindows((current) => {
          if (!event.dirty) {
            if (!(child in current)) return current;
            const next = { ...current };
            delete next[child];
            return next;
          }
          if (current[child] === event.title) return current;
          return { ...current, [child]: event.title };
        });
        return;
      }
      const context = contexts.get(child);
      if (event.type === "stage") {
        const ok = context ? stage(context, event.value) : false;
        void ipc.windows
          .quickLookMessage(child, { type: "stage-result", requestId: event.requestId, ok })
          .catch(() => undefined);
        return;
      }
      if (!context) return;
      if (event.type === "open-referenced") openReferenced(context, event.value);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
      for (const waiters of readyWaiters.values()) waiters.forEach((finish) => finish(false));
      for (const pending of replacementWaiters.values()) pending.finish(false);
    };
  }, []);

  useEffect(
    () =>
      registerWindowWork(() =>
        Object.entries(dirtyWindows).map(([child, title]) => ({
          id: `quick-look:${child}`,
          title,
          count: 1,
        })),
      ),
    [dirtyWindows],
  );

  return null;
}
