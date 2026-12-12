import type { BrowsePage, RowKey, TableRef, Value } from "@/lib/ipc";

/**
 * What a table tab's staged rows were staged against: the page's columns and every fetched row's
 * backend key. Only the visible tab is mounted, while ⌘S commits the staged rows of EVERY tab
 * of the workspace: the tab records this whenever its page changes, and the workspace commit
 * builds the other tabs' requests from it.
 */
export interface RowContext {
  /** The session that supplied this page. */
  connectionId?: string;
  table: TableRef;
  columns: BrowsePage["columns"];
  /** The page's column names joined like the slice's `stagedOn`. */
  signature: string;
  /** The columns and row identity the backend uses to write the same data. */
  shape?: string;
  identity: BrowsePage["identity"];
  /** MongoDB edits can use exact field names and collection-local `_id` keys. */
  namedDocumentKeys?: boolean;
  /** Grid row key → backend row key (by PK, SQLite rowid, or every original column). */
  keys: ReadonlyMap<string, RowKey>;
  /** Most recently loaded base values, in source column order. */
  originals?: ReadonlyMap<string, Value[]>;
}

export function rowShape(page: BrowsePage): string {
  return JSON.stringify([
    page.identity,
    page.pkColumns,
    page.columns.map((column) => [
      column.name,
      column.dataType,
      column.kind,
      column.baseType,
      column.arrayElemType,
      column.nullable,
      column.isGenerated,
      column.isAutoIncrement,
      column.isUnsigned,
      column.collation,
      column.enumValues,
    ]),
  ]);
}

const contexts = new Map<string, RowContext>();
const contextListeners = new Set<() => void>();
let contextRevision = 0;

export function subscribeRowContexts(listener: () => void): () => void {
  contextListeners.add(listener);
  return () => contextListeners.delete(listener);
}

export function rowContextRevision(): number {
  return contextRevision;
}

export function setRowContext(
  tabId: string,
  ctx: RowContext,
  retainKeys: ReadonlySet<string> = new Set<string>(),
): void {
  const previous = contexts.get(tabId);
  const sameTable =
    previous?.table.name === ctx.table.name &&
    (previous?.table.schema ?? "") === (ctx.table.schema ?? "");
  const sameShape =
    sameTable &&
    previous?.signature === ctx.signature &&
    (previous.shape === undefined || ctx.shape === undefined || previous.shape === ctx.shape);
  const sameKeyedCollection =
    sameTable &&
    ctx.namedDocumentKeys &&
    previous?.namedDocumentKeys &&
    previous.connectionId === ctx.connectionId;
  if (previous && (sameShape || sameKeyedCollection) && retainKeys.size > 0) {
    const keys = new Map([...previous.keys].filter(([rowKey]) => retainKeys.has(rowKey)));
    for (const [rowKey, key] of ctx.keys) keys.set(rowKey, key);
    const originals =
      sameShape && previous.originals && ctx.originals
        ? new Map([
            ...Array.from(previous.originals).filter(([rowKey]) => retainKeys.has(rowKey)),
            ...ctx.originals,
          ])
        : ctx.originals;
    ctx = { ...ctx, keys, ...(originals && { originals }) };
  }
  contexts.set(tabId, ctx);
  if (!sameShape || previous?.connectionId !== ctx.connectionId) {
    contextRevision++;
    for (const listener of contextListeners) listener();
  }
}

/** Keeps the backend identity of a row staged from a native editor after paging moves on. */
export function rememberRowKey(tabId: string, rowKey: string, key: RowKey): void {
  const current = contexts.get(tabId);
  if (!current) return;
  const keys = new Map(current.keys);
  keys.set(rowKey, key);
  contexts.set(tabId, { ...current, keys });
}

export function rowContextOf(tabId: string): RowContext | undefined {
  return contexts.get(tabId);
}

/** Forgets the contexts of tabs that are gone (`keep`: the tab ids still around). */
export function retainRowContexts(keep: ReadonlySet<string>): void {
  for (const id of [...contexts.keys()]) if (!keep.has(id)) contexts.delete(id);
}

/** Test helper. */
export function resetRowContexts(): void {
  contexts.clear();
}
