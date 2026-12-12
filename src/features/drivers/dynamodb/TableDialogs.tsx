import { QuietStatus } from "@/components/QuietLoading";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toIpcError, type BrowsePage, type TableRef } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { displayValue } from "@/lib/values";
import { tableFacts, type IndexChoice, type TableInfo } from "./info";

/** The table info panel and the index browser, opened from a table's menu (`dialogs.ts`). */

/** A session call that only reads (`ObjectMenuContext.read`). */
export type ReadCall = <T = unknown>(method: string, args?: unknown) => Promise<T>;

function useOpen(close: () => void) {
  const [open, setOpen] = useState(true);
  const onOpenChange = (o: boolean) => {
    if (o) return;
    setOpen(false);
    close();
  };
  return { open, onOpenChange };
}

/** `tableInfo`'s facts of a table. */
export function TableInfoDialog({
  table,
  info,
  close,
}: {
  table: string;
  info: TableInfo;
  close: () => void;
}) {
  const { open, onOpenChange } = useOpen(close);
  const facts = tableFacts(info);
  const nativeSpec: NativePromptSpec = {
    title: table,
    message: "DynamoDB refreshes the item count and size about every six hours.",
    details: [
      {
        label: "Table information",
        text: facts.map(([label, value]) => `${label}: ${value}`).join("\n"),
      },
    ],
    buttons: [{ id: "close", label: "Close" }],
    defaultButtonId: "close",
    width: 540,
    height: 480,
  };
  return (
    <NativePromptGate
      requestId={open ? `dynamodb-table-info:${table}` : null}
      spec={nativeSpec}
      onResult={() => onOpenChange(false)}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[34rem]">
          <DialogHeader>
            <DialogTitle className="text-sm">{table}</DialogTitle>
            <DialogDescription className="text-xs">
              DynamoDB refreshes the item count and size about every six hours.
            </DialogDescription>
          </DialogHeader>
          <dl
            className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs"
            data-testid="dynamo-table-info"
          >
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-mono break-all">{value}</dd>
              </div>
            ))}
          </dl>
          <DialogFooter>
            <Button size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Items of an index page shown at once. */
const PAGE = 50;

type PageResult = { state: "done"; page: BrowsePage } | { state: "failed"; message: string };

/**
 * Pages of a secondary index (`browseIndex`), with its cursor to the next page and the earlier
 * pages' cursors to go back: an index's items are read only (the grid edits the table's).
 */
export function IndexBrowserDialog({
  read,
  table,
  indexes,
  close,
}: {
  read: ReadCall;
  table: TableRef;
  indexes: readonly IndexChoice[];
  close: () => void;
}) {
  const { open, onOpenChange } = useOpen(close);
  /** The cursors of the pages shown so far: null starts the first. */
  const [navigation, setNavigation] = useState<{ index: string; cursors: (string | null)[] }>({
    index: indexes[0]?.name ?? "",
    cursors: [null],
  });
  const { index, cursors } = navigation;
  const cursor = cursors[cursors.length - 1] ?? null;

  const load = useCallback(async () => {
    const request = {
      table,
      columns: null,
      filter: null,
      sort: [],
      limit: PAGE,
      offset: 0,
      cursor,
    };
    return read<BrowsePage>("browseIndex", { table: table.name, index, request });
  }, [read, table, index, cursor]);
  const [loaded, setLoaded] = useState<{ load: typeof load; result: PageResult } | null>(null);
  // A different index or cursor starts in the loading state even before its effect runs.
  const page = loaded?.load === load ? loaded.result : ({ state: "loading" } as const);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void load().then(
      (page) => {
        if (current) setLoaded({ load, result: { state: "done", page } });
      },
      (error) => {
        if (current)
          setLoaded({ load, result: { state: "failed", message: toIpcError(error).message } });
      },
    );
    return () => {
      current = false;
    };
  }, [load, open]);

  const chosen = indexes.find((i) => i.name === index);
  const next = page.state === "done" ? (page.page.nextCursor ?? null) : null;
  const canPrevious = cursors.length > 1 && page.state !== "loading";
  const selectIndex = (value: string) =>
    setNavigation((current) =>
      current.index === value ? current : { index: value, cursors: [null] },
    );
  const turnPage = (direction: "previous" | "next") => {
    let pageCursors: (string | null)[];
    if (direction === "previous" && canPrevious) pageCursors = cursors.slice(0, -1);
    else if (direction === "next" && next !== null) pageCursors = [...cursors, next];
    else return;
    setNavigation((current) =>
      current === navigation ? { index, cursors: pageCursors } : current,
    );
  };
  const pageText =
    page.state === "done"
      ? [
          page.page.columns.map((column) => column.name).join("\t"),
          ...page.page.rows.map((row) =>
            row.map((value) => displayValue(value, true).text).join("\t"),
          ),
        ].join("\n") || "No items"
      : page.state === "failed"
        ? page.message
        : "Loading index items…";
  const nativeSpec: NativePromptSpec = {
    title: `Browse an Index of ${table.name}`,
    message: chosen
      ? `${chosen.global ? "Global" : "Local"} index on ${chosen.keys.join(", ")}. Index items are read only.`
      : "Read-only index items.",
    fields: [
      {
        id: "index",
        label: "Index",
        type: "select",
        value: index,
        options: indexes.map((item) => ({ value: item.name, label: item.name })),
      },
    ],
    details: [
      {
        label: page.state === "done" ? `Page ${cursors.length}` : "Index items",
        text: pageText,
        copy: page.state === "done",
      },
    ],
    defaultButtonId: "close",
    buttons: [
      {
        id: "previous",
        label: "Previous",
        variant: "outline",
        disabled: !canPrevious,
        stayOpen: true,
      },
      {
        id: "next",
        label: "Next",
        variant: "outline",
        disabled: next === null,
        stayOpen: true,
      },
      { id: "close", label: "Close" },
    ],
    width: 920,
    height: 680,
    minWidth: 680,
    minHeight: 460,
    resizable: true,
  };
  return (
    <NativePromptGate
      requestId={open ? `dynamodb-index-browser:${table.name}` : null}
      spec={nativeSpec}
      onValuesChange={(values) => {
        if (typeof values.index === "string") selectIndex(values.index);
      }}
      onAction={(buttonId, values) => {
        if (values.index !== index) return;
        if (buttonId === "previous" || buttonId === "next") turnPage(buttonId);
      }}
      onResult={() => onOpenChange(false)}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]">
          <DialogHeader>
            <DialogTitle className="text-sm">Browse an Index of {table.name}</DialogTitle>
            <DialogDescription className="text-xs">
              {chosen
                ? `${chosen.global ? "Global" : "Local"} index on ${chosen.keys.join(", ")}: its items are read only here.`
                : "Read only."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Select value={index} onValueChange={selectIndex}>
              <SelectTrigger size="sm" className="w-64 text-xs" aria-label="Index">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {indexes.map((i) => (
                  <SelectItem key={i.name} value={i.name} className="text-xs">
                    {i.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span
              className={cn(
                "text-xs tabular-nums",
                page.state === "failed" ? "text-error" : "text-muted-foreground",
              )}
              role="status"
            >
              {page.state === "loading" ? (
                <QuietStatus />
              ) : page.state === "failed" ? (
                page.message
              ) : (
                `Page ${cursors.length}: ${page.page.rows.length} item${page.page.rows.length === 1 ? "" : "s"}`
              )}
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-md border">
            {page.state === "done" && (
              <table className="w-full text-xs" data-testid="dynamo-index-page">
                <thead className="bg-surface-2/95 sticky top-0">
                  <tr>
                    {page.page.columns.map((c) => (
                      <th
                        key={c.name}
                        className="text-muted-foreground h-7 px-2 text-left font-medium whitespace-nowrap"
                      >
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {page.page.rows.length === 0 && (
                    <tr>
                      <td
                        colSpan={Math.max(page.page.columns.length, 1)}
                        className="text-muted-foreground py-6 text-center text-xs"
                      >
                        No items
                      </td>
                    </tr>
                  )}
                  {page.page.rows.map((row, r) => (
                    <tr key={r} className="hover:bg-row-hover border-t">
                      {row.map((v, c) => (
                        <td key={c} className="h-7 max-w-64 truncate px-2 font-mono">
                          {displayValue(v, true).text}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <DialogFooter className="sm:justify-between">
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!canPrevious}
                onClick={() => turnPage("previous")}
              >
                Previous
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={next === null}
                onClick={() => turnPage("next")}
              >
                Next
              </Button>
            </div>
            <Button size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
