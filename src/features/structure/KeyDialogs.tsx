import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState, type FormEvent } from "react";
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
import type {
  NativePromptField,
  NativePromptFieldValue,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { ipc, type FkDef, type TableRef } from "@/lib/ipc";
import { Field, OrderedPicker } from "./parts";
import { FK_ACTIONS, isAlterable, validateForeignKey } from "./tableActions";

const DEFAULT = "__default";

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
  onCancel,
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
  onSubmit: (fk: FkDef) => void;
  onCancel: () => void;
  /** Shows a Delete button (the key exists or is staged). */
  onDelete?: () => void;
  submitLabel?: string;
  /** The constraint name field (TablePlus keeps the default name: the popover hides it). */
  showName?: boolean;
  nativeDialog?: { open: boolean; title: string; message: string };
  returnFocus?: () => void;
}) {
  const id = useId();
  const schema = table.schema ?? "";
  const [name, setName] = useState(initial?.name ?? "");
  const [selected, setSelected] = useState<string[]>(initial?.columns ?? []);
  const [refName, setRefName] = useState(initial?.refTable?.name ?? "");
  const [refColumns, setRefColumns] = useState<string[]>(initial?.refColumns ?? []);
  const [onUpdate, setOnUpdate] = useState(initial?.onUpdate ?? DEFAULT);
  const [onDelete_, setOnDelete] = useState(initial?.onDelete ?? DEFAULT);
  const [submitted, setSubmitted] = useState(false);
  // Table whose primary key was pre-selected as the referenced columns ("" = none yet).
  const [prefilledFor, setPrefilledFor] = useState(initial?.refTable?.name ?? "");
  const [nativeAttempt, setNativeAttempt] = useState(0);

  const tables = useQuery({
    queryKey: schemaKeys.tables(connectionId, schema),
    queryFn: () => ipc.schema.tables(connectionId, schema),
    enabled: schema !== "",
    staleTime: 60_000,
  });
  const refTable: TableRef | null = refName ? { schema: table.schema, name: refName } : null;
  const refMeta = useQuery({
    queryKey: schemaKeys.table(connectionId, table.schema, refName),
    queryFn: () => ipc.schema.table(connectionId, refTable!),
    enabled: refTable !== null,
    staleTime: 5 * 60_000,
  });
  const tableOptions = useMemo(
    () => (tables.data ?? []).filter((t) => isAlterable(t.kind)).map((t) => t.name),
    [tables.data],
  );
  const refOptions = useMemo(() => refMeta.data?.columns.map((c) => c.name) ?? [], [refMeta.data]);

  // Picking a table pre-selects its primary key.
  if (refMeta.data && refMeta.data.table.name === refName && prefilledFor !== refName) {
    setPrefilledFor(refName);
    setRefColumns(refMeta.data.primaryKey);
  }

  const result = validateForeignKey({
    name,
    columns: selected,
    refTable,
    refColumns,
    onUpdate: onUpdate === DEFAULT ? "" : onUpdate,
    onDelete: onDelete_ === DEFAULT ? "" : onDelete_,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSubmitted(true);
    if (!result.ok) return;
    onSubmit(result.fk);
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
      value: refName,
      options: [
        { value: "", label: "Choose a table" },
        ...tableOptions.map((item) => ({ value: item, label: item })),
      ],
    },
    ...(refTable
      ? [
          {
            id: "refColumns",
            label: "Referenced columns (same order)",
            type: "ordered" as const,
            value: JSON.stringify(refColumns),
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
      refMeta.isPending && refTable ? "Loading referenced columns…" : null,
      refMeta.isError ? refMeta.error.message : null,
      submitted && !result.ok ? result.errors[0] : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
    fields,
    defaultButtonId: "save",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      ...(onDelete ? [{ id: "delete", label: "Delete", variant: "destructive" as const }] : []),
      {
        id: "save",
        label: submitLabel,
        disabled: submitted && !result.ok,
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
    const nextRefName = typeof values.refTable === "string" ? values.refTable : refName;
    const nextRefColumns = parseOrdered(values.refColumns, refColumns);
    const nextOnUpdate = typeof values.onUpdate === "string" ? values.onUpdate : onUpdate;
    const nextOnDelete = typeof values.onDelete === "string" ? values.onDelete : onDelete_;
    const nextRefTable: TableRef | null = nextRefName
      ? { schema: table.schema, name: nextRefName }
      : null;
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
      refName: nextRefName,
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
    if (next.refName !== refName) {
      setRefName(next.refName);
      setRefColumns([]);
      setPrefilledFor("");
    } else {
      setRefColumns(next.refColumns);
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
          value={refName}
          onValueChange={(v) => {
            setRefName(v);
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
            {tableOptions.map((t) => (
              <SelectItem key={t} value={t} className="font-mono text-xs">
                {t}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {refTable && (
        <Field label="Referenced columns (same order)">
          {refMeta.isPending ? (
            <QuietStatus>Loading columns</QuietStatus>
          ) : (
            <OrderedPicker
              label="Referenced columns"
              options={refOptions}
              value={refColumns}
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
        <Errors errors={submitted && !result.ok ? result.errors : []} />
        {onDelete && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-error hover:text-error mr-auto"
            onClick={onDelete}
          >
            Delete
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={submitted && !result.ok}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
  if (!nativeDialog) return form;
  return (
    <NativePromptGate
      requestId={nativeDialog.open ? `foreign-key:${id}:${nativeAttempt}` : null}
      spec={nativeSpec}
      onValuesChange={applyNativeValues}
      onResult={(promptResult) => {
        if (promptResult?.buttonId === "delete" && onDelete) {
          onDelete();
          return;
        }
        if (promptResult?.buttonId !== "save") {
          onCancel();
          return;
        }
        const next = valuesToDraft(promptResult.values);
        applyNativeValues(promptResult.values);
        if (!next.result.ok) {
          setSubmitted(true);
          setNativeAttempt((attempt) => attempt + 1);
          return;
        }
        onSubmit(next.result.fk);
      }}
    >
      <Dialog open={nativeDialog.open} onOpenChange={(open) => !open && onCancel()}>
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
  onAdd: (fk: FkDef) => void;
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
      onSubmit={(fk) => {
        onAdd(fk);
        onOpenChange(false);
      }}
      onCancel={() => onOpenChange(false)}
    />
  );
}
