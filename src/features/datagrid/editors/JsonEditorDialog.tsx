import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { KbdHint } from "@/components/KbdHint";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptSpec } from "@/features/dialogs/nativePrompt";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { formatCombo } from "@/lib/keys/combo";
import { useKeymapVersion } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import type { GridColumn } from "../types";
import { useDraftWork, useRestoreEditGuard } from "../useDraftWork";
import { jsonError, reformatJson } from "./json";
import { cellCommitShortcut, commitTabSoon, isSaveKey } from "./saveKey";
import { insertAtCaret } from "./useGrabFocus";

/** JSON cell editor: validates live; Format/Minify only rewrite whitespace (numbers stay exact). */
export function JsonEditorDialog({
  col,
  initialText,
  initialDirty = false,
  onSave,
  onSaveAndCommit,
  onSetNull,
  onCancel,
}: {
  col: GridColumn;
  initialText: string;
  /** The initial text already contains a draft from the inline editor. */
  initialDirty?: boolean;
  /** False keeps the draft available for retry. */
  onSave: (text: string) => boolean | void;
  /**
   * ⌘S: stages the text like Save does, without moving the grid's focus, and says whether it did;
   * the tab is committed after it. Without it ⌘S is Save followed by the commit.
   */
  onSaveAndCommit?: (text: string) => boolean;
  /** Shown as "Set NULL" when the column is nullable. */
  onSetNull?: () => boolean | void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const [nativeCloseRequested, setNativeCloseRequested] = useState(false);
  const restore = useRestoreEditGuard();
  const ref = useRef<HTMLTextAreaElement>(null);
  const error = useMemo(() => jsonError(text), [text]);
  useKeymapVersion();
  const commitCombo = cellCommitShortcut();
  const saveCombo = "Mod+Enter";
  const hasSaveShortcut = commitCombo !== saveCombo;
  const saveHelp = `${hasSaveShortcut ? "Save" : "Save and commit"} with ${formatCombo(saveCombo)}. Press Escape to cancel.`;
  const reopenNative = () => setNativeAttempt((attempt) => attempt + 1);
  const dirty = initialDirty || text !== initialText;
  useDraftWork(dirty, col.name);
  // A stray Escape or click beside the dialog asks before it throws the edited JSON away.
  const guard = useDirtyDialogGuard({
    dirty,
    onClose: onCancel,
    onKeepEditing: () => {
      if (!nativeCloseRequested) return;
      setNativeCloseRequested(false);
      reopenNative();
    },
    what: "the edited JSON",
  });
  const { requestClose } = guard;
  // The native window has closed and its result can include changes the owner has yet to render.
  useEffect(() => {
    if (nativeCloseRequested) requestClose();
  }, [nativeCloseRequested, requestClose]);
  const save = () => {
    if (!error && !restore.isHeld()) onSave(text);
  };
  /** ⌘S stages validated text before committing the tab. */
  const saveAndCommit = (value: string): boolean =>
    !restore.isHeld() &&
    commitTabSoon(() => !restore.isHeld() && (onSaveAndCommit ?? onSave)(value));
  const reformat = (indent: number | null) => {
    if (!error && !restore.isHeld()) setText(reformatJson(text, indent));
    ref.current?.focus();
  };

  const nativeSpec: NativePromptSpec = {
    title: `Edit JSON — ${col.name} (${col.dataType})`,
    message: error ?? `Valid JSON. ${saveHelp}`,
    fieldsDisabled: restore.held,
    fields: [
      {
        id: "json",
        label: "JSON value",
        type: "textarea",
        value: text,
        rows: 20,
        preserveEditedValue: true,
      },
    ],
    defaultButtonId: "save",
    shortcuts: [
      ...(hasSaveShortcut ? [{ combo: saveCombo, buttonId: "save" }] : []),
      ...(commitCombo ? [{ combo: commitCombo, buttonId: "save-commit" }] : []),
    ],
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      {
        id: "format",
        label: "Format",
        variant: "outline",
        disabled: !!error || restore.held,
        jsonFormat: { fieldId: "json", indent: 2 },
      },
      {
        id: "minify",
        label: "Minify",
        variant: "outline",
        disabled: !!error || restore.held,
        jsonFormat: { fieldId: "json", indent: null },
      },
      ...(onSetNull
        ? [
            {
              id: "set-null",
              label: "Set NULL",
              variant: "outline" as const,
              disabled: restore.held,
            },
          ]
        : []),
      {
        id: "save-commit",
        label: "Save & Commit",
        variant: "outline",
        disabled: !!error || restore.held,
      },
      { id: "save", label: "Save", disabled: !!error || restore.held },
    ],
    width: 900,
    height: 740,
    minWidth: 640,
    minHeight: 480,
    resizable: true,
  };

  return (
    <>
      <NativePromptGate
        requestId={`json-editor:${col.name}:${nativeAttempt}`}
        spec={nativeSpec}
        onValuesChange={(values) => {
          if (typeof values.json === "string" && !restore.isHeld()) setText(values.json);
        }}
        onResult={(result) => {
          if (restore.isHeld()) {
            if (result?.buttonId && result.buttonId !== "cancel") reopenNative();
            else setNativeCloseRequested(true);
            return;
          }
          const value = result?.values.json;
          if (typeof value === "string") setText(value);
          switch (result?.buttonId) {
            case "save":
              if (typeof value === "string" && !jsonError(value) && onSave(value) !== false) return;
              break;
            case "save-commit":
              if (typeof value === "string" && !jsonError(value) && saveAndCommit(value)) return;
              break;
            case "set-null":
              if (onSetNull && onSetNull() !== false) return;
              break;
            default:
              setNativeCloseRequested(true);
              return;
          }
          // The action closed its window before the owner could validate and stage it.
          reopenNative();
        }}
      >
        <Dialog open onOpenChange={guard.onOpenChange}>
          <DialogContent
            {...guard.contentProps}
            data-scope="grid-edit"
            className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              ref.current?.focus({ preventScroll: true });
            }}
            // The grid takes focus back itself once the editor closes.
            onCloseAutoFocus={(e) => e.preventDefault()}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <DialogHeader>
              <DialogTitle className="text-sm">{`Edit JSON — ${col.name} (${col.dataType})`}</DialogTitle>
              <DialogDescription className="sr-only">
                Edit the JSON value. {saveHelp}
              </DialogDescription>
            </DialogHeader>
            <Textarea
              ref={ref}
              value={text}
              readOnly={restore.held}
              aria-label={`JSON value of ${col.name}`}
              aria-invalid={error ? true : undefined}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                if (!restore.isHeld()) setText(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (isSaveKey(e.nativeEvent)) {
                  e.preventDefault();
                  if (!e.repeat && !error) saveAndCommit(text);
                } else if (
                  e.key === "Tab" &&
                  !e.shiftKey &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  !e.altKey
                ) {
                  e.preventDefault();
                  if (!restore.isHeld()) insertAtCaret(e.currentTarget, "  ");
                } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  save();
                }
              }}
              className="[field-sizing:fixed] min-h-32 flex-1 resize-none font-mono text-xs leading-5 md:text-xs"
            />
            <div
              role={error ? "alert" : undefined}
              className={cn(
                "min-h-4 truncate text-xs",
                error ? "text-error" : "text-muted-foreground",
              )}
              title={error ?? undefined}
            >
              {error ?? "Valid JSON"}
            </div>
            <DialogFooter className="items-center sm:justify-between">
              <div className="flex gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!error || restore.held}
                  onClick={() => reformat(2)}
                >
                  Format
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!error || restore.held}
                  onClick={() => reformat(null)}
                >
                  Minify
                </Button>
              </div>
              <div className="flex gap-1.5">
                <Button variant="outline" size="sm" onClick={guard.requestClose}>
                  Cancel
                </Button>
                {onSetNull && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={restore.held}
                    onClick={() => {
                      if (!restore.isHeld()) onSetNull();
                    }}
                  >
                    Set NULL
                  </Button>
                )}
                <Button size="sm" disabled={!!error || restore.held} onClick={save}>
                  Save
                  {hasSaveShortcut && <KbdHint combo={saveCombo} />}
                </Button>
              </div>
            </DialogFooter>
            {/* Inside the content, whose handlers keep its keys and clicks away from the grid. */}
          </DialogContent>
        </Dialog>
      </NativePromptGate>
      {guard.confirm}
    </>
  );
}
