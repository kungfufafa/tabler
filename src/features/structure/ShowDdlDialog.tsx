import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { useQuery } from "@tanstack/react-query";
import { Copy, SquareTerminal } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { openSqlInNewQueryTab } from "@/features/editor/openSql";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { ipc, type Dialect, type TableRef } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { ddlKey } from "./invalidate";
import { SqlBlock } from "./SqlBlock";

function activeDdlContext(connectionId: string) {
  const { activeId, byId } = useConnectionsStore.getState();
  const connection = byId[connectionId];
  return [
    useTabsStore.getState().activeId,
    useUiStore.getState().view,
    activeId,
    connection?.info.profileId,
    connection?.info.currentDatabase,
    connection?.switchingDatabase,
  ] as const;
}

/** Read-only CREATE statement of a table / view, to copy or open in a new SQL editor tab. */
export function ShowDdlDialog({
  open,
  onOpenChange,
  connectionId,
  table,
  dialect,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  table: TableRef;
  /** Highlights the statement; null: another engine's (plain, opened in its own editor). */
  dialect: Dialect | null;
  returnFocus?: () => void;
}) {
  const ddl = useQuery({
    queryKey: ddlKey(connectionId, table),
    queryFn: () => ipc.ddl.tableDdl(connectionId, table),
    enabled: open,
    staleTime: 0,
  });
  const loading = ddl.isPending || ddl.fetchStatus !== "idle";
  const statement = !loading && ddl.isSuccess ? ddl.data : null;
  const canRetry = ddl.isError && !loading;
  const retry = () => {
    if (canRetry) void ddl.refetch({ cancelRefetch: false });
  };
  const copy = () => {
    if (!statement) return;
    void navigator.clipboard?.writeText(statement).then(
      () => toast.success("DDL copied"),
      () => toast.error("Could not copy"),
    );
  };
  // The new query tab takes focus: closing must not hand it back to the structure view.
  const openedSql = useRef(false);
  const requestId = open ? `show-ddl:${connectionId}:${table.schema ?? ""}:${table.name}` : null;
  const focusOrigin = useRef<{
    control: Element | null;
    context: ReturnType<typeof activeDdlContext>;
  } | null>(null);
  useLayoutEffect(() => {
    if (!requestId) return;
    openedSql.current = false;
    focusOrigin.current = {
      control: document.activeElement,
      context: activeDdlContext(connectionId),
    };
    return () => {
      focusOrigin.current = null;
    };
  }, [connectionId, requestId]);
  const openInEditor = () => {
    if (!statement) return;
    openedSql.current = true;
    onOpenChange(false);
    openSqlInNewQueryTab(connectionId, statement, dialect, `${table.name}.sql`);
  };
  const closeNative = () => {
    const origin = focusOrigin.current;
    onOpenChange(false);
    if (!origin || !returnFocus || openedSql.current) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== origin.control) return;
    if (activeDdlContext(connectionId).some((value, index) => value !== origin.context[index]))
      return;
    returnFocus();
  };
  return (
    <NativePromptGate
      requestId={requestId}
      spec={
        open
          ? {
              title: `${table.schema ? `${table.schema}.` : ""}${table.name}`,
              message: loading
                ? "Loading the CREATE statement…"
                : ddl.isError
                  ? ddl.error.message
                  : "CREATE statement, as the database describes it now.",
              details: statement
                ? [{ label: "CREATE statement", text: statement, copy: true }]
                : undefined,
              defaultButtonId: "done",
              buttons: [
                {
                  id: "open-sql",
                  label: "Open in SQL Editor",
                  disabled: !statement,
                  stayOpen: true,
                },
                ...(canRetry ? [{ id: "retry", label: "Retry", stayOpen: true }] : []),
                { id: "done", label: "Done" },
              ],
              width: 840,
              height: 640,
            }
          : null
      }
      onAction={(button) => {
        if (button === "open-sql") openInEditor();
        if (button === "retry") retry();
      }}
      onResult={closeNative}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col gap-0 p-0 sm:max-w-[min(56rem,calc(100%-2rem))]"
          onCloseAutoFocus={(e) => {
            if (openedSql.current) {
              openedSql.current = false;
              e.preventDefault();
              return;
            }
            if (!returnFocus) return;
            e.preventDefault();
            returnFocus();
          }}
        >
          <DialogHeader className="gap-1 border-b px-4 py-3 pr-12">
            <DialogTitle className="font-mono text-sm">
              {table.schema ? `${table.schema}.` : ""}
              {table.name}
            </DialogTitle>
            <DialogDescription className="text-xs">
              CREATE statement, as the database describes it now.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-surface-2 min-h-24 flex-1 overflow-auto px-4 py-3">
            {loading ? (
              <QuietStatus />
            ) : ddl.isError ? (
              <FormError>{ddl.error.message}</FormError>
            ) : (
              <SqlBlock sql={statement ?? ""} dialect={dialect} />
            )}
          </div>
          <DialogFooter className="m-0 items-center">
            <div className="flex gap-2 sm:mr-auto">
              <Button variant="outline" size="sm" onClick={openInEditor} disabled={!statement}>
                <SquareTerminal /> Open in SQL Editor
              </Button>
              <Button variant="outline" size="sm" onClick={copy} disabled={!statement}>
                <Copy /> Copy
              </Button>
              {canRetry && (
                <Button variant="outline" size="sm" onClick={retry}>
                  Retry
                </Button>
              )}
            </div>
            <DialogClose asChild>
              <Button size="sm">Done</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
