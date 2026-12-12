import { Copy, Download } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ValueKindIcon } from "@/components/TypeIcon";
import { Button } from "@/components/ui/button";
import { jsonError } from "@/features/datagrid/editors/json";
import { Seg, Toggle } from "@/features/datagrid/quicklook/controls";
import { readSortKeys, writeSortKeys } from "@/features/datagrid/quicklook/jsonPrefs";
import { sortJsonKeys } from "@/features/datagrid/quicklook/jsonTree";
import { ipc, isCancelled, type Value } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { decodeBytesText, formatBytes, valuesEqual } from "@/lib/values";
import type { InspectedCell } from "@/stores/inspector";
import { useTableTabsStore } from "@/stores/tableTabs";
import { copy } from "./copy";
import { copyText, textStats, viewText } from "./fields";
import { base64Head, hexDump } from "./hex";

const HEX_PREVIEW = 4096;

type FullValue =
  { status: "loading" } | { status: "done"; value: Value } | { status: "error"; error: string };

/**
 * The Cell view: one cell's full value (re-indented JSON, optionally with its keys sorted; a hex
 * dump or the text of a blob that is text; full blob load).
 */
export function CellView({ cell }: { cell: InspectedCell }) {
  const { column, value, fetch, owner } = cell;
  const browseRevision = useTableTabsStore((state) =>
    owner?.kind === "table" ? state.slices[owner.tabId]?.page?.browseRevision : undefined,
  );
  const fetchId =
    fetch && value.t === "bytes" && value.v.truncated
      ? JSON.stringify([
          fetch.connectionId,
          fetch.databaseTarget,
          fetch.table,
          fetch.key,
          fetch.column,
          browseRevision,
        ])
      : null;
  const [source, setSource] = useState({ fetchId, preview: value });
  const [full, setFull] = useState<FullValue | null>(null);
  // A refresh or staged edit can change the preview without changing the cell's identity.
  if (
    source.fetchId !== fetchId ||
    (fetchId !== null && source.preview !== value && !valuesEqual(source.preview, value))
  ) {
    setSource({ fetchId, preview: value });
    setFull(null);
  }
  const shown = full?.status === "done" ? full.value : value;
  const truncatedBlob = shown.t === "bytes" && shown.v.truncated;
  const stats = textStats(shown);
  // "Sort keys" (display only, remembered): the JSON's object entries in key order.
  const [sortKeys, setSortKeys] = useState(() => readSortKeys("cell"));
  const sortable = shown.t === "json" && jsonError(shown.v) === null;

  const loading = useRef<AbortController | null>(null);
  const abortLoad = useCallback(() => {
    const load = loading.current;
    loading.current = null;
    load?.abort();
  }, []);
  useLayoutEffect(() => abortLoad, [source, abortLoad]);
  const cancelLoad = () => {
    abortLoad();
    setFull(null);
  };

  const loadFull = async () => {
    if (!fetch || !fetchId) return;
    abortLoad();
    const load = new AbortController();
    loading.current = load;
    setFull({ status: "loading" });
    try {
      const v = await ipc.browse.cell(fetch.connectionId, fetch.table, fetch.key, fetch.column, {
        signal: load.signal,
        ...(fetch.databaseTarget ? { databaseTarget: fetch.databaseTarget } : {}),
      });
      if (loading.current !== load) return;
      // Never present a preview as the full value (Copy would silently copy only part of it).
      if (v.t === "bytes" && v.v.truncated) {
        setFull({
          status: "error",
          error: "Only a preview of this value could be loaded. Export it to get all of it.",
        });
        return;
      }
      setFull({ status: "done", value: v });
    } catch (e) {
      if (loading.current !== load) return;
      setFull(isCancelled(e) ? null : { status: "error", error: (e as Error).message });
    } finally {
      if (loading.current === load) loading.current = null;
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-border flex h-8 shrink-0 items-center gap-2 border-b px-3 font-mono text-xs">
        <ValueKindIcon kind={column.kind} />
        <span className="truncate text-[12px] font-medium">{column.name}</span>
        <span className="flex-1" />
        <span className="text-muted-foreground shrink-0 font-sans tabular-nums">
          Row {cell.rowIndex + 1}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Copy value"
          title={
            truncatedBlob
              ? "Only a preview is loaded"
              : shown.t === "bytes"
                ? "Copy as base64"
                : "Copy value"
          }
          disabled={truncatedBlob}
          className="text-muted-foreground hover:bg-accent hover:text-foreground dark:hover:bg-accent"
          onClick={() => {
            if (!truncatedBlob) copy(copyText(shown));
          }}
        >
          <Copy />
        </Button>
      </div>
      <div className="border-border text-muted-foreground flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1 text-xs">
        <span className="font-mono">{column.dataType}</span>
        {stats && <span>· {stats}</span>}
        {sortable && (
          <Toggle
            pressed={sortKeys}
            onChange={(next) => {
              setSortKeys(next);
              writeSortKeys("cell", next);
            }}
            title="List the keys of every object in order (display only)"
          >
            Sort Keys
          </Toggle>
        )}
        {shown.t === "bytes" && (
          <span>
            · {formatBytes(shown.v.len)}
            {shown.v.truncated && " (preview)"}
          </span>
        )}
        {fetchId && full?.status !== "done" && (
          <Button
            variant="outline"
            size="xs"
            className="ml-auto"
            disabled={full?.status === "loading"}
            onClick={() => void loadFull()}
          >
            <Download />
            Load Full Value
          </Button>
        )}
        {full?.status === "loading" && (
          <Button variant="ghost" size="xs" onClick={cancelLoad}>
            Cancel
          </Button>
        )}
      </div>
      {full?.status === "error" && (
        <div className="text-error border-border selectable shrink-0 border-b px-3 py-1.5 text-xs">
          {full.error}
        </div>
      )}
      {shown.t === "bytes" ? (
        <BytesView value={shown} />
      ) : (
        <pre
          className={cn(
            "selectable bg-surface min-h-0 flex-1 overflow-auto p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap",
            (shown.t === "null" || shown.t === "default") && "text-null italic",
          )}
        >
          {sortable && sortKeys ? sortJsonKeys(viewText(shown)) : viewText(shown)}
        </pre>
      )}
    </div>
  );
}

function BytesView({ value }: { value: Extract<Value, { t: "bytes" }> }) {
  const { base64, len, truncated } = value.v;
  const previewRef = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (!truncated || !preview) return;
    const doc = preview.ownerDocument;
    // A native Copy command may target the focused element rather than the selected text.
    const preventPreviewCopy = (event: ClipboardEvent) => {
      if (event.target instanceof Node && preview.contains(event.target)) {
        event.preventDefault();
        return;
      }
      const selection = doc.getSelection();
      if (!selection || selection.isCollapsed) return;
      for (let i = 0; i < selection.rangeCount; i++) {
        if (!selection.getRangeAt(i).intersectsNode(preview)) continue;
        event.preventDefault();
        break;
      }
    };
    doc.addEventListener("copy", preventPreviewCopy, true);
    return () => doc.removeEventListener("copy", preventPreviewCopy, true);
  }, [truncated]);
  const dump = useMemo(() => {
    try {
      return hexDump(base64Head(base64, HEX_PREVIEW));
    } catch {
      return null;
    }
  }, [base64]);
  // A blob that is text can be read as text (the default); anything else only as hex.
  const text = useMemo(() => decodeBytesText(base64, HEX_PREVIEW, truncated), [base64, truncated]);
  const [pick, setPick] = useState<"hex" | "text" | null>(null);
  const view =
    pick === "text" && text === null ? "hex" : (pick ?? (text !== null ? "text" : "hex"));
  const shownBytes = Math.min(HEX_PREVIEW, len);
  return (
    <div className="bg-surface flex min-h-0 flex-1 flex-col">
      {text !== null && (
        <div className="border-border flex shrink-0 items-center border-b px-3 py-1">
          <Seg
            label="Binary view"
            value={view}
            options={[
              { value: "hex", label: "Hex" },
              { value: "text", label: "Text" },
            ]}
            onChange={setPick}
          />
        </div>
      )}
      <pre
        ref={previewRef}
        data-testid={view === "text" ? "cell-view-text" : "cell-view-hex"}
        onContextMenu={truncated ? (event) => event.preventDefault() : undefined}
        className={cn(
          "min-h-0 flex-1 overflow-auto p-3 font-mono",
          truncated ? "select-none" : "selectable",
          view === "text"
            ? "text-xs leading-5 break-words whitespace-pre-wrap"
            : "text-xs leading-4 whitespace-pre",
        )}
      >
        {view === "text" ? text : (dump ?? `base64: ${base64.slice(0, 2000)}`)}
      </pre>
      {len > shownBytes && (
        <div className="border-border text-muted-foreground border-t px-3 py-1 text-xs tabular-nums">
          Showing the first {formatBytes(shownBytes)} of {formatBytes(len)}
        </div>
      )}
    </div>
  );
}
