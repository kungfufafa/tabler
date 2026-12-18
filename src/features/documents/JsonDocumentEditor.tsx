import { useMemo, useRef, useState, type ReactNode } from "react";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { reformatJson } from "@/features/datagrid/editors/json";
import { commitTabSoon, isSaveKey } from "@/features/datagrid/editors/saveKey";
import { insertAtCaret } from "@/features/datagrid/editors/useGrabFocus";
import { useDraftWork, useRestoreEditGuard } from "@/features/datagrid/useDraftWork";
import { comboFromEvent } from "@/lib/keys/combo";
import { radioGroupKeyDown } from "@/lib/radioKeys";
import { cn } from "@/lib/utils";
import {
  documentChanges,
  MISSING,
  PLAIN_JSON,
  sameValue,
  type DocumentFields,
  type DocumentFormat,
} from "./formats";

const SAVE_SHORTCUT = "Mod+Enter";

interface DocumentDraft {
  text: string;
  original: DocumentFields;
  /** Parsed values before changing formats, for values that print alike in the new format. */
  formatBaseline?: DocumentFields;
  /** Shows a staged value until its new source snapshot arrives. */
  stagedAgainst?: DocumentFields;
}

function fieldValue(fields: DocumentFields, name: string) {
  return (Object.hasOwn(fields, name) ? fields[name] : undefined) ?? MISSING;
}

/**
 * A document of a document store (a MongoDB document, an Elasticsearch `_source`, a DynamoDB
 * item) as editable JSON, shared by the lanes that have one (critique B4): each configures it
 * through its props, the formats it offers (`formats.ts`: relaxed Extended JSON, plain JSON,
 * DynamoDB JSON with its plain toggle) and the `toolbar` and `footer` slots; the mongodb lane
 * asks for changes to the editor itself.
 *
 * A field the document lacks is not shown, and stays missing unless the user writes it; `null`
 * is NULL. Save hands over only the fields that changed (a removed one as `Other{missing}`, when
 * the lane can unset fields), so the staged change touches nothing else.
 */
export function JsonDocumentEditor({
  document,
  formats = [PLAIN_JSON],
  readOnlyFields,
  canRemoveFields = false,
  readOnly = false,
  label = "Document",
  saveLabel = "Save",
  onSave,
  onCancel,
  validateChanges,
  toolbar,
  footer,
  className,
}: {
  /** The document as loaded, its missing fields as `Other{missing}`. */
  document: DocumentFields;
  /** The formats offered, the first shown first; more than one shows a toggle. */
  formats?: readonly DocumentFormat[];
  /** Fields that cannot change (`_id`, a key attribute). */
  readOnlyFields?: readonly string[];
  /** Whether removing a field from the text unsets it (else it is refused). */
  canRemoveFields?: boolean;
  readOnly?: boolean;
  /** The text area's accessible name. */
  label?: string;
  saveLabel?: string;
  /** The changed fields; absent when the document cannot be edited. */
  onSave?: (changes: DocumentFields) => boolean | void;
  onCancel?: () => void;
  /** Driver-specific validation of changed fields before enabling Save. */
  validateChanges?: (changes: DocumentFields) => string | undefined;
  /** The lane's own controls, after the format toggle. */
  toolbar?: ReactNode;
  /** The lane's own lines, above the buttons. */
  footer?: ReactNode;
  className?: string;
}) {
  const first = formats[0] ?? PLAIN_JSON;
  const [format, setFormat] = useState<DocumentFormat>(first);
  const [draft, setDraft] = useState<DocumentDraft | null>(null);
  const [rejected, setRejected] = useState(false);
  const receipt = useRef<DocumentDraft | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const restore = useRestoreEditGuard();
  const editable = !readOnly && !restore.held && onSave !== undefined;
  const input = draft?.stagedAgainst && draft.stagedAgainst !== document ? null : draft;
  const original = input?.original ?? document;
  const current = input?.stagedAgainst ? original : document;
  const originalText = useMemo(() => format.write(original), [format, original]);
  const currentText = useMemo(() => format.write(current), [format, current]);

  const read = useMemo(
    () => format.read(input?.text ?? currentText, input?.formatBaseline ?? original),
    [format, input, currentText, original],
  );
  const result = useMemo(() => {
    if ("error" in read) return read;
    const edited = documentChanges(original, read.fields, { readOnlyFields, canRemoveFields });
    if ("error" in edited) return edited;
    const touched = Object.entries(edited.changes).filter(
      ([name, value]) => !sameValue(fieldValue(current, name), value),
    );
    const conflict = touched.find(
      ([name]) => !sameValue(fieldValue(current, name), fieldValue(original, name)),
    );
    if (conflict)
      return {
        error: `${JSON.stringify(conflict[0])} changed while you were editing. Press Escape to reload the document.`,
      };
    const changes = Object.fromEntries(touched);
    const error = validateChanges?.(changes);
    return error ? { error } : { changes };
  }, [read, original, current, readOnlyFields, canRemoveFields, validateChanges]);
  const error = "error" in result ? result.error : undefined;
  const changed = "changes" in result ? Object.keys(result.changes).length : 0;
  const dirty = input !== null && (!!error || changed > 0);
  const shown = dirty || originalText === currentText ? input : null;
  const text = shown?.text ?? currentText;
  const status = error ?? (dirty && rejected ? "Could not stage this document. Try again." : null);

  const changeText = (next: string) => {
    if (restore.isHeld()) return;
    setRejected(false);
    setDraft({
      text: next,
      original: shown?.original ?? current,
      formatBaseline: shown?.formatBaseline,
    });
  };
  const revert = () => {
    setRejected(false);
    setDraft(null);
  };

  const save = (): boolean => {
    if (!dirty || receipt.current === input) return true;
    if (!editable || restore.isHeld() || "error" in result) return false;
    receipt.current = input;
    if (onSave?.(result.changes) === false) {
      receipt.current = null;
      setRejected(true);
      return false;
    }
    const staged = { ...document, ...result.changes };
    setRejected(false);
    setDraft({ text: format.write(staged), original: staged, stagedAgainst: document });
    return true;
  };
  useDraftWork(
    dirty,
    label.toLowerCase(),
    () => {
      if (save()) return true;
      ref.current?.focus({ preventScroll: true });
      return false;
    },
    "inspector",
  );
  const switchTo = (next: DocumentFormat) => {
    if (next === format || "error" in read) return;
    setDraft(
      shown ? { ...shown, text: next.write(read.fields), formatBaseline: read.fields } : null,
    );
    setFormat(next);
  };
  const reformat = (indent: number | null) => {
    if (!("error" in read)) changeText(reformatJson(text, indent));
    ref.current?.focus();
  };

  return (
    <div className={cn("flex min-h-0 flex-col gap-2", className)}>
      <div className="flex flex-wrap items-center gap-1.5">
        {formats.length > 1 && (
          <div role="radiogroup" aria-label="Format" className="flex items-center gap-1">
            {formats.map((f) => (
              <Button
                key={f.id}
                type="button"
                size="sm"
                variant={f === format ? "secondary" : "ghost"}
                role="radio"
                aria-checked={f === format}
                tabIndex={f === format ? 0 : -1}
                disabled={f !== format && "error" in read}
                title={f !== format && "error" in read ? "Fix the document first" : undefined}
                onKeyDown={radioGroupKeyDown}
                onClick={() => switchTo(f)}
              >
                {f.label}
              </Button>
            ))}
          </div>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={"error" in read}
          onClick={() => reformat(2)}
        >
          Format
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={"error" in read}
          onClick={() => reformat(null)}
        >
          Minify
        </Button>
        {toolbar}
      </div>
      <Textarea
        ref={ref}
        value={text}
        readOnly={!editable}
        data-scope={editable || dirty ? "grid-edit" : undefined}
        data-local-shortcut={editable ? SAVE_SHORTCUT : undefined}
        aria-label={label}
        aria-invalid={status ? true : undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => changeText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape" && dirty) {
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) revert();
          } else if (!editable) return;
          else if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            insertAtCaret(e.currentTarget, "  ");
          } else if (comboFromEvent(e.nativeEvent) === SAVE_SHORTCUT) {
            e.preventDefault();
            if (!e.repeat) save();
          } else if (isSaveKey(e.nativeEvent)) {
            e.preventDefault();
            if (!e.repeat) commitTabSoon(save);
          }
        }}
        className="[field-sizing:fixed] min-h-32 flex-1 resize-y rounded-md font-mono text-xs leading-5 md:text-xs"
      />
      <div
        role={status ? "alert" : undefined}
        className={cn("min-h-4 truncate text-xs", status ? "text-error" : "text-muted-foreground")}
        title={status ?? undefined}
      >
        {status ??
          (changed === 0 ? "No changes" : `${changed} changed field${changed === 1 ? "" : "s"}`)}
      </div>
      {footer}
      {(editable || onCancel) && (
        <div className="flex justify-end gap-2">
          {onCancel && (
            <Button type="button" variant="outline" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          )}
          {editable && (
            <Button type="button" size="sm" disabled={!!error || changed === 0} onClick={save}>
              {saveLabel}
              <KbdHint combo={SAVE_SHORTCUT} />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
