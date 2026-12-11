import { useEffect, useRef, useState } from "react";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptSpec } from "@/features/dialogs/nativePrompt";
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
export type TriggerEditing = {
  key: string | null;
  sql: string;
  readOnly?: boolean;
  returnFocus: () => void;
} | null;

interface TriggerEditorDialogProps {
  editing: TriggerEditing;
  dialect: Dialect;
  tableName: string;
  onClose: () => void;
  /** Returns an error message to show, or null when staged. */
  onStage: (key: string | null, sql: string) => string | null;
}

/**
 * The raw SQL editor of a trigger (TablePlus: "+ Trigger", or edit a trigger). Staging it replaces
 * the trigger with DROP + CREATE when the changes are applied; the statement is sent as written
 * (no DELIMITER).
 */
export function TriggerEditorDialog({ editing, ...props }: TriggerEditorDialogProps) {
  if (!editing) return null;
  const key = `${editing.key ?? "new"}\0${editing.sql}\0${editing.readOnly === true}`;
  return <TriggerDraft key={key} editing={editing} {...props} />;
}

function TriggerDraft({
  editing,
  dialect,
  tableName,
  onClose,
  onStage,
}: TriggerEditorDialogProps & { editing: NonNullable<TriggerEditing> }) {
  const [sql, setSql] = useState(editing.sql);
  const [error, setError] = useState<string | null>(null);
  const [promptVersion, setPromptVersion] = useState(0);
  const [nativeCloseRequested, setNativeCloseRequested] = useState(false);
  const nativeStaged = useRef(false);
  const reopenNative = () => setPromptVersion((version) => version + 1);
  const close = () => {
    onClose();
    editing.returnFocus();
  };
  const guard = useDirtyDialogGuard({
    dirty: !editing.readOnly && sql !== editing.sql,
    onClose: close,
    onKeepEditing: () => {
      if (!nativeCloseRequested) return;
      setNativeCloseRequested(false);
      reopenNative();
    },
    what: "your trigger changes",
  });
  const { requestClose } = guard;
  // The final native result can include text the owner has yet to render.
  useEffect(() => {
    if (nativeCloseRequested) requestClose();
  }, [nativeCloseRequested, requestClose]);

  const tryStage = (value: string): boolean => {
    const problem = editing.readOnly ? null : onStage(editing.key, value);
    if (problem) {
      setError(problem);
      return false;
    }
    return true;
  };
  const nativeSpec: NativePromptSpec = {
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
          {
            id: "stage",
            label: editing.key === null ? "Add Trigger" : "Stage Changes",
            stayOpen: true,
          },
        ],
    defaultButtonId: editing.readOnly ? "close" : "stage",
    shortcuts: editing.readOnly ? undefined : [{ combo: "Mod+S", buttonId: "stage" }],
    width: 780,
    height: 600,
    minWidth: 560,
    minHeight: 380,
    resizable: true,
  };
  const changeSql = (value: string) => {
    setSql(value);
    setError(null);
  };

  return (
    <>
      <NativePromptGate
        requestId={`trigger-${promptVersion}`}
        spec={nativeSpec}
        onValuesChange={({ sql }) => {
          if (typeof sql === "string") changeSql(sql);
        }}
        onAction={(buttonId, { sql: value }, complete) => {
          if (buttonId !== "stage" || editing.readOnly || nativeStaged.current) return;
          if (typeof value !== "string") {
            setError("The editor did not return the trigger SQL.");
            return;
          }
          setSql(value);
          if (!tryStage(value)) return;
          nativeStaged.current = true;
          complete();
        }}
        onResult={(result) => {
          if (editing.readOnly || nativeStaged.current) return close();
          const value = result?.values.sql;
          if (typeof value === "string") setSql(value);
          setNativeCloseRequested(true);
        }}
      >
        <Dialog open onOpenChange={guard.onOpenChange}>
          <DialogContent
            className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              editing.returnFocus();
            }}
            {...guard.contentProps}
          >
            <TriggerForm
              editing={editing}
              dialect={dialect}
              tableName={tableName}
              sql={sql}
              error={error}
              onSqlChange={changeSql}
              onCancel={requestClose}
              onStage={() => {
                if (tryStage(sql)) onClose();
              }}
            />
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
  sql,
  error,
  onCancel,
  onSqlChange,
  onStage,
}: {
  editing: NonNullable<TriggerEditing>;
  dialect: Dialect;
  tableName: string;
  sql: string;
  error: string | null;
  /** Cancel: asks first while the SQL is changed. */
  onCancel: () => void;
  onSqlChange: (sql: string) => void;
  onStage: () => void;
}) {
  const isNew = editing.key === null;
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
        value={sql}
        onChange={onSqlChange}
        dialect={dialect}
        label="Trigger SQL"
        onSave={onStage}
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
          <Button size="sm" onClick={onStage}>
            {isNew ? "Add Trigger" : "Stage Changes"}
            <KbdHint combo="Mod+S" />
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
