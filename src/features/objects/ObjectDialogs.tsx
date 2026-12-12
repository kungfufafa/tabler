import { FormField } from "@/components/FormField";
import { QuietStatus } from "@/components/QuietLoading";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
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
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptField, NativePromptFieldValue } from "@/features/dialogs/nativePrompt";
import { invalidateSchema } from "@/features/structure/invalidate";
import type { DdlErrorInfo } from "@/features/structure/previewState";
import { SqlBlock } from "@/features/structure/SqlBlock";
import { KIND_LABEL } from "@/features/structure/tableActions";
import {
  ipc,
  type DdlPlan,
  type Dialect,
  type ObjectOp,
  type RoutineRef,
  type TableRef,
} from "@/lib/ipc";
import { OBJECT_PLAN_CHANGED } from "@/lib/ipc/ddlPlan";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import {
  guardedApply,
  OBJECT_DATABASE_CHANGED,
  objectPreviewKey,
  objectTargetAvailable,
} from "./apply";
import { routineName, stageObjectOp, unstageObjectOp, type StagedObjectOp } from "./pendingOps";
import type { ObjectDialog } from "./store";

function ErrorLine({ error }: { error: DdlErrorInfo | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-error selectable text-xs break-words">
      {error.message}
      {error.detail && <span className="block opacity-80">{error.detail}</span>}
      {error.hint && <span className="block opacity-80">{error.hint}</span>}
    </p>
  );
}

interface OptionDef {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function plainText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (isValidElement<{ children?: ReactNode }>(child)) return plainText(child.props.children);
      return "";
    })
    .join("")
    .trim();
}

/**
 * Confirmation of an object operation: what it acts on, its options, and the SQL it will run
 * (previewed by the backend). The confirm button asks the safe mode, then applies; with `stage`
 * it hands the previewed plan over instead (a pending change, committed later with ⌘S).
 */
function OpDialog({
  connectionId,
  dialect,
  title,
  description,
  names,
  options = [],
  nativeFields = [],
  onNativeFields,
  op,
  confirmLabel,
  destructive = true,
  children,
  stage,
  onDone,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  title: string;
  description: ReactNode;
  /** Every object it acts on, listed when there are several. */
  names: readonly string[];
  options?: OptionDef[];
  /** Small edits that change the previewed operation (for example the cloned table's name). */
  nativeFields?: NativePromptField[];
  onNativeFields?: (values: Record<string, NativePromptFieldValue>) => void;
  /** null while the form is invalid. */
  op: ObjectOp | null;
  confirmLabel: string;
  destructive?: boolean;
  children?: ReactNode;
  /** Stages the op (its previewed plan) instead of running it; `onDone` is not called. */
  stage?: (plan: DdlPlan) => void;
  /** After a successful run (also called, with `null`, after a failure that may have changed
   * something, so caches refresh). */
  onDone: (plan: DdlPlan | null) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DdlErrorInfo | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const [source] = useState(() => useConnectionsStore.getState().byId[connectionId]);
  const unavailable = useConnectionsStore(() => !source || !objectTargetAvailable(source));
  const target = source ? { database: source.info.currentDatabase } : undefined;
  const preview = useQuery({
    queryKey: objectPreviewKey(connectionId, op, target),
    queryFn: () => ipc.objects.preview(connectionId, op!, target),
    enabled: op !== null && !unavailable,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  });
  // Shown while the plan of the options just changed loads: not what the confirm button runs.
  const stale = preview.isPlaceholderData || preview.isFetching;
  const readyPlan =
    op !== null && !unavailable && !preview.isError && !stale ? preview.data : undefined;
  const canConfirm = !busy && !!readyPlan;
  // A delayed click must identify the SQL the native child displayed, even after the owner
  // received and rendered a replacement. Keep the button ID stable while the plan loads.
  const opKey = JSON.stringify(op);
  const [nativePlan, setNativePlan] = useState({ opKey, plan: readyPlan, revision: 0 });
  if (readyPlan && (nativePlan.plan !== readyPlan || nativePlan.opKey !== opKey)) {
    setNativePlan({ opKey, plan: readyPlan, revision: nativePlan.revision + 1 });
  }
  const confirmId = `confirm:${nativePlan.revision}`;
  // A plain disabled button reads as broken; after a moment, show that it waits on something.
  const waiting = useDelayedFlag(
    busy || (op !== null && !unavailable && !preview.isError && !canConfirm),
    400,
  );
  const confirmRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Without a field to type in, the default button is Confirm (like a TablePlus sheet answering
  // Return). It is disabled until the SQL preview loads, so focus moves onto it once it can act,
  // unless the user has moved focus somewhere else meanwhile.
  useEffect(() => {
    if (!canConfirm) return;
    const active = document.activeElement;
    if (active === contentRef.current || active === document.body) confirmRef.current?.focus();
  }, [canConfirm]);

  const run = async () => {
    if (!op || !readyPlan || !canConfirm || !source) return;
    if (!objectTargetAvailable(source)) {
      setPromptRetry((value) => value + 1);
      return;
    }
    if (stage) {
      // The plan of exactly these options (never the previous options' placeholder).
      stage(readyPlan);
      onClose();
      return;
    }
    setBusy(true);
    setError(null);
    const outcome = await guardedApply(qc, connectionId, op, source, readyPlan);
    setBusy(false);
    if (outcome.status === "cancelled") {
      setPromptRetry((value) => value + 1);
      return;
    }
    if (outcome.status === "failed") {
      setError(outcome.error);
      if (outcome.error.code !== OBJECT_PLAN_CHANGED.code) onDone(null);
      setPromptRetry((value) => value + 1);
      return;
    }
    onDone(outcome.plan);
    onClose();
  };

  const retryPreview = () => {
    if (!op || unavailable || busy || !preview.isError || preview.isFetching) return;
    void preview.refetch({ cancelRefetch: false });
  };

  const updateNativeFields = (values: Record<string, NativePromptFieldValue>) => {
    let changed = false;
    for (const option of options) {
      const next = values[option.id];
      if (typeof next === "boolean" && next !== option.checked) {
        option.onChange(next);
        changed = true;
      }
    }
    const changedFields = nativeFields.some((field) => {
      const next = values[field.id];
      const current = field.value ?? (field.type === "checkbox" ? false : "");
      return next !== undefined && next !== current;
    });
    if (changedFields) onNativeFields?.(values);
    return changed || changedFields;
  };

  const sql = preview.data ? preview.data.statements.map((s) => `${s};`).join("\n") : "";
  const dialogDescription = plainText(description);
  return (
    <NativePromptGate
      requestId={`object-operation:${connectionId}:${title}:${promptRetry}`}
      spec={{
        title,
        message: [
          dialogDescription,
          error?.message,
          ...(readyPlan?.warnings ?? []),
          unavailable ? OBJECT_DATABASE_CHANGED : preview.isError ? preview.error.message : null,
          !unavailable && op === null ? "Fill in the form to see the SQL." : null,
          !unavailable && op !== null && !readyPlan && !preview.isError
            ? "Loading the SQL preview…"
            : null,
        ]
          .filter(Boolean)
          .join("\n\n"),
        details: [
          ...(names.length > 0 ? [{ label: "Objects", text: names.join("\n") }] : []),
          ...(readyPlan && sql ? [{ label: "SQL preview", text: sql, copy: true }] : []),
        ],
        fields: [
          ...nativeFields,
          ...options.map((option) => ({
            id: option.id,
            label: option.label,
            type: "checkbox" as const,
            value: option.checked,
          })),
        ],
        defaultButtonId: !unavailable && preview.isError && op ? "retry-preview" : confirmId,
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          ...(!unavailable && preview.isError && op
            ? [
                {
                  id: "retry-preview",
                  label: "Retry Preview",
                  variant: "outline" as const,
                  disabled: busy || preview.isFetching,
                  stayOpen: true,
                },
              ]
            : []),
          {
            id: confirmId,
            label: confirmLabel,
            variant: destructive ? "destructive" : "default",
            disabled: !canConfirm,
          },
        ],
        width: 620,
        height: Math.min(680, Math.max(320, 340 + nativeFields.length * 80 + options.length * 34)),
      }}
      onValuesChange={updateNativeFields}
      onAction={(buttonId, values) => {
        if (buttonId === "retry-preview" && !updateNativeFields(values)) retryPreview();
      }}
      onResult={(result) => {
        if (!result?.buttonId?.startsWith("confirm:")) {
          onClose();
          return;
        }
        if (updateNativeFields(result.values) || !canConfirm || result.buttonId !== confirmId) {
          setPromptRetry((value) => value + 1);
          return;
        }
        void run();
      }}
    >
      {/* While it runs, Esc / the overlay must not dismiss the dialog (its outcome would be lost). */}
      <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
        <DialogContent
          ref={contentRef}
          className="flex max-h-[calc(100dvh-4rem)] flex-col sm:max-w-[34rem]"
          onOpenAutoFocus={(e) => {
            // A dialog with its own field (Clone's name) autofocuses that; otherwise focus waits on
            // the dialog until Confirm is ready (the effect above), never on Cancel or an option.
            if (children) return;
            e.preventDefault();
            contentRef.current?.focus();
          }}
        >
          {/* A form, so Return in a field or on Confirm runs it. Staged ops only become pending
            (committed later with ⌘S), and `run` keeps the confirm button's rules. */}
          <form
            className="flex min-h-0 flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              // React bubbles a submit through the portal to any form the dialog was opened from.
              e.stopPropagation();
              void run();
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-sm">{title}</DialogTitle>
              <DialogDescription className="text-xs">{description}</DialogDescription>
            </DialogHeader>
            {names.length > 1 && (
              <ul
                aria-label="Items"
                className="border-border bg-surface max-h-28 overflow-auto rounded-md border px-2 py-1 font-mono text-xs"
              >
                {names.map((n, i) => (
                  <li key={`${n}:${i}`} className="truncate">
                    {n}
                  </li>
                ))}
              </ul>
            )}
            {children}
            {options.length > 0 && (
              <div className="flex flex-col">
                {options.map((o) => (
                  <label key={o.id} className="flex h-7 items-center gap-2 text-xs">
                    <Checkbox checked={o.checked} onCheckedChange={(v) => o.onChange(v === true)} />
                    {o.label}
                  </label>
                ))}
              </div>
            )}
            <div
              aria-label="SQL preview"
              className="border-border bg-surface-2 max-h-48 min-h-10 overflow-auto rounded-md border px-3 py-2"
            >
              {unavailable ? (
                <p role="alert" className="text-error text-xs">
                  {OBJECT_DATABASE_CHANGED}
                </p>
              ) : op === null ? (
                <p className="text-muted-foreground text-xs">Fill in the form to see the SQL</p>
              ) : preview.isError ? (
                <p className="text-error text-xs">{preview.error.message}</p>
              ) : preview.data ? (
                <div aria-busy={stale} className={cn(stale && "opacity-50")}>
                  <SqlBlock sql={sql} dialect={dialect} />
                </div>
              ) : (
                <QuietStatus delay={400}>Loading the SQL</QuietStatus>
              )}
            </div>
            {preview.data?.warnings.map((w) => (
              <p key={w} className="text-warning text-xs">
                {w}
              </p>
            ))}
            <ErrorLine error={error} />
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              {!unavailable && preview.isError && op && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || preview.isFetching}
                  onClick={retryPreview}
                >
                  Retry Preview
                </Button>
              )}
              <Button
                ref={confirmRef}
                type="submit"
                size="sm"
                variant={destructive ? "destructive" : "default"}
                disabled={!canConfirm}
                aria-busy={waiting || undefined}
              >
                {waiting && <Loader2 aria-hidden className="size-3.5 animate-spin" />}
                {confirmLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

function qualified(t: TableRef): string {
  return t.schema ? `${t.schema}.${t.name}` : t.name;
}

/**
 * Stages `op` on the connection (on the database it is on now) and says so: "… is pending: ⌘S
 * commits it" (TablePlus stages truncate / drop, spec §2.4). The toast's Undo takes back just this
 * op; there is no Commit button, since a commit runs the whole workspace and belongs to ⌘S.
 */
function stageOp(connectionId: string, op: StagedObjectOp, plan: DdlPlan, what: string): void {
  const database = useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase ?? null;
  const pending = stageObjectOp(connectionId, op, plan.statements, database);
  const combo = shortcutFor("grid.commit");
  toast.message(`${what} is pending`, {
    description: `Commit it with ${combo ? formatCombo(combo) : "Commit"}, or undo it.`,
    action: { label: "Undo", onClick: () => unstageObjectOp(connectionId, pending.id) },
  });
}

function DropTablesDialog({
  connectionId,
  dialect,
  dialog,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  dialog: Extract<ObjectDialog, { kind: "dropTables" }>;
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(dialog.cascade ?? false);
  const [ignoreFk, setIgnoreFk] = useState(dialog.ignoreForeignKeys ?? false);
  const { tables } = dialog;
  const first = tables[0];
  const views = tables.every((t) => t.kind === "view" || t.kind === "materializedView");
  const title =
    tables.length === 1 && first
      ? `Delete ${KIND_LABEL[first.kind].toLowerCase()} ${first.table.name}?`
      : `Delete ${tables.length} ${views ? "views" : "items"}?`;
  const options: OptionDef[] = [];
  if (dialect === "postgres")
    options.push({
      id: "cascade",
      label: "CASCADE (also drop the objects that depend on them)",
      checked: cascade,
      onChange: setCascade,
    });
  if (dialect === "mysql")
    options.push({
      id: "ignore-fk",
      label: "Ignore foreign key checks",
      checked: ignoreFk,
      onChange: setIgnoreFk,
    });
  const op: StagedObjectOp = {
    op: "dropTables",
    tables,
    cascade: dialect === "postgres" && cascade,
    ignoreForeignKeys: dialect === "mysql" && ignoreFk,
  };
  return (
    <OpDialog
      connectionId={connectionId}
      dialect={dialect}
      title={title}
      description={
        tables.length === 1 && first ? (
          <>
            <span className="font-mono">{qualified(first.table)}</span>
            {views ? " is removed" : " and all of its rows are permanently deleted"} when you
            commit. This cannot be undone.
          </>
        ) : (
          "They are permanently deleted, with all of their rows, when you commit. This cannot be undone."
        )
      }
      names={tables.map((t) => t.table.name)}
      options={options}
      op={op}
      confirmLabel="Delete"
      stage={(plan) => {
        stageOp(
          connectionId,
          op,
          plan,
          tables.length === 1 && first
            ? `Delete ${first.table.name}`
            : `Delete ${tables.length} items`,
        );
      }}
      onDone={() => undefined}
      onClose={onClose}
    />
  );
}

function TruncateTablesDialog({
  connectionId,
  dialect,
  tables,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  tables: TableRef[];
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(false);
  const [restart, setRestart] = useState(false);
  const [ignoreFk, setIgnoreFk] = useState(false);
  const first = tables[0];
  const options: OptionDef[] = [];
  if (dialect === "postgres")
    options.push(
      {
        id: "restart",
        label: "Restart identity (reset the tables' sequences)",
        checked: restart,
        onChange: setRestart,
      },
      {
        id: "cascade",
        label: "CASCADE (also truncate the tables that reference them)",
        checked: cascade,
        onChange: setCascade,
      },
    );
  if (dialect === "mysql")
    options.push({
      id: "ignore-fk",
      label: "Ignore foreign key checks",
      checked: ignoreFk,
      onChange: setIgnoreFk,
    });
  const op: StagedObjectOp = {
    op: "truncateTables",
    tables,
    cascade: dialect === "postgres" && cascade,
    restartIdentity: dialect === "postgres" && restart,
    ignoreForeignKeys: dialect === "mysql" && ignoreFk,
  };
  return (
    <OpDialog
      connectionId={connectionId}
      dialect={dialect}
      title={
        tables.length === 1 && first
          ? `Truncate ${first.name}?`
          : `Truncate ${tables.length} tables?`
      }
      description={
        tables.length === 1 && first ? (
          <>
            Every row of <span className="font-mono">{qualified(first)}</span> is deleted when you
            commit. This cannot be undone.
          </>
        ) : (
          "Every row of these tables is deleted when you commit. This cannot be undone."
        )
      }
      names={tables.map((t) => t.name)}
      options={options}
      op={op}
      confirmLabel="Truncate"
      stage={(plan) => {
        stageOp(
          connectionId,
          op,
          plan,
          tables.length === 1 && first
            ? `Truncate ${first.name}`
            : `Truncate ${tables.length} tables`,
        );
      }}
      onDone={() => undefined}
      onClose={onClose}
    />
  );
}

function qualifiedRoutine(r: RoutineRef): string {
  return r.schema ? `${r.schema}.${routineName(r)}` : routineName(r);
}

function DropRoutinesDialog({
  connectionId,
  dialect,
  dialog,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  dialog: Extract<ObjectDialog, { kind: "dropRoutines" }>;
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(false);
  const { routines, names } = dialog;
  const first = routines[0];
  const what = (k: (typeof routines)[number]["kind"]) =>
    k === "procedure" ? "procedure" : "function";
  const op: StagedObjectOp = {
    op: "dropRoutines",
    routines,
    cascade: dialect === "postgres" && cascade,
  };
  return (
    <OpDialog
      connectionId={connectionId}
      dialect={dialect}
      title={
        routines.length === 1 && first
          ? `Delete ${what(first.kind)} ${first.name}?`
          : `Delete ${routines.length} routines?`
      }
      description={
        routines.length === 1 && first ? (
          <>
            <span className="font-mono">{qualifiedRoutine(first)}</span> is dropped when you commit.
            This cannot be undone.
          </>
        ) : (
          "They are dropped when you commit. This cannot be undone."
        )
      }
      names={names}
      options={
        dialect === "postgres"
          ? [
              {
                id: "cascade",
                label: "CASCADE (also drop the objects that depend on them)",
                checked: cascade,
                onChange: setCascade,
              },
            ]
          : []
      }
      op={op}
      confirmLabel="Delete"
      stage={(plan) => {
        stageOp(
          connectionId,
          op,
          plan,
          routines.length === 1 && first
            ? `Delete ${first.name}`
            : `Delete ${routines.length} routines`,
        );
      }}
      onDone={() => undefined}
      onClose={onClose}
    />
  );
}

function DropSequencesDialog({
  connectionId,
  dialect,
  sequences,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  sequences: TableRef[];
  onClose: () => void;
}) {
  const [cascade, setCascade] = useState(false);
  const first = sequences[0];
  const op: StagedObjectOp = { op: "dropSequences", sequences, cascade };
  return (
    <OpDialog
      connectionId={connectionId}
      dialect={dialect}
      title={
        sequences.length === 1 && first
          ? `Delete sequence ${first.name}?`
          : `Delete ${sequences.length} sequences?`
      }
      description={
        sequences.length === 1 && first ? (
          <>
            <span className="font-mono">{qualified(first)}</span> is dropped when you commit. This
            cannot be undone.
          </>
        ) : (
          "They are dropped when you commit. This cannot be undone."
        )
      }
      names={sequences.map((s) => s.name)}
      options={[
        {
          id: "cascade",
          label: "CASCADE (also drop the column defaults that use them)",
          checked: cascade,
          onChange: setCascade,
        },
      ]}
      op={op}
      confirmLabel="Delete"
      stage={(plan) => {
        stageOp(
          connectionId,
          op,
          plan,
          sequences.length === 1 && first
            ? `Delete ${first.name}`
            : `Delete ${sequences.length} sequences`,
        );
      }}
      onDone={() => undefined}
      onClose={onClose}
    />
  );
}

function CloneTableDialog({
  connectionId,
  dialect,
  dialog,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  dialog: Extract<ObjectDialog, { kind: "clone" }>;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const source = dialog.table;
  const [name, setName] = useState(`${source.name}_copy`);
  const [withData, setWithData] = useState(true);
  const trimmed = name.trim();
  const valid = trimmed !== "" && trimmed !== source.name;
  const ref: TableRef = { schema: source.schema, name: source.name };
  return (
    <OpDialog
      connectionId={connectionId}
      dialect={dialect}
      title={`Clone ${source.name}`}
      description={
        <>
          Copies <span className="font-mono">{qualified(ref)}</span> into a new table of the same
          schema.
        </>
      }
      names={[]}
      op={valid ? { op: "cloneTable", source: ref, newName: trimmed, withData } : null}
      confirmLabel="Clone"
      destructive={false}
      nativeFields={[
        {
          id: "newName",
          label: "New table name",
          type: "text",
          value: name,
          required: true,
        },
        {
          id: "withData",
          label: "What to copy",
          type: "select",
          value: withData ? "data" : "structure",
          options: [
            { value: "structure", label: "Structure only" },
            { value: "data", label: "Structure and data" },
          ],
        },
      ]}
      onNativeFields={(values) => {
        if (typeof values.newName === "string") setName(values.newName);
        if (typeof values.withData === "string") setWithData(values.withData === "data");
      }}
      onDone={(plan) => {
        invalidateSchema(qc, connectionId);
        if (plan) toast.success(`Cloned ${source.name} to ${trimmed}`);
      }}
      onClose={onClose}
    >
      <FormField label="New table name" htmlFor={`${id}-name`}>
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
      </FormField>
      <div role="radiogroup" aria-label="What to copy" className="flex flex-col text-xs">
        {(
          [
            [false, "Structure only"],
            [true, "Structure and data"],
          ] as const
        ).map(([value, label]) => (
          <label key={label} className="flex h-7 items-center gap-1.5">
            <input
              type="radio"
              name={`${id}-what`}
              checked={withData === value}
              onChange={() => setWithData(value)}
              className="accent-primary size-3.5"
            />
            {label}
          </label>
        ))}
      </div>
    </OpDialog>
  );
}

/** The object dialog of `dialog` (table create / rename go through the structure dialogs). */
export function ObjectDialogView({
  connectionId,
  dialect,
  dialog,
  onClose,
}: {
  connectionId: string;
  dialect: Dialect;
  dialog: ObjectDialog;
  onClose: () => void;
}) {
  switch (dialog.kind) {
    case "dropTables":
      return (
        <DropTablesDialog
          connectionId={connectionId}
          dialect={dialect}
          dialog={dialog}
          onClose={onClose}
        />
      );
    case "truncateTables":
      return (
        <TruncateTablesDialog
          connectionId={connectionId}
          dialect={dialect}
          tables={dialog.tables}
          onClose={onClose}
        />
      );
    case "dropRoutines":
      return (
        <DropRoutinesDialog
          connectionId={connectionId}
          dialect={dialect}
          dialog={dialog}
          onClose={onClose}
        />
      );
    case "dropSequences":
      return (
        <DropSequencesDialog
          connectionId={connectionId}
          dialect={dialect}
          sequences={dialog.sequences}
          onClose={onClose}
        />
      );
    case "clone":
      return (
        <CloneTableDialog
          connectionId={connectionId}
          dialect={dialect}
          dialog={dialog}
          onClose={onClose}
        />
      );
    default:
      return null;
  }
}
