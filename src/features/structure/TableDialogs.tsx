import { QuietStatus } from "@/components/QuietLoading";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronRight, Plus, Trash2 } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { toast } from "sonner";
import { KbdHint } from "@/components/KbdHint";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { guardExecution } from "@/features/safety/guard";
import { ipc, type DdlOp, type Dialect, type TableRef, type TableSummary } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { useTabsStore } from "@/stores/tabs";
import { supportsComments, typeSuggestions } from "./columnEdits";
import {
  buildCreateTable,
  initialColumns,
  moveDraft,
  newColumnDraft,
  type ColumnDraft,
} from "./createTable";
import { invalidateSchema } from "./invalidate";
import { TypedConfirmField } from "@/components/TypedConfirmField";
import { Field, IconAction } from "./parts";
import { errorInfo, payloadInfo, type DdlErrorInfo } from "./previewState";
import { followRename, tabsOf } from "./rename";
import { SqlBlock } from "./SqlBlock";
import { useStructureStore } from "./store";
import {
  dropTableOp,
  dropViewOp,
  isViewKind,
  KIND_LABEL,
  refOf,
  renameTableOp,
  tableNameError,
  truncateTableOp,
} from "./tableActions";

/** Which table dialog the sidebar context menu opened. */
export type TableDialogState =
  | { kind: "create"; schema: string | null }
  | { kind: "rename"; table: TableSummary }
  | { kind: "truncate"; table: TableSummary }
  | { kind: "drop"; table: TableSummary };

/** `error` null: the safe-mode check was declined (nothing ran). */
type RunResult = { ok: true; durationMs: number } | { ok: false; error: DdlErrorInfo | null };

/**
 * Applies one op after the connection's safe-mode check (on the statements the op plans to);
 * the DDL result's error and a rejected call both come back as `error`, a declined check as
 * `cancelled`.
 */
async function runOne(connectionId: string, table: TableRef | null, op: DdlOp): Promise<RunResult> {
  try {
    const plan = await ipc.ddl.preview(connectionId, table, [op]);
    if (!(await guardExecution(connectionId, { kind: "commit", statements: plan.statements })))
      return { ok: false, error: null };
    const r = await ipc.ddl.apply(connectionId, table, [op]);
    return r.error
      ? { ok: false, error: payloadInfo(r.error) }
      : { ok: true, durationMs: r.durationMs };
  } catch (e) {
    return { ok: false, error: errorInfo(e) };
  }
}

function qualified(t: TableRef): string {
  return t.schema ? `${t.schema}.${t.name}` : t.name;
}

/** "Materialized view" → "Materialized View", for buttons and window titles. */
function titleCase(s: string): string {
  return s.replace(/(^|\s)(\p{Ll})/gu, (_, space: string, c: string) => space + c.toUpperCase());
}

function ErrorLine({ error }: { error: DdlErrorInfo | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-error selectable text-xs break-words">
      {error.message}
      {error.detail && <span className="block opacity-80">{error.detail}</span>}
    </p>
  );
}

/** Mounts the dialog matching `state` (one at a time). */
export function TableDialogs({
  connectionId,
  dialect,
  state,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  state: TableDialogState | null;
  onClose: () => void;
}) {
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  return (
    <>
      <CreateTableDialog
        open={state?.kind === "create"}
        onOpenChange={onOpenChange}
        connectionId={connectionId}
        dialect={dialect}
        schema={state?.kind === "create" ? state.schema : null}
      />
      {state?.kind === "rename" && (
        <RenameTableDialog
          key={`rename:${state.table.name}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          table={state.table}
        />
      )}
      {state?.kind === "truncate" && (
        <TruncateTableDialog
          key={`truncate:${state.table.name}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          table={state.table}
        />
      )}
      {state?.kind === "drop" && (
        <DropTableDialog
          key={`drop:${state.table.name}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          table={state.table}
        />
      )}
    </>
  );
}

// --- create ------------------------------------------------------------------------------------

export function CreateTableDialog({
  open,
  onOpenChange,
  connectionId,
  dialect,
  schema,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  schema: string | null;
}) {
  const qc = useQueryClient();
  const openTable = useTabsStore((s) => s.openTable);
  const id = useId();
  const gridRef = useRef<HTMLTableSectionElement>(null);
  const focusRow = useRef<string | null>(null);
  const [name, setName] = useState("");
  const [rows, setRows] = useState<ColumnDraft[]>(() => initialColumns(dialect));
  const [showSql, setShowSql] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setRows(initialColumns(dialect));
    setShowSql(false);
    setSubmitted(false);
    setBusy(false);
    setError(null);
  }, [open, dialect]);

  useEffect(() => {
    const rowId = focusRow.current;
    if (!rowId) return;
    focusRow.current = null;
    gridRef.current?.querySelector<HTMLInputElement>(`[data-draft="${rowId}"]`)?.focus();
  }, [rows]);

  const result = useMemo(
    () => buildCreateTable(dialect, schema, name, rows),
    [dialect, schema, name, rows],
  );
  const preview = useQuery({
    queryKey: ["ddlPreview", connectionId, result.ok ? result.op : null],
    queryFn: () => {
      const op = (result as Extract<typeof result, { ok: true }>).op;
      return ipc.ddl.preview(connectionId, op.table, [op]);
    },
    enabled: open && showSql && result.ok,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  });

  const update = (rowId: string, patch: Partial<ColumnDraft>) =>
    setRows((rs) =>
      rs.map((r) => {
        if (r.id !== rowId) return r;
        const next = { ...r, ...patch };
        if (patch.primaryKey === true) next.nullable = false;
        return next;
      }),
    );
  const addRow = () => {
    const row = newColumnDraft(dialect);
    focusRow.current = row.id;
    setRows((rs) => [...rs, row]);
  };

  const create = async () => {
    setSubmitted(true);
    if (!result.ok || busy) return;
    setBusy(true);
    setError(null);
    const r = await runOne(connectionId, result.op.table, result.op);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    toast.success(`Created table ${result.op.table.name}`);
    invalidateSchema(qc, connectionId);
    onOpenChange(false);
    openTable(connectionId, result.op.table, "structure");
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void create();
    }
  };
  const comments = supportsComments(dialect);
  const errors = submitted && !result.ok ? result.errors : [];
  const cell = "h-7 rounded-md px-1.5 text-xs md:text-xs";
  // A stray Escape or click outside must not throw away a table design: anything beyond the
  // untouched starting form (one `id` column) asks first.
  const guard = useDirtyDialogGuard({
    dirty: name.trim() !== "" || !sameDrafts(rows, initialColumns(dialect)),
    onClose: () => onOpenChange(false),
    what: "the new table",
  });

  return (
    <>
      {/* While CREATE runs, Esc / the overlay / the close button must not dismiss the dialog: its
          outcome (an error to show, or the new table's tab) would land in a closed dialog. */}
      <Dialog open={open} onOpenChange={(o) => !busy && guard.onOpenChange(o)}>
        <DialogContent
          className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]"
          onKeyDown={onKeyDown}
          {...guard.contentProps}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">New Table</DialogTitle>
            <DialogDescription className="text-xs">
              {schema ? (
                <>
                  In <span className="font-mono">{schema}</span>.{" "}
                </>
              ) : null}
              Columns can be changed later in the Structure tab.
            </DialogDescription>
          </DialogHeader>
          <Field label="Table name" htmlFor={`${id}-name`}>
            <Input
              id={`${id}-name`}
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="new_table"
              className="h-7 rounded-md font-mono text-xs md:text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
          <datalist id={`${id}-types`}>
            {typeSuggestions(dialect).map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
          <div className="border-border min-h-24 flex-1 overflow-auto rounded-md border">
            <table className="w-full min-w-[640px] table-fixed border-collapse text-xs">
              <colgroup>
                <col className="w-[22%]" />
                <col className="w-[20%]" />
                <col className="w-16" />
                <col className={comments ? "w-[18%]" : undefined} />
                <col className="w-10" />
                <col className="w-10" />
                {comments && <col />}
                <col className="w-20" />
              </colgroup>
              <thead>
                <tr className="text-muted-foreground [&>th]:bg-surface-2 h-7 text-left text-xs [&>th]:sticky [&>th]:top-0 [&>th]:z-10 [&>th]:shadow-[inset_0_-1px_0_var(--color-border)]">
                  <th className="px-2 font-medium">Name</th>
                  <th className="px-2 font-medium">Type</th>
                  <th className="px-1 text-center font-medium">Nullable</th>
                  <th className="px-2 font-medium">Default</th>
                  <th className="px-1 text-center font-medium" title="Primary key">
                    PK
                  </th>
                  <th className="px-1 text-center font-medium" title="Auto increment">
                    AI
                  </th>
                  {comments && <th className="px-2 font-medium">Comment</th>}
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody ref={gridRef}>
                {rows.map((r, i) => (
                  <tr key={r.id} className="border-gridline group h-8 border-b last:border-b-0">
                    <td className="px-1">
                      <Input
                        data-draft={r.id}
                        aria-label={`Column ${i + 1} name`}
                        value={r.name}
                        onChange={(e) => update(r.id, { name: e.target.value })}
                        placeholder={`column_${i + 1}`}
                        className={cn(cell, "font-mono")}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </td>
                    <td className="px-1">
                      <Input
                        aria-label={`Column ${i + 1} type`}
                        value={r.dataType}
                        list={`${id}-types`}
                        onChange={(e) => update(r.id, { dataType: e.target.value })}
                        className={cn(cell, "font-mono")}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </td>
                    <td className="px-1 text-center">
                      <Checkbox
                        aria-label={`Column ${i + 1} nullable`}
                        checked={r.nullable && !r.primaryKey}
                        disabled={r.primaryKey}
                        onCheckedChange={(v) => update(r.id, { nullable: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    <td className="px-1">
                      <Input
                        aria-label={`Column ${i + 1} default`}
                        value={r.defaultExpr}
                        onChange={(e) => update(r.id, { defaultExpr: e.target.value })}
                        placeholder="—"
                        className={cn(cell, "font-mono")}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </td>
                    <td className="px-1 text-center">
                      <Checkbox
                        aria-label={`Column ${i + 1} primary key`}
                        checked={r.primaryKey}
                        onCheckedChange={(v) => update(r.id, { primaryKey: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    <td className="px-1 text-center">
                      <Checkbox
                        aria-label={`Column ${i + 1} auto increment`}
                        checked={r.autoIncrement}
                        onCheckedChange={(v) => update(r.id, { autoIncrement: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    {comments && (
                      <td className="px-1">
                        <Input
                          aria-label={`Column ${i + 1} comment`}
                          value={r.comment}
                          onChange={(e) => update(r.id, { comment: e.target.value })}
                          className={cell}
                          autoComplete="off"
                        />
                      </td>
                    )}
                    <td className="px-1">
                      <div className="flex items-center justify-end">
                        <IconAction
                          label="Move up"
                          disabled={i === 0}
                          onClick={() => setRows((rs) => moveDraft(rs, i, -1))}
                        >
                          <ArrowUp />
                        </IconAction>
                        <IconAction
                          label="Move down"
                          disabled={i === rows.length - 1}
                          onClick={() => setRows((rs) => moveDraft(rs, i, 1))}
                        >
                          <ArrowDown />
                        </IconAction>
                        <IconAction
                          label="Remove column"
                          onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}
                          className="hover:text-error"
                        >
                          <Trash2 />
                        </IconAction>
                      </div>
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={8} className="text-muted-foreground py-6 text-center text-xs">
                      No columns yet
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" onClick={addRow}>
              <Plus /> Add Column
            </Button>
            <span className="flex-1" />
            <Button
              variant="ghost"
              size="xs"
              aria-expanded={showSql}
              onClick={() => setShowSql((v) => !v)}
            >
              <ChevronRight
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  showSql && "rotate-90",
                )}
              />
              Preview SQL
            </Button>
          </div>
          {showSql && (
            <div className="border-border bg-surface-2 max-h-48 min-h-12 overflow-auto rounded-md border px-3 py-2">
              {!result.ok ? (
                errors.length > 0 ? (
                  <p className="text-muted-foreground text-xs">
                    Fix the problems below to see the SQL.
                  </p>
                ) : (
                  <div className="flex flex-col gap-0.5 text-xs">
                    <p className="text-muted-foreground">Fix these problems to see the SQL:</p>
                    <ul className="text-error flex flex-col gap-0.5">
                      {result.errors.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  </div>
                )
              ) : preview.isError ? (
                <p className="text-error text-xs">{preview.error.message}</p>
              ) : preview.data ? (
                <>
                  <SqlBlock sql={preview.data.statements.join(";\n\n")} dialect={dialect} />
                  {preview.data.warnings.map((w, i) => (
                    <p key={i} className="text-warning mt-1 text-xs">
                      {w}
                    </p>
                  ))}
                </>
              ) : (
                <QuietStatus />
              )}
            </div>
          )}
          {errors.length > 0 && (
            <ul role="alert" className="text-error flex flex-col gap-0.5 text-xs">
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
          <ErrorLine error={error} />
          <DialogFooter className="items-center">
            <Button variant="outline" size="sm" onClick={guard.requestClose} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void create()} disabled={busy}>
              Create Table
              <KbdHint combo="Mod+Enter" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {guard.confirm}
    </>
  );
}

/** Whether two column lists hold the same drafts, ignoring their generated row ids. */
function sameDrafts(a: ColumnDraft[], b: ColumnDraft[]): boolean {
  const strip = (rs: ColumnDraft[]) => JSON.stringify(rs.map(({ id: _id, ...rest }) => rest));
  return strip(a) === strip(b);
}

// --- rename ------------------------------------------------------------------------------------

export function RenameTableDialog({
  onOpenChange,
  connectionId,
  table,
}: {
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  table: TableSummary;
}) {
  const qc = useQueryClient();
  const id = useId();
  const [name, setName] = useState(table.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const nameError = tableNameError(name, table.name);
  const ref = refOf(table);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (nameError || busy) return;
    setBusy(true);
    setError(null);
    const newName = name.trim();
    const r = await runOne(connectionId, ref, renameTableOp(ref, newName));
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    // Open tabs follow the table to its new name, and so do their staged structure edits.
    followRename(qc, connectionId, ref, newName);
    toast.success(`Renamed ${table.name} to ${newName}`);
    onOpenChange(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle className="text-sm">
              Rename {titleCase(KIND_LABEL[table.kind])}
            </DialogTitle>
            <DialogDescription className="font-mono text-xs">{qualified(ref)}</DialogDescription>
          </DialogHeader>
          <Field label="New name" htmlFor={`${id}-name`}>
            <Input
              id={`${id}-name`}
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              className="h-7 rounded-md font-mono text-xs md:text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
          <ErrorLine error={error} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || nameError !== null}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- truncate ----------------------------------------------------------------------------------

export function TruncateTableDialog({
  onOpenChange,
  connectionId,
  dialect,
  table,
}: {
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  table: TableSummary;
}) {
  const qc = useQueryClient();
  const id = useId();
  const [typed, setTyped] = useState("");
  const confirmRef = useRef<HTMLInputElement>(null);
  const [restartIdentity, setRestartIdentity] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const ref = refOf(table);
  const confirmed = typed === table.name;

  const run = async (confirmation = typed, nextRestartIdentity = restartIdentity) => {
    if (confirmation !== table.name || busy) return;
    setBusy(true);
    setError(null);
    const r = await runOne(
      connectionId,
      ref,
      truncateTableOp(ref, dialect, nextRestartIdentity),
    );
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    invalidateSchema(qc, connectionId, ref);
    toast.success(`Truncated ${table.name}`);
    onOpenChange(false);
  };

  return (
    <NativePromptGate
      requestId={`truncate:${connectionId}:${ref.schema ?? ""}:${ref.name}`}
      spec={{
        title: `Truncate “${table.name}”?`,
        message: [
          `Every row of ${qualified(ref)} is deleted. This cannot be undone.`,
          dialect === "postgres"
            ? "Restart identity resets the table's sequences."
            : null,
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        fields: [
          {
            id: "confirm",
            label: `Type ${table.name} to confirm`,
            type: "text",
            placeholder: table.name,
            required: true,
            confirmValue: table.name,
          },
          ...(dialect === "postgres"
            ? [
                {
                  id: "restart-identity",
                  label: "Restart identity (reset the table's sequences)",
                  type: "checkbox" as const,
                  value: restartIdentity,
                },
              ]
            : []),
        ],
        defaultButtonId: "truncate",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "truncate", label: "Truncate", variant: "destructive" },
        ],
        width: 560,
        height: 360,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "truncate") {
          onOpenChange(false);
          return;
        }
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(confirmation, result.values["restart-identity"] === true);
      }}
    >
      <AlertDialog open onOpenChange={(o) => !busy && onOpenChange(o)}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-md"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            confirmRef.current?.focus();
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run();
            }}
            className="grid gap-4"
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">Truncate “{table.name}”?</AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                Every row of <span className="font-mono">{qualified(ref)}</span> is deleted. This
                cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <TypedConfirmField
              id={`${id}-confirm`}
              ref={confirmRef}
              expected={table.name}
              value={typed}
              onChange={setTyped}
            />
            {dialect === "postgres" && (
              <label className="flex h-7 items-center gap-2 text-xs">
                <Checkbox
                  checked={restartIdentity}
                  onCheckedChange={(v) => setRestartIdentity(v === true)}
                />
                Restart identity (reset the table's sequences)
              </label>
            )}
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button type="submit" variant="destructive" size="sm" disabled={!confirmed || busy}>
                Truncate
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}

// --- drop --------------------------------------------------------------------------------------

export function DropTableDialog({
  onOpenChange,
  connectionId,
  dialect,
  table,
}: {
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  table: TableSummary;
}) {
  const qc = useQueryClient();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [cascade, setCascade] = useState(false);
  const confirmRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const ref = refOf(table);
  const view = isViewKind(table.kind);
  const what = KIND_LABEL[table.kind].toLowerCase();
  const confirmed = typed === table.name;

  const run = async (confirmation = typed, nextCascade = cascade) => {
    if (confirmation !== table.name || busy) return;
    setBusy(true);
    setError(null);
    const op = view
      ? dropViewOp(ref, table.kind, dialect, nextCascade)
      : dropTableOp(ref, dialect, nextCascade);
    const r = await runOne(connectionId, view ? null : ref, op);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    const ids = tabsOf(connectionId, ref);
    useStructureStore.getState().remove(ids);
    useTabsStore.getState().forceClose(ids);
    qc.removeQueries({ queryKey: ["table", connectionId, ref.schema ?? "", ref.name] });
    invalidateSchema(qc, connectionId);
    toast.success(`Dropped ${what} ${table.name}`);
    onOpenChange(false);
  };

  return (
    <NativePromptGate
      requestId={`drop:${connectionId}:${ref.schema ?? ""}:${ref.name}`}
      spec={{
        title: `Drop ${what} “${table.name}”?`,
        message: [
          `${qualified(ref)}${view ? " is removed." : " and all of its rows are permanently deleted."} This cannot be undone.`,
          dialect === "postgres" ? "CASCADE also drops objects that depend on it." : null,
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        fields: [
          {
            id: "confirm",
            label: `Type ${table.name} to confirm`,
            type: "text",
            placeholder: table.name,
            required: true,
            confirmValue: table.name,
          },
          ...(dialect === "postgres"
            ? [
                {
                  id: "cascade",
                  label: "CASCADE (also drop objects that depend on it)",
                  type: "checkbox" as const,
                  value: cascade,
                },
              ]
            : []),
        ],
        defaultButtonId: "drop",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "drop", label: `Drop ${titleCase(what)}`, variant: "destructive" },
        ],
        width: 560,
        height: 380,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "drop") {
          onOpenChange(false);
          return;
        }
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(confirmation, result.values.cascade === true);
      }}
    >
      <AlertDialog open onOpenChange={(o) => !busy && onOpenChange(o)}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-md"
          onOpenAutoFocus={(e) => {
            // Start in the confirmation field (AlertDialog focuses Cancel by default).
            e.preventDefault();
            confirmRef.current?.focus();
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run();
            }}
            className="grid gap-4"
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                Drop {what} “{table.name}”?
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                <span className="font-mono">{qualified(ref)}</span>
                {view ? " is removed." : " and all of its rows are permanently deleted."} This cannot
                be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <TypedConfirmField
              id={`${id}-confirm`}
              ref={confirmRef}
              expected={table.name}
              value={typed}
              onChange={setTyped}
            />
            {dialect === "postgres" && (
              <label className="flex h-7 items-center gap-2 text-xs">
                <Checkbox checked={cascade} onCheckedChange={(v) => setCascade(v === true)} />
                CASCADE (also drop objects that depend on it)
              </label>
            )}
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button type="submit" variant="destructive" size="sm" disabled={!confirmed || busy}>
                Drop {titleCase(what)}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
