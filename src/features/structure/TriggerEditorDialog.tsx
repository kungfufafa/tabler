import { useEffect, useRef, useState } from "react";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptFieldValue, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Dialect } from "@/lib/ipc";
import { StructureSqlEditor } from "./StructureSqlEditor";

/** Which trigger the editor shows: a new one (template) or an existing / staged one. */
export type TriggerEditing = { key: string | null; sql: string; readOnly?: boolean } | null;

/**
 * The raw SQL editor of a trigger (TablePlus: "+ Trigger", or edit a trigger). Staging it replaces
 * the trigger with DROP + CREATE when the changes are applied; the statement is sent as written
 * (no DELIMITER).
 */
export function TriggerEditorDialog({
  editing,
  dialect,
  tableName,
  onClose,
  onStage,
}: {
  editing: TriggerEditing;
  dialect: Dialect;
  tableName: string;
  onClose: () => void;
  /** Returns an error message to show, or null when staged. */
  onStage: (key: string | null, sql: string) => string | null;
}) {
  // The form reports whether its SQL differs from what it opened with, so a stray Escape or a
  // click outside asks before throwing a trigger body away.
  const [dirty, setDirty] = useState(false);
  const [sql, setSql] = useState(editing?.sql ?? "");
  const [error, setError] = useState<string | null>(null);
  const [promptVersion, setPromptVersion] = useState(0);
  const signature = editing
    ? `${editing.key ?? "new"}\0${editing.sql}\0${editing.readOnly === true}`
    : null;
  const shownSignature = useRef(signature);
  useEffect(() => {
    if (shownSignature.current === signature) return;
    shownSignature.current = signature;
    setSql(editing?.sql ?? "");
    setError(null);
    setDirty(false);
    setPromptVersion((version) => version + 1);
  }, [signature, editing?.sql]);
  const close = () => {
    setDirty(false);
    onClose();
  };
  const guard = useDirtyDialogGuard({
    dirty: editing !== null && dirty,
    onClose: close,
    what: "your trigger changes",
  });

  const stage = (value: string) => {
    if (!editing || editing.readOnly) return close();
    const problem = onStage(editing.key, value);
    if (problem) {
      setError(problem);
      setPromptVersion((version) => version + 1);
    } else close();
  };
  const nativeSpec: NativePromptSpec | null = editing
    ? {
        title: editing.readOnly ? "Trigger" : editing.key === null ? "New Trigger" : "Edit Trigger",
        message: editing.readOnly
          ? `Read-only trigger on ${tableName}.`
          : editing.key === null
            ? `Staged until you apply: this statement runs as written on ${tableName}.`
            : `Staged until you apply: this trigger is dropped and created again on ${tableName}.`,
        details: error ? [{ label: "Could not stage trigger", text: error }] : undefined,
        fields: [
          {
            id: "sql",
            label: "Trigger SQL",
            type: "sql",
            value: sql,
            dialect,
          },
        ],
        buttons: editing.readOnly
          ? [{ id: "close", label: "Close" }]
          : [
              { id: "cancel", label: "Cancel", variant: "outline" },
              { id: "stage", label: editing.key === null ? "Add Trigger" : "Stage Changes" },
            ],
        defaultButtonId: editing.readOnly ? "close" : "stage",
        shortcuts: editing.readOnly ? undefined : [{ combo: "Mod+S", buttonId: "stage" }],
        width: 780,
        height: 600,
        minWidth: 560,
        minHeight: 380,
        resizable: true,
      }
    : null;
  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (typeof values.sql !== "string" || !editing) return;
    setSql(values.sql);
    setDirty(!editing.readOnly && values.sql !== editing.sql);
    if (error) setError(null);
  };

  return (
    <>
      <NativePromptGate
        requestId={editing ? `trigger-${promptVersion}` : null}
        spec={nativeSpec}
        onValuesChange={handleNativeValuesChange}
        onResult={(result) => {
          if (!editing || result === null || result.buttonId === "cancel") {
            guard.requestClose();
            return;
          }
          if (result.buttonId === "stage") {
            const value = result.values.sql;
            if (typeof value === "string") stage(value);
            return;
          }
          if (result.buttonId === "close") close();
        }}
      >
        <Dialog open={editing !== null} onOpenChange={guard.onOpenChange}>
          <DialogContent
            className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
            {...guard.contentProps}
          >
            {editing && (
              <TriggerForm
                key={editing.key ?? "new"}
                editing={editing}
                dialect={dialect}
                tableName={tableName}
                onClose={close}
                onCancel={guard.requestClose}
                onDirtyChange={setDirty}
                onSqlChange={setSql}
                onStage={onStage}
              />
            )}
          </DialogContent>
        </Dialog>
      </NativePromptGate>
      {guard.confirm}
    </>
  );
}

function TriggerForm({
  editing,
  dialect,
  tableName,
  onClose,
  onCancel,
  onDirtyChange,
  onSqlChange,
  onStage,
}: {
  editing: NonNullable<TriggerEditing>;
  dialect: Dialect;
  tableName: string;
  /** Closes at once: after staging, or for a read-only trigger. */
  onClose: () => void;
  /** Cancel: asks first while the SQL is changed. */
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSqlChange: (sql: string) => void;
  onStage: (key: string | null, sql: string) => string | null;
}) {
  const [sql, setSql] = useState(editing.sql);
  const [error, setError] = useState<string | null>(null);
  const isNew = editing.key === null;
  const stage = () => {
    if (editing.readOnly) return onClose();
    const err = onStage(editing.key, sql);
    if (err) setError(err);
    else onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-sm">
          {editing.readOnly ? "Trigger" : isNew ? "New Trigger" : "Edit Trigger"}
        </DialogTitle>
        <DialogDescription className="text-xs">
          On <span className="font-mono">{tableName}</span>.{" "}
          {editing.readOnly
            ? null
            : isNew
              ? "Staged until you apply: the statement runs as written."
              : "Staged until you apply: the trigger is dropped and created again."}
        </DialogDescription>
      </DialogHeader>
      <StructureSqlEditor
        value={editing.sql}
        onChange={(v) => {
          setSql(v);
          onSqlChange(v);
          setError(null);
          onDirtyChange(!editing.readOnly && v !== editing.sql);
        }}
        dialect={dialect}
        label="Trigger SQL"
        onSave={stage}
        autoFocus
        readOnly={editing.readOnly}
        className="min-h-40 flex-1"
      />
      {dialect === "postgres" && !editing.readOnly && (
        <p className="text-muted-foreground text-xs">
          PostgreSQL triggers call a function: create it first (it returns <code>trigger</code>).
        </p>
      )}
      {error && <FormError>{error}</FormError>}
      <DialogFooter className="items-center">
        <Button variant="outline" size="sm" onClick={onCancel}>
          {editing.readOnly ? "Close" : "Cancel"}
        </Button>
        {!editing.readOnly && (
          <Button size="sm" onClick={stage}>
            {isNew ? "Add Trigger" : "Stage Changes"}
            <KbdHint combo="Mod+S" />
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
