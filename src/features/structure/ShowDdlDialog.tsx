import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { useQuery } from "@tanstack/react-query";
import { Copy, SquareTerminal } from "lucide-react";
import { useRef } from "react";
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
import { ddlKey } from "./invalidate";
import { SqlBlock } from "./SqlBlock";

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
  const copy = () => {
    if (!ddl.data) return;
    void navigator.clipboard?.writeText(ddl.data).then(
      () => toast.success("DDL copied"),
      () => toast.error("Could not copy"),
    );
  };
  // The new query tab takes focus: closing must not hand it back to the structure view.
  const openedSql = useRef(false);
  const openInEditor = () => {
    if (!ddl.data) return;
    openedSql.current = true;
    onOpenChange(false);
    openSqlInNewQueryTab(connectionId, ddl.data, dialect, `${table.name}.sql`);
  };
  return (
    <NativePromptGate
      requestId={open ? `show-ddl:${connectionId}:${table.schema ?? ""}:${table.name}` : null}
      spec={
        open
          ? {
              title: `${table.schema ? `${table.schema}.` : ""}${table.name}`,
              message: ddl.isPending
                ? "Loading the CREATE statement…"
                : ddl.isError
                  ? ddl.error.message
                  : "CREATE statement, as the database describes it now.",
              details: ddl.data
                ? [{ label: "CREATE statement", text: ddl.data, copy: true }]
                : undefined,
              defaultButtonId: "done",
              buttons: [
                { id: "open-sql", label: "Open in SQL Editor", disabled: !ddl.data },
                { id: "done", label: "Done" },
              ],
              width: 840,
              height: 640,
            }
          : null
      }
      onResult={(result) => {
        if (result?.buttonId === "open-sql") openInEditor();
        else onOpenChange(false);
      }}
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
            {ddl.isPending ? (
              <QuietStatus />
            ) : ddl.isError ? (
              <FormError>{ddl.error.message}</FormError>
            ) : (
              <SqlBlock sql={ddl.data} dialect={dialect} />
            )}
          </div>
          <DialogFooter className="m-0 items-center">
            <div className="flex gap-2 sm:mr-auto">
              <Button variant="outline" size="sm" onClick={openInEditor} disabled={!ddl.data}>
                <SquareTerminal /> Open in SQL Editor
              </Button>
              <Button variant="outline" size="sm" onClick={copy} disabled={!ddl.data}>
                <Copy /> Copy
              </Button>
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
