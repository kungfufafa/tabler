import { useEffect } from "react";
import {
  pendingCount,
  setCell,
  stagedColumnValue,
  stagingUsesColumnPositions,
} from "@/features/staging/model";
import { rememberRowKey, rowContextOf } from "@/features/commit/rowContext";
import { ipc, type Value } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { valuesEqual } from "@/lib/values";
import { fkFilterText, openReferencedTable } from "@/features/table-tab/gridActions";
import { fkPairs, viewCellReadOnlyReason, type ViewRow } from "@/features/datagrid/types";
import {
  blockWhileCommitting,
  RESTORE_BUSY_REASON,
  useCommitStore,
  workspaceBusyReason,
} from "@/features/commit/store";
import { useConnectionsStore } from "@/stores/connections";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import {
  isTableTab,
  registerWindowWork,
  sameTable,
  useTabsStore,
  type WindowWork,
} from "@/stores/tabs";
import {
  QUICK_LOOK_HANDSHAKE_MS,
  quickLookContexts as contexts,
  type QuickLookSnapshot,
  type QuickLookStageResult,
  type QuickLookWindowContext,
  type QuickLookWindowMessage,
  type QuickLookWindowOpenResult,
} from "./windowContext";
import { reloadQuickLookRestoreCell } from "./restoreCell";

const readyQuickLooks = new Set<string>();
const renderers = new Map<string, { id: string; retired: Set<string> }>();
const readyWaiters = new Map<string, Set<(ready: boolean) => void>>();
const replacementWaiters = new Map<
  string,
  {
    child: string;
    rendererId: string;
    previous: QuickLookSnapshot;
    snapshot: QuickLookSnapshot;
    opening: OpeningQuickLook;
    finish: (ok: boolean) => void;
  }
>();
const replacingQuickLooks = new Set<string>();
// A newly shown child can close before its open response reaches this renderer.
type OpeningQuickLook = {
  context: QuickLookWindowContext;
  canOpen: () => boolean;
  nativeSettled: Promise<void>;
  closed: Set<string>;
  waitingForRestore: boolean;
};
const openingQuickLooks = new Set<OpeningQuickLook>();
const unavailableRestoreCells = new Set<string>();

type PendingRestoreRefresh = {
  contextId: string;
  source: QuickLookWindowContext;
  load?: { controller: AbortController; timer: number };
};
const restoreRefreshes = new Map<string, PendingRestoreRefresh>();
const recoveredContexts = new WeakSet<QuickLookWindowContext>();
const QUICK_LOOK_RESTORE_REFRESH_MS = 5_000;

const QUICK_LOOK_RESTORE_CHECK_MS = 1_800;
type RestoreCheckResult = Extract<QuickLookWindowMessage, { type: "restore-check-result" }>;
const restoreCheckWaiters = new Map<
  string,
  {
    child: string;
    request: Extract<QuickLookWindowMessage, { type: "restore-check" }>;
    finish: (status: RestoreCheckResult["status"]) => void;
  }
>();

function editableCell(context: QuickLookWindowContext): boolean {
  return context.editable && context.column.editable && !viewCellReadOnlyReason(context.value);
}

function restoreHoldsCell(context: QuickLookWindowContext | undefined): boolean {
  return (
    !!context &&
    editableCell(context) &&
    workspaceBusyReason(context.connectionId) === RESTORE_BUSY_REASON
  );
}

function cancelRestoreRefresh(pending: PendingRestoreRefresh | undefined): void {
  if (!pending?.load) return;
  const { controller, timer } = pending.load;
  pending.load = undefined;
  window.clearTimeout(timer);
  controller.abort();
}

function forgetRestoreRefresh(child: string): void {
  const pending = restoreRefreshes.get(child);
  restoreRefreshes.delete(child);
  cancelRestoreRefresh(pending);
}

function putSnapshot(child: string, snapshot: QuickLookSnapshot, waitingForRestore = false): void {
  forgetRestoreRefresh(child);
  if (waitingForRestore && editableCell(snapshot.context)) {
    restoreRefreshes.set(child, { contextId: snapshot.id, source: snapshot.context });
    snapshot = {
      ...snapshot,
      waitingForRestore: true,
      context: { ...snapshot.context, editable: false },
    };
  }
  unavailableRestoreCells.delete(child);
  contexts.set(child, snapshot);
}

function heldQuickLook(child: string): boolean {
  return restoreHoldsCell(restoreRefreshes.get(child)?.source ?? contexts.get(child)?.context);
}

function sendRestoreRefresh(
  child: string,
  rendererId: string,
  contextId: string,
  snapshot: QuickLookSnapshot | null,
): void {
  const message: QuickLookWindowMessage = {
    type: "restore-refresh",
    rendererId,
    contextId,
    snapshot,
  };
  void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
}

function resumeRestoreRefresh(child: string): void {
  const pending = restoreRefreshes.get(child);
  if (!pending) return;
  const old = contexts.get(child);
  const rendererId = renderers.get(child)?.id;
  if (!old || old.id !== pending.contextId) {
    forgetRestoreRefresh(child);
    return;
  }
  if (
    !rendererId ||
    !readyQuickLooks.has(child) ||
    replacingQuickLooks.has(child) ||
    heldQuickLook(child)
  ) {
    cancelRestoreRefresh(pending);
    return;
  }
  const publish = (context: QuickLookWindowContext | null) => {
    const displayed = contexts.get(child);
    if (
      restoreRefreshes.get(child) !== pending ||
      displayed?.id !== pending.contextId ||
      renderers.get(child)?.id !== rendererId ||
      !readyQuickLooks.has(child) ||
      replacingQuickLooks.has(child) ||
      heldQuickLook(child)
    )
      return;
    forgetRestoreRefresh(child);
    let snapshot: QuickLookSnapshot | null = null;
    if (context && sourceTableTab(pending.source) && sourceTableTab(context)) {
      readyQuickLooks.delete(child);
      recoveredContexts.add(context);
      putSnapshot(child, { id: crypto.randomUUID(), context, rowPosition: displayed.rowPosition });
      snapshot = refreshRowPosition(child) ?? null;
    } else {
      // Keep a display-only context so the user can pick a different cell in this same window.
      unavailableRestoreCells.add(child);
    }
    sendRestoreRefresh(child, rendererId, pending.contextId, snapshot);
  };
  if (!sourceTableTab(pending.source)) {
    publish(null);
    return;
  }
  if (pending.load) return;

  const controller = new AbortController();
  const finish = (context: QuickLookWindowContext | null) => {
    if (pending.load?.controller !== controller) return;
    pending.load = undefined;
    window.clearTimeout(timer);
    publish(context);
  };
  const timer = window.setTimeout(() => {
    finish(null);
    controller.abort();
  }, QUICK_LOOK_RESTORE_REFRESH_MS);
  pending.load = { controller, timer };
  void reloadQuickLookRestoreCell(pending.source, controller.signal).then(finish, () =>
    finish(null),
  );
}

function askQuickLookRestoreCheck(
  child: string,
  request: Extract<QuickLookWindowMessage, { type: "restore-check" }>,
  signal?: AbortSignal,
): Promise<RestoreCheckResult["status"]> {
  return new Promise((resolve) => {
    const onAbort = () => finish("unavailable");
    const finish = (status: RestoreCheckResult["status"]) => {
      if (!restoreCheckWaiters.delete(request.requestId)) return;
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(status);
    };
    const timer = window.setTimeout(() => finish("unavailable"), QUICK_LOOK_RESTORE_CHECK_MS);
    restoreCheckWaiters.set(request.requestId, { child, request, finish });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else void ipc.windows.quickLookMessage(child, request).catch(() => finish("unavailable"));
  });
}

/** Confirms matching native editors have no draft and hold their cells until Restore releases. */
export async function checkQuickLookRestoreEdits(
  reservationId: string,
  matches: (context: QuickLookWindowContext) => boolean,
  signal?: AbortSignal,
  label = (context: QuickLookWindowContext) => context.table.name,
): Promise<string[]> {
  signal?.throwIfAborted();
  const unavailable = () =>
    new Error(
      "Could not check Quick Look for pending edits. Close its window or try Restore again.",
    );
  const mustCheck = (context: QuickLookWindowContext) => editableCell(context) && matches(context);
  const held = (connectionId: string) =>
    useCommitStore.getState().restoreHolds.get(reservationId)?.has(connectionId) === true;

  for (const { context } of openingQuickLooks) {
    if (mustCheck(context)) throw unavailable();
  }
  const editors = [];
  for (const [child, { id: contextId, context }] of contexts) {
    if (!mustCheck(context)) continue;
    const rendererId = renderers.get(child)?.id;
    if (!rendererId || !readyQuickLooks.has(child) || replacingQuickLooks.has(child))
      throw unavailable();
    if (!held(context.connectionId)) throw unavailable();
    const request = {
      type: "restore-check",
      requestId: crypto.randomUUID(),
      reservationId,
      rendererId,
      contextId,
    } as const;
    editors.push({ child, request, connectionId: context.connectionId, table: label(context) });
  }

  const results = await Promise.all(
    editors.map(async (editor) => ({
      ...editor,
      status: await askQuickLookRestoreCheck(editor.child, editor.request, signal),
    })),
  );
  signal?.throwIfAborted();
  const dirty = new Set<string>();
  for (const { child, request, connectionId, status, table } of results) {
    if (
      status === "unavailable" ||
      !held(connectionId) ||
      renderers.get(child)?.id !== request.rendererId ||
      contexts.get(child)?.id !== request.contextId
    )
      throw unavailable();
    if (status === "dirty") dirty.add(table);
  }
  return [...dirty];
}

type RowViewSource = Pick<
  QuickLookWindowContext,
  "tabId" | "connectionId" | "database" | "table" | "rowShape"
>;
const rowViews = new Map<
  string,
  { source: RowViewSource; rows: readonly Pick<ViewRow, "key">[] }
>();

function refreshRowPosition(child: string): QuickLookSnapshot | undefined {
  const snapshot = contexts.get(child);
  if (!snapshot) return undefined;
  const { context } = snapshot;
  const view = rowViews.get(context.tabId);
  if (!view) return snapshot;
  const { source, rows } = view;
  const matchesView =
    sourceTableTab(context) !== null &&
    source.connectionId === context.connectionId &&
    source.database === context.database &&
    sameTable(source.table, context.table) &&
    source.rowShape === context.rowShape;
  const index = matchesView ? rows.findIndex(({ key }) => key === context.rowKey) : -1;
  const rowNumber = index === -1 ? null : index + 1;
  const previous = snapshot.rowPosition;
  if (rowNumber === (previous ? previous.rowNumber : context.rowNumber)) return snapshot;
  const next = {
    ...snapshot,
    rowPosition: { rowNumber, revision: (previous?.revision ?? 0) + 1 },
  };
  contexts.set(child, next);
  return next;
}

function sendRowPosition(child: string, snapshot: QuickLookSnapshot | undefined): void {
  const rendererId = renderers.get(child)?.id;
  if (!snapshot?.rowPosition || !rendererId || !readyQuickLooks.has(child)) return;
  const message: QuickLookWindowMessage = {
    type: "row-position",
    rendererId,
    contextId: snapshot.id,
    position: snapshot.rowPosition,
  };
  void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
}

/** Publishes displayed row positions without replacing an open editor's cell or draft. */
export function trackQuickLookRows(source: RowViewSource, rows: readonly Pick<ViewRow, "key">[]) {
  const view = { source, rows };
  rowViews.set(source.tabId, view);
  for (const [child, snapshot] of contexts) {
    if (snapshot.context.tabId !== source.tabId) continue;
    const refreshed = refreshRowPosition(child);
    if (refreshed !== snapshot) sendRowPosition(child, refreshed);
  }
  return () => {
    if (rowViews.get(source.tabId) === view) rowViews.delete(source.tabId);
  };
}

function sendContext(child: string, requestId: string | null = null): void {
  const snapshot = refreshRowPosition(child);
  const rendererId = renderers.get(child)?.id;
  if (snapshot && rendererId) {
    const message: QuickLookWindowMessage = { type: "context", requestId, snapshot, rendererId };
    void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
  }
}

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

function replaceQuickLook(
  child: string,
  snapshot: QuickLookSnapshot,
  opening: OpeningQuickLook,
): Promise<boolean> {
  const rendererId = renderers.get(child)?.id;
  const previous = contexts.get(child);
  if (!rendererId || !previous || !readyQuickLooks.has(child)) return Promise.resolve(false);
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    let timer = 0;
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      replacementWaiters.delete(requestId);
      resolve(ok);
    };
    timer = window.setTimeout(() => finish(false), QUICK_LOOK_HANDSHAKE_MS);
    replacementWaiters.set(requestId, { child, rendererId, previous, snapshot, opening, finish });
    const message: QuickLookWindowMessage = { type: "replace", rendererId, requestId };
    void ipc.windows.quickLookMessage(child, message).catch(() => finish(false));
  });
}

/** Opens or reuses the native Quick Look while preserving the current cell on refusal. */
export async function openQuickLookWindow(
  context: QuickLookWindowContext,
  isCurrent: () => boolean = () => true,
): Promise<QuickLookWindowOpenResult> {
  const canOpen = () => isCurrent() && sourceTableTab(context) !== null;
  if (!canOpen()) return "blocked";
  // Each workspace has one native child. A retry must not reuse a child already being abandoned.
  const abandoned = [...openingQuickLooks].filter((opening) => !opening.canOpen());
  if (abandoned.length > 0) {
    await Promise.all(abandoned.map((opening) => opening.nativeSettled));
    if (!canOpen()) return "blocked";
  }
  let settleNative!: () => void;
  const opening: OpeningQuickLook = {
    context,
    canOpen,
    nativeSettled: new Promise((resolve) => (settleNative = resolve)),
    closed: new Set<string>(),
    waitingForRestore: context.needsRestoreRefresh === true || restoreHoldsCell(context),
  };
  openingQuickLooks.add(opening);
  let nativeOpened = false;
  try {
    const id = crypto.randomUUID();
    const opened = await ipc.windows.openQuickLook(
      opening.waitingForRestore ? { ...context, editable: false } : context,
    );
    nativeOpened = true;
    if (opening.closed.has(opened.child)) return "blocked";
    if (!canOpen()) {
      if (!opened.reused && !contexts.has(opened.child))
        await ipc.windows.closeQuickLook(opened.child).catch(() => undefined);
      return "blocked";
    }
    settleNative();
    if (!opened.reused) {
      putSnapshot(
        opened.child,
        { id, context },
        opening.waitingForRestore || restoreHoldsCell(context),
      );
      sendContext(opened.child);
      return "opened";
    }
    if (
      replacingQuickLooks.has(opened.child) ||
      restoreHoldsCell(opening.context) ||
      heldQuickLook(opened.child)
    )
      return "blocked";
    replacingQuickLooks.add(opened.child);
    cancelRestoreRefresh(restoreRefreshes.get(opened.child));
    try {
      if (!(await waitForQuickLook(opened.child)) || !canOpen()) return "blocked";
      if (restoreHoldsCell(opening.context) || heldQuickLook(opened.child)) return "blocked";
      const replaced = await replaceQuickLook(
        opened.child,
        { id, context: opening.context },
        opening,
      );
      return replaced ? "opened" : "blocked";
    } finally {
      replacingQuickLooks.delete(opened.child);
      resumeRestoreRefresh(opened.child);
    }
  } catch (error) {
    console.warn("[quick-look] could not open the separate window", error);
    return nativeOpened || contexts.size > 0 || !canOpen() ? "blocked" : "unavailable";
  } finally {
    settleNative();
    openingQuickLooks.delete(opening);
  }
}

/** Reopening the same cell can itself stage an edit in the detached window. */
function snapshotAfterStaging(
  next: QuickLookSnapshot,
  previous: QuickLookSnapshot,
  current: QuickLookSnapshot | undefined,
): QuickLookSnapshot {
  if (!current || current.context === previous.context || current.id !== previous.id) return next;
  const { context } = next;
  const staged = current.context;
  const openingValue = context.rowCells[context.columnIndex];
  if (
    staged.tabId !== context.tabId ||
    staged.connectionId !== context.connectionId ||
    staged.database !== context.database ||
    staged.rowKey !== context.rowKey ||
    staged.rowShape !== context.rowShape ||
    staged.columnIndex !== context.columnIndex ||
    staged.column.name !== context.column.name ||
    !openingValue ||
    !valuesEqual(openingValue, context.value)
  )
    return next;

  // A newer owner edit or Undo can land before the child's acceptance gets here.
  const owner = useTableTabsStore
    .getState()
    .slices[context.tabId]?.staging.changes.get(context.rowKey);
  if (owner?.status === "deleted") return next;
  const original = rowContextOf(context.tabId)?.originals?.get(context.rowKey) ?? staged.original;
  const latest =
    stagedColumnValue(owner, context.columnIndex, context.column.name) ??
    original?.[context.columnIndex];
  if (!latest || !valuesEqual(latest, staged.value)) return next;

  const rowCells = [...context.rowCells];
  rowCells[context.columnIndex] = latest;
  return { ...next, context: { ...context, value: latest, rowCells } };
}

function sourceTableTab(context: QuickLookWindowContext) {
  // An in-place switch keeps its old tabs until the backend responds, then closes them.
  const connection = useConnectionsStore.getState().byId[context.connectionId];
  if (
    !connection ||
    connection.switchingDatabase ||
    connection.info.currentDatabase !== context.database
  )
    return null;
  const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === context.tabId);
  return isTableTab(tab) &&
    tab.connectionId === context.connectionId &&
    sameTable(tab.table, context.table)
    ? tab
    : null;
}

function hasOldGridOriginal(context: QuickLookWindowContext): boolean {
  const original = rowContextOf(context.tabId)?.originals?.get(context.rowKey)?.[
    context.columnIndex
  ];
  const current = useTableTabsStore
    .getState()
    .slices[context.tabId]?.staging.changes.get(context.rowKey);
  return (
    original !== undefined &&
    stagedColumnValue(current, context.columnIndex, context.column.name) === undefined &&
    !valuesEqual(original, context.value)
  );
}

function stage(
  context: QuickLookWindowContext,
  value: Value,
  verifiedOriginal?: Value[],
): QuickLookStageResult {
  if (!editableCell(context)) return { ok: false };
  if (blockWhileCommitting(context.connectionId)) return { ok: false };
  const tab = sourceTableTab(context);
  if (!tab) return { ok: false };
  const rowContext = rowContextOf(tab.id);
  const openedSignature = context.columns.map((column) => column.name).join("\u0000");
  if (
    !rowContext ||
    rowContext.signature !== openedSignature ||
    (rowContext.connectionId !== undefined && rowContext.connectionId !== context.connectionId)
  )
    return { ok: false };
  if (context.rowShape !== undefined && rowContext.shape !== context.rowShape)
    return { ok: false, cellChanged: true };
  const store = useTableTabsStore.getState();
  const current = store.ensure(tab.id);
  const firstEdit = pendingCount(current.staging) === 0;
  const firstIndexedEdit =
    rowContext.namedDocumentKeys && !stagingUsesColumnPositions(current.staging);
  const staleHistory =
    !firstIndexedEdit &&
    ((current.stagedOn !== null && current.stagedOn !== openedSignature) ||
      (current.stagedShape != null && current.stagedShape !== rowContext.shape));
  if (!firstEdit && staleHistory) return { ok: false };
  const change = current.staging.changes.get(context.rowKey);
  if (change?.status === "deleted") return { ok: false };
  const original =
    verifiedOriginal ??
    (recoveredContexts.has(context) ? context.original : null) ??
    rowContext.originals?.get(context.rowKey) ??
    context.original ??
    undefined;
  const currentValue =
    stagedColumnValue(change, context.columnIndex, context.column.name) ??
    original?.[context.columnIndex];
  // A transferred inline draft can reach the child before the workspace has staged it.
  const openingValue = context.rowCells[context.columnIndex] ?? context.value;
  if (
    currentValue &&
    !valuesEqual(currentValue, context.value) &&
    !valuesEqual(currentValue, openingValue)
  )
    return { ok: false, cellChanged: true };
  const input = staleHistory ? { ...current.staging, undo: [], redo: [] } : current.staging;
  const staging = setCell(
    input,
    context.rowKey,
    context.columnIndex,
    value,
    original,
    context.column.name,
  );
  if (staging === input) return { ok: false };
  if (context.backendKey) rememberRowKey(tab.id, context.rowKey, context.backendKey);
  store.update(tab.id, {
    staging,
    ...((firstEdit || firstIndexedEdit) && {
      stagedOn: openedSignature,
      stagedShape: rowContext.shape ?? null,
    }),
  });
  return { ok: useTableTabsStore.getState().slices[tab.id]?.staging === staging };
}

function openReferenced(context: QuickLookWindowContext, value: Value): void {
  const fk = context.column.fk;
  if (!fk || !sourceTableTab(context)) return;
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
  openReferencedTable(context.connectionId, table, filters);
}

/** Handles staging and draft guards for native Quick Look windows owned by this workspace. */
export function QuickLookWindowHost() {
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const draftReports = new Map<string, { revision: number; work: WindowWork | null }>();
    let notifyDrafts: (() => void) | undefined;
    const stopDrafts = registerWindowWork(
      () => [...draftReports.values()].flatMap(({ work }) => (work ? [work] : [])),
      (onChange) => {
        notifyDrafts = onChange;
        return () => {
          notifyDrafts = undefined;
        };
      },
    );
    const clearDirty = (child: string) => {
      const previous = draftReports.get(child);
      draftReports.delete(child);
      if (previous?.work) notifyDrafts?.();
    };
    const cancelReplacements = (child: string) => {
      for (const pending of replacementWaiters.values()) {
        if (pending.child === child) pending.finish(false);
      }
    };
    const cancelRestoreChecks = (child: string) => {
      for (const pending of restoreCheckWaiters.values()) {
        if (pending.child === child) pending.finish("unavailable");
      }
    };
    const resumeRestoreRefreshes = () => {
      for (const child of restoreRefreshes.keys()) resumeRestoreRefresh(child);
    };
    const stopRestores = useCommitStore.subscribe((state, previous) => {
      if (state.restoreHolds === previous.restoreHolds) return;
      for (const opening of openingQuickLooks) {
        if (restoreHoldsCell(opening.context)) opening.waitingForRestore = true;
      }
      resumeRestoreRefreshes();
    });
    const stopConnections = useConnectionsStore.subscribe((state, previous) => {
      if (state.byId !== previous.byId) resumeRestoreRefreshes();
    });
    const stopTabs = useTabsStore.subscribe((state, previous) => {
      if (state.tabs !== previous.tabs) resumeRestoreRefreshes();
    });
    void listenWindowEvent("quick-look:message", ({ child, message }) => {
      if (disposed || !message || typeof message !== "object" || !("type" in message)) return;
      const event = message as QuickLookWindowMessage;
      if (event.type === "destroyed") {
        for (const opening of openingQuickLooks) opening.closed.add(child);
        contexts.delete(child);
        unavailableRestoreCells.delete(child);
        forgetRestoreRefresh(child);
        renderers.delete(child);
        readyQuickLooks.delete(child);
        readyWaiters.get(child)?.forEach((finish) => finish(false));
        cancelReplacements(child);
        cancelRestoreChecks(child);
        clearDirty(child);
        return;
      }
      if (event.type === "context-request") {
        if (typeof event.rendererId !== "string" || !event.rendererId) return;
        const previous = renderers.get(child);
        if (previous?.retired.has(event.rendererId)) return;
        if (previous?.id !== event.rendererId) {
          const retired = previous?.retired ?? new Set<string>();
          if (previous) retired.add(previous.id);
          renderers.set(child, { id: event.rendererId, retired });
          readyQuickLooks.delete(child);
          cancelReplacements(child);
          cancelRestoreChecks(child);
          cancelRestoreRefresh(restoreRefreshes.get(child));
          clearDirty(child);
          const snapshot = contexts.get(child);
          if (snapshot && restoreHoldsCell(snapshot.context)) {
            // A reloaded renderer did not receive the old renderer's hold.
            putSnapshot(child, snapshot, true);
          }
        }
        sendContext(child);
        return;
      }
      const snapshot = contexts.get(child);
      const activeRenderer = renderers.get(child)?.id === event.rendererId;
      if (event.type === "stage") {
        const context =
          activeRenderer && snapshot?.id === event.contextId ? snapshot?.context : null;
        const reply = (result: QuickLookStageResult) => {
          const message: QuickLookWindowMessage = {
            type: "stage-result",
            rendererId: event.rendererId,
            requestId: event.requestId,
            ...result,
          };
          void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
        };
        if (!context) {
          reply({ ok: false });
          return;
        }
        const apply = (verifiedOriginal?: Value[]) => {
          const current = contexts.get(child);
          if (
            disposed ||
            current?.id !== event.contextId ||
            current.context !== context ||
            renderers.get(child)?.id !== event.rendererId
          ) {
            reply({ ok: false });
            return;
          }
          const result = stage(context, event.value, verifiedOriginal);
          if (result.ok) {
            const rowCells = [...context.rowCells];
            rowCells[context.columnIndex] = event.value;
            const updated = { ...context, value: event.value, rowCells };
            if (verifiedOriginal) updated.original = verifiedOriginal;
            if (recoveredContexts.has(context)) recoveredContexts.add(updated);
            contexts.set(child, { ...current, context: updated });
          }
          reply(result);
        };
        if (recoveredContexts.has(context) && hasOldGridOriginal(context)) {
          if (blockWhileCommitting(context.connectionId)) {
            reply({ ok: false });
            return;
          }
          const signal = AbortSignal.timeout(QUICK_LOOK_RESTORE_REFRESH_MS);
          void reloadQuickLookRestoreCell(context, signal).then(
            (fresh) => {
              if (signal.aborted || !fresh?.original || !valuesEqual(fresh.value, context.value)) {
                reply({ ok: false, cellChanged: true });
                return;
              }
              apply(fresh.original);
            },
            () => reply({ ok: false, cellChanged: true }),
          );
        } else apply();
        return;
      }
      if (!activeRenderer) return;
      if (event.type === "replace-result") {
        const pending = replacementWaiters.get(event.requestId);
        if (!pending || pending.child !== child || pending.rendererId !== event.rendererId) return;
        const ok =
          event.ok === true &&
          pending.previous.id === snapshot?.id &&
          pending.opening.canOpen() &&
          !heldQuickLook(child) &&
          !restoreHoldsCell(pending.snapshot.context);
        if (ok) {
          putSnapshot(
            child,
            snapshotAfterStaging(pending.snapshot, pending.previous, snapshot),
            pending.opening.waitingForRestore,
          );
          readyQuickLooks.delete(child);
          clearDirty(child);
          sendContext(child, event.requestId);
        }
        pending.finish(ok);
        return;
      }
      if (!snapshot || !("contextId" in event) || snapshot.id !== event.contextId) return;
      if (event.type === "restore-check-result") {
        const pending = restoreCheckWaiters.get(event.requestId);
        if (
          pending?.child === child &&
          pending.request.rendererId === event.rendererId &&
          pending.request.contextId === event.contextId &&
          pending.request.reservationId === event.reservationId &&
          (event.status === "clean" || event.status === "dirty" || event.status === "unavailable")
        ) {
          if (event.status === "clean" && !snapshot.waitingForRestore) {
            putSnapshot(child, snapshot, true);
            clearDirty(child);
          }
          pending.finish(event.status);
          resumeRestoreRefresh(child);
        }
        return;
      }
      if (event.type === "ready") {
        readyQuickLooks.add(child);
        // The page can move after the context is sent but before the child has mounted it.
        sendRowPosition(child, refreshRowPosition(child));
        readyWaiters.get(child)?.forEach((finish) => finish(true));
        if (unavailableRestoreCells.has(child))
          sendRestoreRefresh(child, event.rendererId, snapshot.id, null);
        else resumeRestoreRefresh(child);
        return;
      }
      if (event.type === "dirty") {
        const previous = draftReports.get(child);
        if (
          typeof event.dirty !== "boolean" ||
          !Number.isSafeInteger(event.revision) ||
          event.revision <= (previous?.revision ?? 0)
        )
          return;
        const { table, database, connectionId, column } = snapshot.context;
        const work =
          event.dirty && editableCell(snapshot.context)
            ? {
                id: `quick-look:${child}`,
                title: `Edit of ${column.name}`,
                count: 1,
                tableTarget: { table, database, connectionId },
              }
            : null;
        draftReports.set(child, { revision: event.revision, work });
        if (!!previous?.work !== !!work) notifyDrafts?.();
        return;
      }
      if (event.type === "open-referenced") openReferenced(snapshot.context, event.value);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
      stopDrafts();
      stopRestores();
      stopConnections();
      stopTabs();
      for (const pending of restoreRefreshes.values()) cancelRestoreRefresh(pending);
      for (const waiters of readyWaiters.values()) waiters.forEach((finish) => finish(false));
      for (const pending of replacementWaiters.values()) pending.finish(false);
      for (const pending of restoreCheckWaiters.values()) pending.finish("unavailable");
    };
  }, []);

  return null;
}
