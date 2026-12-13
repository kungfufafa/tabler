import { QuietStatus } from "@/components/QuietLoading";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { useUiText } from "@/lib/i18n/messages";
import {
  ipc,
  type DdlOp,
  type DdlPlan,
  type Dialect,
  type TableRef,
  type TableSummary,
} from "@/lib/ipc";
import { OBJECT_PLAN_CHANGED, sameDdlPlan } from "@/lib/ipc/ddlPlan";
import { cn } from "@/lib/utils";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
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
type RunResult =
  | { ok: true; durationMs: number }
  | { ok: false; error: DdlErrorInfo | null; newPlan?: DdlPlan | null };

type DdlDialogTarget = { connectionId: string; profileId: string | null; database: string | null };

/** A form belongs to the workspace it was opened from, even if that ID later switches databases. */
function useDdlDialogTarget(connectionId: string): DdlDialogTarget {
  const [target] = useState(() => {
    const info = useConnectionsStore.getState().byId[connectionId]?.info;
    return {
      connectionId,
      profileId: info?.profileId ?? null,
      database: info?.currentDatabase ?? null,
    };
  });
  return target;
}

function targetProblem(
  target: DdlDialogTarget,
  connection: OpenConnection | undefined,
): string | null {
  if (!connection || connection.status !== "connected")
    return "The connection is no longer open. Reopen this dialog from a connected workspace.";
  if (
    connection.info.connectionId !== target.connectionId ||
    connection.info.profileId !== target.profileId ||
    connection.info.currentDatabase !== target.database
  )
    return "The database changed. Reopen this dialog in the database you want to change.";
  if (connection.switchingDatabase)
    return "Wait for the database switch to finish, then try again.";
  return null;
}

function liveTargetProblem(target: DdlDialogTarget, connectionId: string): string | null {
  return targetProblem(target, useConnectionsStore.getState().byId[connectionId]);
}

function requireTarget(target: DdlDialogTarget, connectionId: string): void {
  const problem = liveTargetProblem(target, connectionId);
  if (problem) throw new Error(problem);
}

/**
 * Binds Safe Mode approval to the plan the backend will run. A visible preview must match
 * that plan before approval. A changed plan is returned for a new review.
 */
async function runOne(
  connectionId: string,
  target: DdlDialogTarget,
  table: TableRef | null,
  op: DdlOp,
  reviewed?: DdlPlan | null,
): Promise<RunResult> {
  const databaseTarget = { database: target.database };
  const readPlan = async () => {
    requireTarget(target, connectionId);
    const plan = await ipc.ddl.preview(connectionId, table, [op], databaseTarget);
    requireTarget(target, connectionId);
    return plan;
  };
  try {
    const plan = await readPlan();
    if (reviewed !== undefined && (reviewed === null || !sameDdlPlan(reviewed, plan))) {
      return { ok: false, error: errorInfo(OBJECT_PLAN_CHANGED), newPlan: plan };
    }
    const allowed = await guardExecution(connectionId, {
      kind: "commit",
      statements: plan.statements,
    });
    requireTarget(target, connectionId);
    if (!allowed) return { ok: false, error: null };
    const r = await ipc.ddl.apply(connectionId, table, [op], databaseTarget, plan);
    return r.error
      ? { ok: false, error: payloadInfo(r.error) }
      : { ok: true, durationMs: r.durationMs };
  } catch (e) {
    const error = errorInfo(e);
    if (error.code !== OBJECT_PLAN_CHANGED.code) return { ok: false, error };
    try {
      return { ok: false, error, newPlan: await readPlan() };
    } catch (refreshError) {
      return { ok: false, error: errorInfo(refreshError), newPlan: null };
    }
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
  const t = useUiText();
  if (!error) return null;
  return (
    <p role="alert" className="text-error selectable text-xs break-words">
      {t(error.message)}
      {error.detail && <span className="block opacity-80">{error.detail}</span>}
    </p>
  );
}

function PlanSql({ plan, dialect }: { plan: DdlPlan; dialect: Dialect }) {
  return (
    <>
      <SqlBlock sql={plan.statements.join(";\n\n")} dialect={dialect} />
      {plan.warnings.map((warning, index) => (
        <p key={index} className="text-warning mt-1 text-xs">
          {warning}
        </p>
      ))}
    </>
  );
}

function ReviewSql({ plan, dialect }: { plan: DdlPlan | null | undefined; dialect: Dialect }) {
  if (!plan) return null;
  return (
    <div className="border-border bg-surface-2 max-h-48 overflow-auto rounded-md border px-3 py-2">
      <PlanSql plan={plan} dialect={dialect} />
    </div>
  );
}

function nativeReviewDetails(plan: DdlPlan | null | undefined) {
  if (!plan) return undefined;
  return [
    { label: "SQL preview", text: plan.statements.join(";\n\n") },
    ...plan.warnings.map((text) => ({ label: "Warning", text })),
  ];
}

type DdlReview = { option: boolean; plan: DdlPlan | null };

/** Once review is required, changing the operation's option also needs a new preview. */
function reviewForOption(review: DdlReview | undefined, option: boolean) {
  if (!review) return undefined;
  return review.option === option ? review.plan : null;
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
      {state?.kind === "create" && (
        <CreateTableDialog
          key={`create:${state.schema ?? ""}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          schema={state.schema}
        />
      )}
      {state?.kind === "rename" && (
        <RenameTableDialog
          key={`rename:${qualified(refOf(state.table))}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          table={state.table}
        />
      )}
      {state?.kind === "truncate" && (
        <TruncateTableDialog
          key={`truncate:${qualified(refOf(state.table))}`}
          onOpenChange={onOpenChange}
          connectionId={connectionId}
          dialect={dialect}
          table={state.table}
        />
      )}
      {state?.kind === "drop" && (
        <DropTableDialog
          key={`drop:${qualified(refOf(state.table))}`}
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

function CreateTableDialog({
  onOpenChange,
  connectionId,
  dialect,
  schema,
}: {
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  schema: string | null;
}) {
  const qc = useQueryClient();
  const navigateTable = useTabsStore((s) => s.navigateTable);
  const target = useDdlDialogTarget(connectionId);
  const unavailable = useConnectionsStore((s) => targetProblem(target, s.byId[connectionId]));
  const id = useId();
  const gridRef = useRef<HTMLTableSectionElement>(null);
  const focusRow = useRef<string | null>(null);
  const submitting = useRef(false);
  const [name, setName] = useState("");
  const [rows, setRows] = useState<ColumnDraft[]>(() => initialColumns(dialect));
  const [showSql, setShowSql] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);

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
  const previewKey = ["ddlPreview", target, result.ok ? result.op : null] as const;
  const preview = useQuery({
    queryKey: previewKey,
    queryFn: () => {
      requireTarget(target, connectionId);
      const op = (result as Extract<typeof result, { ok: true }>).op;
      return ipc.ddl.preview(connectionId, op.table, [op], { database: target.database });
    },
    enabled: showSql && result.ok && unavailable === null,
    staleTime: Infinity,
    retry: false,
  });
  const loadingReview = showSql && result.ok && !unavailable && preview.isPending;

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
    if (!result.ok || submitting.current || loadingReview) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    const r = await runOne(
      connectionId,
      target,
      result.op.table,
      result.op,
      showSql ? (preview.data ?? null) : undefined,
    );
    submitting.current = false;
    setBusy(false);
    if (!r.ok) {
      if (r.newPlan !== undefined) {
        if (r.newPlan) qc.setQueryData(previewKey, r.newPlan);
        else void qc.resetQueries({ queryKey: previewKey, exact: true });
        setShowSql(true);
      }
      setError(r.error);
      return;
    }
    toast.success(`Created table ${result.op.table.name}`);
    if (!liveTargetProblem(target, connectionId)) {
      invalidateSchema(qc, connectionId);
      navigateTable(connectionId, result.op.table, "structure");
    }
    onOpenChange(false);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.key !== "Enter") return;
    const shortcut = e.metaKey || e.ctrlKey;
    if (e.repeat || shortcut) e.preventDefault();
    if (shortcut && !e.repeat) void create();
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
      <Dialog open onOpenChange={(o) => !submitting.current && guard.onOpenChange(o)}>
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
              disabled={busy}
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
                        disabled={busy}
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
                        disabled={busy}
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
                        disabled={busy || r.primaryKey}
                        onCheckedChange={(v) => update(r.id, { nullable: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    <td className="px-1">
                      <Input
                        aria-label={`Column ${i + 1} default`}
                        disabled={busy}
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
                        disabled={busy}
                        checked={r.primaryKey}
                        onCheckedChange={(v) => update(r.id, { primaryKey: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    <td className="px-1 text-center">
                      <Checkbox
                        aria-label={`Column ${i + 1} auto increment`}
                        disabled={busy}
                        checked={r.autoIncrement}
                        onCheckedChange={(v) => update(r.id, { autoIncrement: v === true })}
                        className="mx-auto"
                      />
                    </td>
                    {comments && (
                      <td className="px-1">
                        <Input
                          aria-label={`Column ${i + 1} comment`}
                          disabled={busy}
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
                          disabled={busy || i === 0}
                          onClick={() => setRows((rs) => moveDraft(rs, i, -1))}
                        >
                          <ArrowUp />
                        </IconAction>
                        <IconAction
                          label="Move down"
                          disabled={busy || i === rows.length - 1}
                          onClick={() => setRows((rs) => moveDraft(rs, i, 1))}
                        >
                          <ArrowDown />
                        </IconAction>
                        <IconAction
                          label="Remove column"
                          disabled={busy}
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
            <Button variant="outline" size="xs" onClick={addRow} disabled={busy}>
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
              ) : unavailable ? (
                <p className="text-error text-xs">{unavailable}</p>
              ) : preview.isError ? (
                <p className="text-error text-xs">{preview.error.message}</p>
              ) : preview.data ? (
                <PlanSql plan={preview.data} dialect={dialect} />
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
            <Button
              variant="outline"
              size="sm"
              onClick={() => !submitting.current && guard.requestClose()}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={() => void create()} disabled={busy || loadingReview}>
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
  dialect,
  table,
}: {
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  dialect: Dialect;
  table: TableSummary;
}) {
  const qc = useQueryClient();
  const target = useDdlDialogTarget(connectionId);
  const id = useId();
  const submitting = useRef(false);
  const [name, setName] = useState(table.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const [review, setReview] = useState<DdlPlan | null>();
  const nameError = tableNameError(name, table.name);
  const ref = refOf(table);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (nameError || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    const newName = name.trim();
    const r = await runOne(connectionId, target, ref, renameTableOp(ref, newName), review);
    submitting.current = false;
    setBusy(false);
    if (!r.ok) {
      if (r.newPlan !== undefined) setReview(r.newPlan);
      setError(r.error);
      return;
    }
    // Open tabs follow the table to its new name, and so do their staged structure edits.
    if (!liveTargetProblem(target, connectionId)) followRename(qc, connectionId, ref, newName);
    toast.success(`Renamed ${table.name} to ${newName}`);
    onOpenChange(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !submitting.current && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <form
          onSubmit={(e) => void submit(e)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.repeat || e.nativeEvent.isComposing)) e.preventDefault();
          }}
          className="flex flex-col gap-4"
        >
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
              disabled={busy}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setReview(undefined);
                setError(null);
              }}
              onFocus={(e) => e.currentTarget.select()}
              className="h-7 rounded-md font-mono text-xs md:text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
          <ReviewSql plan={review} dialect={dialect} />
          <ErrorLine error={error} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => !submitting.current && onOpenChange(false)}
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
  const target = useDdlDialogTarget(connectionId);
  const id = useId();
  const [typed, setTyped] = useState("");
  const confirmRef = useRef<HTMLInputElement>(null);
  const [restartIdentity, setRestartIdentity] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const [review, setReview] = useState<DdlReview>();
  const [promptAttempt, setPromptAttempt] = useState(0);
  const ref = refOf(table);
  const confirmed = typed === table.name;
  const reviewedPlan = reviewForOption(review, restartIdentity);
  const needsReview = reviewedPlan === null;
  const submitLabel = needsReview ? "Review SQL" : "Truncate";

  const run = async (
    confirmation = typed,
    nextRestartIdentity = restartIdentity,
    fromNative = false,
  ) => {
    if (busy) return;
    if (confirmation !== table.name) {
      if (fromNative) setPromptAttempt((attempt) => attempt + 1);
      return;
    }
    setBusy(true);
    // The native submit closed its channel. Send updated fields and errors only to its retry.
    if (!fromNative) setError(null);
    const r = await runOne(
      connectionId,
      target,
      ref,
      truncateTableOp(ref, dialect, nextRestartIdentity),
      reviewForOption(review, nextRestartIdentity),
    );
    setBusy(false);
    if (!r.ok) {
      if (r.newPlan !== undefined) setReview({ option: nextRestartIdentity, plan: r.newPlan });
      setError(r.error);
      if (fromNative) {
        setTyped(confirmation);
        setRestartIdentity(nextRestartIdentity);
        setPromptAttempt((attempt) => attempt + 1);
      }
      return;
    }
    if (!liveTargetProblem(target, connectionId)) invalidateSchema(qc, connectionId, ref);
    toast.success(`Truncated ${table.name}`);
    onOpenChange(false);
  };

  return (
    <NativePromptGate
      requestId={`truncate:${connectionId}:${ref.schema ?? ""}:${ref.name}:${promptAttempt}`}
      spec={{
        title: `Truncate “${table.name}”?`,
        message: [
          `Every row of ${qualified(ref)} is deleted. This cannot be undone.`,
          dialect === "postgres" ? "Restart identity resets the table's sequences." : null,
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        details: nativeReviewDetails(reviewedPlan),
        fields: [
          {
            id: "confirm",
            label: `Type ${table.name} to confirm`,
            type: "text",
            value: typed,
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
          {
            id: "truncate",
            label: submitLabel,
            variant: needsReview ? "default" : "destructive",
          },
        ],
        width: 560,
        height: 360,
      }}
      onValuesChange={(values) => setRestartIdentity(values["restart-identity"] === true)}
      onResult={(result) => {
        if (result?.buttonId !== "truncate") {
          onOpenChange(false);
          return;
        }
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(confirmation, result.values["restart-identity"] === true, true);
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
                  disabled={busy}
                  onCheckedChange={(v) => setRestartIdentity(v === true)}
                />
                Restart identity (reset the table's sequences)
              </label>
            )}
            <ReviewSql plan={reviewedPlan} dialect={dialect} />
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button
                type="submit"
                variant={needsReview ? "default" : "destructive"}
                size="sm"
                disabled={!confirmed || busy}
              >
                {submitLabel}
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
  const target = useDdlDialogTarget(connectionId);
  const id = useId();
  const [typed, setTyped] = useState("");
  const [cascade, setCascade] = useState(false);
  const confirmRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const [review, setReview] = useState<DdlReview>();
  const [promptAttempt, setPromptAttempt] = useState(0);
  const ref = refOf(table);
  const view = isViewKind(table.kind);
  const what = KIND_LABEL[table.kind].toLowerCase();
  const confirmed = typed === table.name;
  const reviewedPlan = reviewForOption(review, cascade);
  const needsReview = reviewedPlan === null;
  const submitLabel = needsReview ? "Review SQL" : `Drop ${titleCase(what)}`;

  const run = async (confirmation = typed, nextCascade = cascade, fromNative = false) => {
    if (busy) return;
    if (confirmation !== table.name) {
      if (fromNative) setPromptAttempt((attempt) => attempt + 1);
      return;
    }
    setBusy(true);
    if (!fromNative) setError(null);
    const op = view
      ? dropViewOp(ref, table.kind, dialect, nextCascade)
      : dropTableOp(ref, dialect, nextCascade);
    const r = await runOne(
      connectionId,
      target,
      view ? null : ref,
      op,
      reviewForOption(review, nextCascade),
    );
    setBusy(false);
    if (!r.ok) {
      if (r.newPlan !== undefined) setReview({ option: nextCascade, plan: r.newPlan });
      setError(r.error);
      if (fromNative) {
        setTyped(confirmation);
        setCascade(nextCascade);
        setPromptAttempt((attempt) => attempt + 1);
      }
      return;
    }
    if (!liveTargetProblem(target, connectionId)) {
      const ids = tabsOf(connectionId, ref);
      useStructureStore.getState().remove(ids);
      useTabsStore.getState().forceClose(ids);
      qc.removeQueries({ queryKey: ["table", connectionId, ref.schema ?? "", ref.name] });
      invalidateSchema(qc, connectionId);
    }
    toast.success(`Dropped ${what} ${table.name}`);
    onOpenChange(false);
  };

  return (
    <NativePromptGate
      requestId={`drop:${connectionId}:${ref.schema ?? ""}:${ref.name}:${promptAttempt}`}
      spec={{
        title: `Drop ${what} “${table.name}”?`,
        message: [
          `${qualified(ref)}${view ? " is removed." : " and all of its rows are permanently deleted."} This cannot be undone.`,
          dialect === "postgres" ? "CASCADE also drops objects that depend on it." : null,
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        details: nativeReviewDetails(reviewedPlan),
        fields: [
          {
            id: "confirm",
            label: `Type ${table.name} to confirm`,
            type: "text",
            value: typed,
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
          { id: "drop", label: submitLabel, variant: needsReview ? "default" : "destructive" },
        ],
        width: 560,
        height: 380,
      }}
      onValuesChange={(values) => setCascade(values.cascade === true)}
      onResult={(result) => {
        if (result?.buttonId !== "drop") {
          onOpenChange(false);
          return;
        }
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(confirmation, result.values.cascade === true, true);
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
                {view ? " is removed." : " and all of its rows are permanently deleted."} This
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
                  checked={cascade}
                  disabled={busy}
                  onCheckedChange={(v) => setCascade(v === true)}
                />
                CASCADE (also drop objects that depend on it)
              </label>
            )}
            <ReviewSql plan={reviewedPlan} dialect={dialect} />
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button
                type="submit"
                variant={needsReview ? "default" : "destructive"}
                size="sm"
                disabled={!confirmed || busy}
              >
                {submitLabel}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
