import { QuietStatus } from "@/components/QuietLoading";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, LayoutList, RefreshCw } from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { TableIcon } from "@/components/TypeIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { blockWhileChangingEncoding } from "@/features/connections/sessionChange";
import { sessionKind } from "@/features/drivers/catalog";
import { NotAvailable } from "@/features/drivers/NotAvailable";
import { READ_ONLY_MESSAGE } from "@/features/safety/guard";
import { invalidateSchema } from "@/features/structure/invalidate";
import { registerToolTab, type ToolTabProps } from "@/features/tabs/toolTabs";
import { KIND_LABEL } from "@/features/structure/tableActions";
import { connectionDialect } from "@/lib/caps";
import { formatCount } from "@/lib/format/time";
import type { Dialect, OverviewItem } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { sameConnectionTarget, useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { guardedApply } from "./apply";
import {
  commentEditable,
  DEFAULT_OVERVIEW_SORT,
  formatBytes,
  nextSort,
  overviewColumns,
  sortOverview,
  type OverviewColumnDef,
  type OverviewSort,
} from "./overview";
import { useOverview } from "./queries";
import { compileSearch } from "./search";
import { OVERVIEW_TOOL, overviewParams, overviewTitle, type OverviewParams } from "./store";

/** The sort survives closing and reopening (and refreshing) the overview. */
let lastSort: OverviewSort = DEFAULT_OVERVIEW_SORT;
// The tab retains its params while a table is active, so its filter can follow it back into view.
const overviewFilters = new WeakMap<OverviewParams, string>();

function cellText(item: OverviewItem, col: OverviewColumnDef): string {
  switch (col.id) {
    case "kind":
      return KIND_LABEL[item.kind];
    case "estimatedRows":
      return formatCount(item.estimatedRows);
    case "totalSize":
    case "dataSize":
    case "indexSize":
      return formatBytes(item[col.id]);
    default:
      return item[col.id] ?? "";
  }
}

function CommentCell({
  item,
  editable,
  onSave,
}: {
  item: OverviewItem;
  editable: boolean;
  onSave: (comment: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const done = useRef(false);
  const commit = async () => {
    if (draft === null || done.current) return;
    // Enter and the blur that follows share one attempt.
    done.current = true;
    if (draft === (item.comment ?? "")) {
      setDraft(null);
      return;
    }
    setSaving(true);
    const ok = await onSave(draft);
    setSaving(false);
    if (ok) setDraft(null);
    else done.current = false;
  };
  if (!editable) return <span className="text-muted-foreground truncate">{item.comment}</span>;
  if (draft === null)
    return (
      <button
        type="button"
        aria-label={`Edit comment of ${item.name}`}
        title="Click to edit the comment"
        onClick={() => {
          done.current = false;
          setDraft(item.comment ?? "");
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className="hover:bg-accent focus-visible:ring-ring block w-full truncate rounded-sm px-1 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset"
      >
        {item.comment || <span className="text-null italic">—</span>}
      </button>
    );
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (done.current || e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      done.current = true;
      setDraft(null);
    }
  };
  return (
    <div className="flex items-center gap-1">
      <Input
        autoFocus
        aria-label={`Comment of ${item.name}`}
        value={draft}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => void commit()}
        onDoubleClick={(e) => e.stopPropagation()}
        className="h-6 rounded-md px-1 text-xs md:text-xs"
      />
    </div>
  );
}

/**
 * Item Overview (spec §11.2): every table and view of a schema with its statistics, sortable by
 * any column. The comment is editable. Enter or double-click opens the item. The body of the
 * overview tab (and of the dialog kept for callers that still show one).
 */
export function ItemOverviewView({
  connectionId,
  dialect,
  params,
  onOpened,
}: {
  connectionId: string;
  dialect: Dialect;
  params: OverviewParams;
  /** After a double-click opened an item (the dialog closes). */
  onOpened?: () => void;
}) {
  const qc = useQueryClient();
  const { schema } = params;
  const overview = useOverview(connectionId, schema);
  const [source] = useState(() => useConnectionsStore.getState().byId[connectionId]);
  const readOnly = useConnectionsStore((s) => s.byId[connectionId]?.info.readOnly ?? true);
  const [sort, setSortState] = useState<OverviewSort>(lastSort);
  const [filter, setFilter] = useState(() => overviewFilters.get(params) ?? "");
  const columns = overviewColumns(dialect);
  const rows = useMemo(() => {
    const matches = compileSearch(filter);
    return sortOverview(
      (overview.data ?? []).filter((i) => matches(i.name)),
      sort,
    );
  }, [overview.data, filter, sort]);

  const setSort = (s: OverviewSort) => {
    lastSort = s;
    setSortState(s);
  };

  const open = (item: OverviewItem) => {
    const tab = useTabsStore
      .getState()
      .navigateTable(connectionId, { schema: item.schema, name: item.name }, "table");
    if (!tab) return;
    useUiStore.getState().setView("workspace");
    onOpened?.();
  };

  const saveComment = async (item: OverviewItem, comment: string): Promise<boolean> => {
    if (blockWhileChangingEncoding(connectionId)) return false;
    const current = useConnectionsStore.getState().byId[connectionId];
    if (current?.info.readOnly) {
      toast.error(READ_ONLY_MESSAGE, {
        description: "Turn off Read-only in Edit Connection… to change the comment.",
      });
      return false;
    }
    // A writable session can use the opening table only while it still matches the same target.
    const editSource =
      source && !source.switchingDatabase && sameConnectionTarget(source, current)
        ? current
        : source;
    const outcome = await guardedApply(
      qc,
      connectionId,
      {
        op: "setComment",
        target: { table: { schema: item.schema, name: item.name }, kind: item.kind },
        comment: comment.trim() === "" ? null : comment,
      },
      editSource,
    );
    if (outcome.status === "cancelled") return false;
    if (outcome.status === "failed") {
      toast.error(`Could not change the comment of ${item.name}`, {
        description: outcome.error.message,
      });
      return false;
    }
    invalidateSchema(qc, connectionId, { schema: item.schema, name: item.name });
    return true;
  };

  const summary = (
    <>
      <span className="font-mono">{schema}</span> ·{" "}
      {overview.data ? `${overview.data.length} items` : ""}
    </>
  );
  return (
    <div data-slot="item-overview" className="flex h-full min-h-0 flex-1 flex-col gap-3 p-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">Item Overview</h2>
          <p className="text-muted-foreground text-xs">{summary}</p>
        </div>
        <Input
          aria-label="Filter items"
          placeholder="Filter"
          value={filter}
          onChange={(e) => {
            const next = e.target.value;
            overviewFilters.set(params, next);
            setFilter(next);
          }}
          className="h-7 w-48 rounded-md text-xs md:text-xs"
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Refresh"
          title="Refresh"
          onClick={() => void overview.refetch()}
          disabled={overview.isFetching}
        >
          <RefreshCw />
        </Button>
      </div>
      <div className="border-border min-h-0 flex-1 overflow-auto rounded-md border">
        {overview.isError ? (
          <p role="alert" className="text-error p-3 text-xs">
            {overview.error.message}
          </p>
        ) : (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="text-muted-foreground [&>th]:bg-surface-2 h-7 text-left text-xs [&>th]:sticky [&>th]:top-0 [&>th]:z-10 [&>th]:shadow-[inset_0_-1px_0_var(--color-border)]">
                {columns.map((c) => {
                  const active = sort.column === c.id;
                  return (
                    <th
                      key={c.id}
                      aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}
                      className={cn(
                        "px-0 font-medium whitespace-nowrap",
                        c.numeric && "text-right",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => setSort(nextSort(sort, c))}
                        className={cn(
                          "hover:text-foreground focus-visible:ring-ring flex w-full items-center gap-1 px-2 py-1 font-mono transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset",
                          c.numeric && "justify-end",
                          active && "text-foreground",
                        )}
                      >
                        {c.label}
                        {active &&
                          (sort.desc ? (
                            <ArrowDown aria-hidden className="size-3" />
                          ) : (
                            <ArrowUp aria-hidden className="size-3" />
                          ))}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr
                  key={`${item.schema ?? ""}.${item.name}`}
                  tabIndex={0}
                  aria-keyshortcuts="Enter"
                  onDoubleClick={() => open(item)}
                  onKeyDown={(e) => {
                    if (
                      e.target !== e.currentTarget ||
                      e.key !== "Enter" ||
                      e.repeat ||
                      e.nativeEvent.isComposing ||
                      e.altKey ||
                      e.ctrlKey ||
                      e.metaKey ||
                      e.shiftKey
                    )
                      return;
                    e.preventDefault();
                    open(item);
                  }}
                  className="border-gridline hover:bg-row-hover focus-visible:outline-ring h-7 border-b focus-visible:outline-2 focus-visible:-outline-offset-2"
                >
                  {columns.map((c) => (
                    <td
                      key={c.id}
                      className={cn(
                        "max-w-[28rem] px-2 whitespace-nowrap",
                        c.numeric && "text-right font-mono tabular-nums",
                        c.id === "comment" && "min-w-48 px-1",
                      )}
                    >
                      {c.id === "name" ? (
                        <span className="flex items-center gap-1.5">
                          <TableIcon kind={item.kind} />
                          <span className="truncate">{item.name}</span>
                        </span>
                      ) : c.id === "comment" ? (
                        <CommentCell
                          item={item}
                          editable={!readOnly && commentEditable(dialect, item)}
                          onSave={(comment) => saveComment(item, comment)}
                        />
                      ) : (
                        <span className="block truncate">{cellText(item, c)}</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
              {overview.isPending && (
                <tr>
                  <td colSpan={columns.length} className="p-3">
                    <QuietStatus />
                  </td>
                </tr>
              )}
              {overview.data && rows.length === 0 && (
                <tr>
                  <td
                    colSpan={columns.length}
                    className="text-muted-foreground py-6 text-center text-xs"
                  >
                    {filter ? "No items match the filter" : "No tables or views"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        Estimates come from the server's statistics. Press Enter on a row or double-click it to open
        the item.
      </p>
    </div>
  );
}

/** The Item Overview tab (tool "overview"): the schema's items, on the tab's connection. */
export function ItemOverviewTab({ tab, params }: ToolTabProps<OverviewParams>) {
  const info = useConnectionsStore((s) => s.byId[tab.connectionId]?.info);
  if (!info) return null;
  // Its operations generate a core dialect's SQL: the session's (none for a Redshift session).
  const dialect = connectionDialect(info);
  if (!dialect) return <NotAvailable kind={sessionKind(info)} what="Item Overview" />;
  return (
    <ItemOverviewView
      key={tab.id}
      connectionId={tab.connectionId}
      dialect={dialect}
      params={params}
    />
  );
}

registerToolTab<OverviewParams>(OVERVIEW_TOOL, {
  component: ItemOverviewTab,
  icon: LayoutList,
  title: overviewTitle,
  persist: true,
  restore: overviewParams,
});
