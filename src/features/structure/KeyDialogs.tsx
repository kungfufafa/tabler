import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { blockWhileCommitting, COMMIT_BUSY_REASON, useCommitting } from "@/features/commit/store";
import type {
  NativePromptField,
  NativePromptFieldValue,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { ipc, type FkDef, type TableRef } from "@/lib/ipc";
import { Field, OrderedPicker } from "./parts";
import { FK_ACTIONS, foreignKeyTableLabel, isAlterable, validateForeignKey } from "./tableActions";

const DEFAULT = "__default";
const refTableValue = (table: TableRef | null | undefined) =>
  table ? JSON.stringify([table.schema, table.name]) : "";
const refColumnsField = (refValue: string) => `refColumns:${refValue}`;

function parseOrdered(value: NativePromptFieldValue | undefined, fallback: string[]): string[] {
  if (typeof value !== "string") return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
      ? parsed
      : fallback;
  } catch {
    return fallback;
  }
}

function Errors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return <FormError className="mr-auto self-center">{errors[0]}</FormError>;
}

/**
 * The foreign key form (TablePlus "Create a foreign key on column"): Table, Columns, Referenced
 * Table, Referenced Columns, On Update, On Delete. Used by the "+ Foreign key" dialog and by the
 * popover of a column's `foreign_key` cell (which adds Delete). Mount it fresh for every edit:
 * its state starts from `initial`.
 */
export function ForeignKeyForm({
  connectionId,
  table,
  columns,
  initial,
  onSubmit,
  onClose,
  onDelete,
  submitLabel = "Add Foreign Key",
  showName = true,
  nativeDialog,
  returnFocus,
}: {
  connectionId: string;
  table: TableRef;
  columns: readonly string[];
  /** Starting values (an existing key being edited, or the column the popover is for). */
  initial?: Partial<FkDef>;
  onSubmit: (fk: FkDef) => void | boolean;
  onClose: () => void;
  /** Shows a Delete button (the key exists or is staged). */
  onDelete?: () => void;
  submitLabel?: string;
  /** The constraint name field (TablePlus keeps the default name: the popover hides it). */
  showName?: boolean;
  nativeDialog?: { open: boolean; title: string; message: string };
  returnFocus?: () => void;
}) {
  const id = useId();
  const committing = useCommitting(connectionId);
  const schema = table.schema ?? "";
  const [name, setName] = useState(initial?.name ?? "");
  const [selected, setSelected] = useState<string[]>(initial?.columns ?? []);
  const [refValue, setRefValue] = useState(() => refTableValue(initial?.refTable));
  const [refColumns, setRefColumns] = useState<string[]>(initial?.refColumns ?? []);
  const [onUpdate, setOnUpdate] = useState(initial?.onUpdate ?? DEFAULT);
  const [onDelete_, setOnDelete] = useState(initial?.onDelete ?? DEFAULT);
  const [submitted, setSubmitted] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  // Table whose primary key was pre-selected as the referenced columns ("" = none yet).
  const [prefilledFor, setPrefilledFor] = useState(() => refTableValue(initial?.refTable));
  const nativeAccepted = useRef(false);

  const tables = useQuery({
    queryKey: schemaKeys.tables(connectionId, schema),
    queryFn: () => ipc.schema.tables(connectionId, schema),
    enabled: schema !== "",
    staleTime: 60_000,
  });
  const tableOptions = useMemo(() => {
    const options = (tables.data ?? [])
      .filter((item) => isAlterable(item.kind))
      .map((item): TableRef => ({ schema: table.schema, name: item.name }));
    const existing = initial?.refTable;
    if (existing && !options.some((option) => refTableValue(option) === refTableValue(existing))) {
      options.unshift(existing);
    }
    return options.map((option) => ({
      table: option,
      value: refTableValue(option),
      label: foreignKeyTableLabel(option, table.schema),
    }));
  }, [tables.data, table.schema, initial?.refTable]);
  const refTable = tableOptions.find((option) => option.value === refValue)?.table ?? null;
  const refMeta = useQuery({
    queryKey: schemaKeys.table(connectionId, refTable?.schema ?? null, refTable?.name ?? ""),
    queryFn: () => ipc.schema.table(connectionId, refTable!),
    enabled: refTable !== null,
    staleTime: 5 * 60_000,
  });
  const refOptions = useMemo(() => refMeta.data?.columns.map((c) => c.name) ?? [], [refMeta.data]);
  const refReady = refMeta.isSuccess && !refMeta.isFetching;
  const chosenRefColumns = refMeta.data
    ? refColumns.filter((column) => refOptions.includes(column))
    : refColumns;
  const refError = refTable && refMeta.isError ? refMeta.error.message : null;
  const retryRefColumns = () => {
    if (refError && !refMeta.isFetching) void refMeta.refetch({ cancelRefetch: false });
  };

  // Picking a table pre-selects its primary key.
  if (refMeta.data && refTableValue(refMeta.data.table) === refValue && prefilledFor !== refValue) {
    setPrefilledFor(refValue);
    setRefColumns(refMeta.data.primaryKey);
  }

  const result = validateForeignKey({
    name,
    columns: selected,
    refTable,
    refColumns: chosenRefColumns,
    onUpdate: onUpdate === DEFAULT ? "" : onUpdate,
    onDelete: onDelete_ === DEFAULT ? "" : onDelete_,
  });
  const submitDisabled =
    committing || (refTable !== null && !refReady) || (submitted && !result.ok);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (blockWhileCommitting(connectionId)) return;
    setSubmitted(true);
    if (!result.ok || !refReady) return;
    if (onSubmit(result.fk) !== false) onClose();
  };

  const actionSelect = (label: string, value: string, set: (v: string) => void) => (
    <Field label={label}>
      <Select value={value} onValueChange={set}>
        <SelectTrigger size="sm" className="w-full text-xs" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT} className="text-xs">
            Default (NO ACTION)
          </SelectItem>
          {FK_ACTIONS.map((a) => (
            <SelectItem key={a} value={a} className="text-xs">
              {a}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );

  const fields: NativePromptField[] = [
    ...(showName
      ? [
          {
            id: "name",
            label: "Constraint name",
            type: "text" as const,
            value: name,
            placeholder: "Optional",
          },
        ]
      : []),
    {
      id: "columns",
      label: "Columns (in key order)",
      type: "ordered",
      value: JSON.stringify(selected),
      options: columns.map((column) => ({ value: column, label: column })),
    },
    {
      id: "refTable",
      label: "Referenced table",
      type: "select",
      value: refValue,
      options: [
        { value: "", label: "Choose a table" },
        ...tableOptions.map(({ value, label }) => ({ value, label })),
      ],
    },
    ...(refTable
      ? [
          {
            id: refColumnsField(refValue),
            label: "Referenced columns (same order)",
            type: "ordered" as const,
            value: JSON.stringify(chosenRefColumns),
            options: refOptions.map((column) => ({ value: column, label: column })),
          },
        ]
      : []),
    {
      id: "onUpdate",
      label: "On update",
      type: "select",
      value: onUpdate,
      options: [
        { value: DEFAULT, label: "Default (NO ACTION)" },
        ...FK_ACTIONS.map((action) => ({ value: action, label: action })),
      ],
    },
    {
      id: "onDelete",
      label: "On delete",
      type: "select",
      value: onDelete_,
      options: [
        { value: DEFAULT, label: "Default (NO ACTION)" },
        ...FK_ACTIONS.map((action) => ({ value: action, label: action })),
      ],
    },
  ];
  const nativeSpec: NativePromptSpec = {
    title: nativeDialog?.title ?? "Foreign key",
    message: [
      nativeDialog?.message,
      refTable && !refReady && !refError ? "Loading referenced columns…" : null,
      refError,
      submitted && !result.ok ? result.errors[0] : null,
      nativeError,
    ]
      .filter(Boolean)
      .join("\n\n"),
    fields,
    defaultButtonId: "save",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      ...(onDelete
        ? [
            {
              id: "delete",
              label: "Delete",
              variant: "destructive" as const,
              stayOpen: true,
              disabled: committing,
            },
          ]
        : []),
      ...(refError
        ? [{ id: "retry-preview", label: "Retry", variant: "outline" as const, stayOpen: true }]
        : []),
      {
        id: "save",
        label: submitLabel,
        disabled: submitDisabled,
        stayOpen: true,
      },
    ],
    width: 680,
    height: 720,
    minWidth: 560,
    minHeight: 460,
    resizable: true,
  };
  const valuesToDraft = (values: Record<string, NativePromptFieldValue>) => {
    const nextName = typeof values.name === "string" ? values.name : name;
    const nextSelected = parseOrdered(values.columns, selected);
    const nextRefValue = typeof values.refTable === "string" ? values.refTable : refValue;
    const nextRefColumns =
      nextRefValue === refValue
        ? parseOrdered(values[refColumnsField(refValue)], chosenRefColumns)
        : [];
    const nextOnUpdate = typeof values.onUpdate === "string" ? values.onUpdate : onUpdate;
    const nextOnDelete = typeof values.onDelete === "string" ? values.onDelete : onDelete_;
    const nextRefTable =
      tableOptions.find((option) => option.value === nextRefValue)?.table ?? null;
    const nextResult = validateForeignKey({
      name: nextName,
      columns: nextSelected,
      refTable: nextRefTable,
      refColumns: nextRefColumns,
      onUpdate: nextOnUpdate === DEFAULT ? "" : nextOnUpdate,
      onDelete: nextOnDelete === DEFAULT ? "" : nextOnDelete,
    });
    return {
      name: nextName,
      selected: nextSelected,
      refValue: nextRefValue,
      refColumns: nextRefColumns,
      onUpdate: nextOnUpdate,
      onDelete: nextOnDelete,
      result: nextResult,
    };
  };
  const applyNativeValues = (values: Record<string, NativePromptFieldValue>) => {
    const next = valuesToDraft(values);
    setName(next.name);
    setSelected(next.selected);
    if (next.refValue !== refValue) {
      setRefValue(next.refValue);
      setRefColumns([]);
      setPrefilledFor("");
    } else {
      setRefColumns(
        refMeta.data ? next.refColumns.filter((c) => refOptions.includes(c)) : next.refColumns,
      );
    }
    setOnUpdate(next.onUpdate);
    setOnDelete(next.onDelete);
  };

  const form = (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Foreign key">
      <Field label="Table">
        <p className="font-mono text-xs">{table.name}</p>
      </Field>
      <Field label="Columns">
        <OrderedPicker
          label="Foreign key columns"
          options={columns}
          value={selected}
          onChange={setSelected}
        />
      </Field>
      <Field label="Referenced table">
        <Select
          value={refValue}
          onValueChange={(v) => {
            setRefValue(v);
            setRefColumns([]);
            setPrefilledFor("");
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full font-mono text-xs"
            aria-label="Referenced table"
          >
            <SelectValue placeholder="Choose a table" />
          </SelectTrigger>
          <SelectContent>
            {tableOptions.map(({ value, label }) => (
              <SelectItem key={value} value={value} className="font-mono text-xs">
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {refTable && (
        <Field label="Referenced columns (same order)">
          {refError ? (
            <div className="flex items-center gap-2">
              <FormError>{refError}</FormError>
              <Button type="button" size="sm" variant="outline" onClick={retryRefColumns}>
                Retry
              </Button>
            </div>
          ) : !refReady ? (
            <QuietStatus>Loading columns</QuietStatus>
          ) : (
            <OrderedPicker
              label="Referenced columns"
              options={refOptions}
              value={chosenRefColumns}
              onChange={setRefColumns}
            />
          )}
        </Field>
      )}
      <div className="grid grid-cols-2 gap-3">
        {actionSelect("On update", onUpdate, setOnUpdate)}
        {actionSelect("On delete", onDelete_, setOnDelete)}
      </div>
      {showName && (
        <Field label="Constraint name" htmlFor={`${id}-name`}>
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Optional"
            className="h-7 rounded-md font-mono text-xs md:text-xs"
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
      )}
      <div className="flex items-center justify-end gap-2">
        <Errors
          errors={committing ? [COMMIT_BUSY_REASON] : submitted && !result.ok ? result.errors : []}
        />
        {onDelete && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-error hover:text-error mr-auto"
            onClick={() => {
              onDelete();
              onClose();
            }}
            disabled={committing}
          >
            Delete
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={submitDisabled}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
  if (!nativeDialog) return form;
  return (
    <NativePromptGate
      requestId={nativeDialog.open ? `foreign-key:${id}` : null}
      spec={nativeSpec}
      onValuesChange={(values) => {
        setNativeError(null);
        applyNativeValues(values);
      }}
      onAction={(buttonId, values, complete) => {
        if (nativeAccepted.current) return;
        if (buttonId === "retry-preview") {
          setNativeError(null);
          applyNativeValues(values);
          if (values.refTable === refValue) retryRefColumns();
          return;
        }
        if (buttonId === "delete" && onDelete) {
          if (committing || blockWhileCommitting(connectionId)) return;
          onDelete();
          nativeAccepted.current = true;
          complete();
          return;
        }
        if (buttonId !== "save") return;
        const next = valuesToDraft(values);
        applyNativeValues(values);
        setSubmitted(true);
        setNativeError(null);
        // The child may still be showing the previous table's columns even when its table select
        // and the owner's metadata already point at a new table.
        if (
          next.refValue !== refValue ||
          (refReady &&
            (typeof values[refColumnsField(refValue)] !== "string" ||
              next.refColumns.some((column) => !refOptions.includes(column))))
        ) {
          setNativeError("Review the referenced columns and try again.");
          return;
        }
        if (!next.result.ok || !refReady || submitDisabled || blockWhileCommitting(connectionId))
          return;
        if (onSubmit(next.result.fk) === false) {
          setNativeError(
            "The foreign key could not be staged. Review the structure and try again.",
          );
          return;
        }
        nativeAccepted.current = true;
        complete();
      }}
      onResult={onClose}
    >
      <Dialog open={nativeDialog.open} onOpenChange={(open) => !open && onClose()}>
        <DialogContent
          className="sm:max-w-[34rem]"
          onCloseAutoFocus={(event) => {
            if (!returnFocus) return;
            event.preventDefault();
            returnFocus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">{nativeDialog.title}</DialogTitle>
            <DialogDescription className="text-xs">{nativeDialog.message}</DialogDescription>
          </DialogHeader>
          {form}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

export function AddForeignKeyDialog({
  open,
  onOpenChange,
  connectionId,
  table,
  columns,
  onAdd,
  initial,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  table: TableRef;
  columns: readonly string[];
  /** Called with the new key, or with the edited one when `initial` is set. */
  onAdd: (fk: FkDef) => void | boolean;
  /** An existing key opened from its row: the dialog edits it (staged as a drop + create). */
  initial?: Partial<FkDef>;
  returnFocus?: () => void;
}) {
  const editing = initial !== undefined;
  return (
    <ForeignKeyForm
      key={open ? `open:${JSON.stringify(initial ?? {})}` : "closed"}
      connectionId={connectionId}
      table={table}
      columns={columns}
      initial={initial}
      submitLabel={editing ? "Save" : undefined}
      nativeDialog={{
        open,
        title: editing ? "Edit Foreign Key" : "Add Foreign Key",
        message: editing
          ? "Staged until you apply: the key is dropped and created again."
          : `From ${table.name} to a table of the same schema.`,
      }}
      returnFocus={returnFocus}
      onSubmit={onAdd}
      onClose={() => onOpenChange(false)}
    />
  );
}
