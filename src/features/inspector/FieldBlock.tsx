import { insertNewline } from "@codemirror/commands";
import { searchPanelOpen } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import {
  ArrowDownAZ,
  Binary,
  Braces,
  ChevronsUpDown,
  Copy,
  Ellipsis,
  KeyRound,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Kbd } from "@/components/Kbd";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { jsonError, reformatJson } from "@/features/datagrid/editors/json";
import { useLacksFields } from "@/features/datagrid/lacksFields";
import { JsonEditorDialog } from "@/features/datagrid/editors/JsonEditorDialog";
import { CodeView } from "@/features/datagrid/quicklook/CodeView";
import { readSortKeys, writeSortKeys } from "@/features/datagrid/quicklook/jsonPrefs";
import { sortJsonKeys } from "@/features/datagrid/quicklook/jsonTree";
import { detectLanguage, type ValueLanguage } from "@/features/datagrid/quicklook/languages";
import { choiceKeyOf, choicesFor, NULL_CHOICE } from "@/features/datagrid/editors/registry";
import { commitTabSoon } from "@/features/datagrid/editors/saveKey";
import { NOW_KINDS, NOW_LABEL, nowValue } from "@/features/datagrid/setValue";
import { acceptsEmpty, type GridColumn } from "@/features/datagrid/types";
import { useDraftWork, useRestoreEditGuard } from "@/features/datagrid/useDraftWork";
import { focusActiveGrid } from "@/features/palette/focus";
import type { Value } from "@/lib/ipc";
import { comboFromEvent } from "@/lib/keys/combo";
import { windowsChrome } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { decodeBytesText, editText, formatBytes, hasLineBreak, valuesEqual } from "@/lib/values";
import { copy } from "./copy";
import {
  clearedPlaceholder,
  copyText,
  fieldText,
  focusDetailsField,
  isChoiceColumn,
  parseFieldText,
  placeholderOf,
  TEXTAREA_KINDS,
} from "./fields";

/** Bytes of a blob decoded for the text shown in its read-only box, and how many characters show. */
const BLOB_TEXT_BYTES = 4096;
const BLOB_TEXT_CHARS = 40;

/** The value box: an input-like, monospace 12px field on the panel's darker background. */
const BOX = cn(
  "border-border bg-surface text-foreground block w-full min-w-0 rounded-md border px-2 font-mono text-[12px] leading-[18px] outline-none",
  "placeholder:text-null placeholder:italic",
  "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-2",
);

export interface FieldBlockProps {
  col: GridColumn;
  value: Value;
  /** Identity of the inspected row: when it changes, an unstaged draft is dropped. */
  rowKey: string;
  /** The grid's focused column (highlighted). */
  focused: boolean;
  /** Hidden in the grid (shown muted). */
  hidden: boolean;
  /** Holds a staged edit (highlighted value). */
  changed: boolean;
  /** Bulk edit: the selected rows hold different values here ("Multiple values"). */
  mixed?: boolean;
  /** Stages a value into this field. False keeps the draft available for retry. */
  onEdit?: (value: Value) => boolean | void;
  /** Shows this field in the Cell view (hex dump, full blob load). */
  onViewCell: () => void;
}

/**
 * One field of the Details view: the column name (with a key for primary keys) and its type on a
 * header line, the value in an input-like box below. Editable boxes stage their value like an
 * inline grid edit: ↩ (⌘↩ once the text spans lines), blur, or a click elsewhere commits; ⎋
 * reverts; ⌘S commits the field first and then the whole tab. Invalid text shows an error and is
 * not staged. Every text-like field (text, JSON, XML, enum, set, array, spatial and other values)
 * is a CodeMirror (the Quick Look Editor's, compact): it grows with its text, has syntax colours,
 * multiple carets (⌘-click, ⌃⇧↑ / ⌃⇧↓) and ⌘F search and replace, and a one-line value is
 * committed by a plain ↩ (⌥↩ adds a line) like a native box. Numbers, dates, UUIDs and the like
 * stay plain one-line inputs.
 */
export function FieldBlock({
  col,
  value,
  rowKey,
  focused,
  hidden,
  changed,
  mixed = false,
  onEdit,
  onViewCell,
}: FieldBlockProps) {
  const lacksFields = useLacksFields();
  const restore = useRestoreEditGuard();
  /** The field's "Pretty JSON" (on: valid JSON shows indented; off: as stored). */
  const [prettyJson, setPrettyJson] = useState(true);
  /** "Sort keys" (remembered): the stored JSON's object entries in key order, for display only. */
  const [sortKeys, setSortKeys] = useState(() => readSortKeys("details"));
  const sortable = useMemo(
    () => !mixed && value.t === "json" && jsonError(value.v) === null,
    [mixed, value],
  );
  const base = useMemo(() => {
    const text = mixed ? "" : prettyJson ? fieldText(value) : editText(value);
    return sortKeys && sortable ? sortJsonKeys(text) : text;
  }, [mixed, prettyJson, value, sortKeys, sortable]);
  const [seenRowKey, setSeenRowKey] = useState(rowKey);
  const [editDraft, setEditDraft] = useState<{
    text: string;
    original: Value;
    mixed: boolean;
  } | null>(null);
  const [validationError, setError] = useState<string | null>(null);
  const [jsonRowKey, setJsonRowKey] = useState<string | null>(null);
  // Never carry a draft into a different row or bulk selection.
  if (seenRowKey !== rowKey) {
    setSeenRowKey(rowKey);
    setEditDraft(null);
    setError(null);
  }
  const blockRef = useRef<HTMLDivElement>(null);
  const draftStaged = useRef(false);

  const editable = !!onEdit;
  const jsonOpen = (editable || restore.held) && jsonRowKey === rowKey;
  // The native editor can answer after the Inspector has published a different row.
  if (jsonRowKey !== null && !jsonOpen) setJsonRowKey(null);
  const isBytes = value.t === "bytes" && !mixed;
  const typeable = editable && col.kind !== "bytes" && !isBytes;
  const draft = editDraft?.text ?? null;
  const text = draft ?? base;
  const dirty = editDraft !== null && text !== base;
  const conflict = dirty && (editDraft.mixed !== mixed || !valuesEqual(editDraft.original, value));
  const error = conflict
    ? "This value changed while you were editing. Press Escape to see the updated value."
    : validationError;
  const hasDraft = (typeable || restore.held) && dirty;
  const multiline = col.kind === "json" || hasLineBreak(text) || hasLineBreak(base);
  /** The text-like kinds are a CodeMirror; the others a one-line input. */
  const useCode = TEXTAREA_KINDS.has(col.kind);
  const truncatedBlob = value.t === "bytes" && value.v.truncated;
  /** A blob that is text: its start, for the read-only box (the Cell view has all of it). */
  const blobText = useMemo(() => {
    if (value.t !== "bytes" || mixed) return null;
    const decoded = decodeBytesText(value.v.base64, BLOB_TEXT_BYTES, value.v.truncated);
    const flat = decoded?.replace(/\s+/g, " ").trim();
    if (!flat) return null;
    const chars = Array.from(flat);
    const cut =
      chars.length > BLOB_TEXT_CHARS || value.v.truncated || value.v.len > BLOB_TEXT_BYTES;
    return chars.slice(0, BLOB_TEXT_CHARS).join("") + (cut ? "…" : "");
  }, [value, mixed]);
  // JSON / XML are coloured (TablePlus b300), a one-line document too.
  const language = useMemo<ValueLanguage | null>(
    () => (!mixed && useCode ? detectLanguage(col.kind, col.dataType, text) : null),
    [mixed, useCode, col.kind, col.dataType, text],
  );
  /** JSON this field could format / minify (its stored text, or the draft). */
  const jsonText =
    !mixed && (col.kind === "json" || value.t === "json") && jsonError(text) === null;

  const changeSort = (next: boolean) => {
    setSortKeys(next);
    writeSortKeys("details", next);
  };

  const stage = (v: Value): boolean => {
    if (restore.isHeld() || conflict || onEdit?.(v) === false) return false;
    setEditDraft(null);
    setError(null);
    return true;
  };
  /** Stages a valid draft. A rejected edit stays in the field. */
  const commit = (): boolean => {
    if (draft === null || draftStaged.current) return true;
    if (restore.isHeld() || conflict) return false;
    if (draft === base) {
      setEditDraft(null);
      setError(null);
      return true;
    }
    const result = parseFieldText(col, draft, value, lacksFields);
    if (!result.ok) {
      setError(result.error);
      return false;
    }
    // Pointer down, blur and a navigation guard can see the same draft before React clears it.
    draftStaged.current = true;
    if (stage(result.value)) return true;
    draftStaged.current = false;
    return false;
  };
  useDraftWork(
    hasDraft,
    col.name,
    () => {
      if (commit()) return true;
      focusDetailsField(blockRef.current);
      return false;
    },
    "inspector",
  );
  const changeDraft = (next: string) => {
    if (restore.isHeld()) return;
    draftStaged.current = false;
    setEditDraft((previous) =>
      next === base
        ? null
        : { text: next, original: previous?.original ?? value, mixed: previous?.mixed ?? mixed },
    );
    setError(null);
  };
  const revert = () => {
    setEditDraft(null);
    setError(null);
  };
  /** Saves and closes the JSON editor once the field accepts its text. */
  const applyJson = (t: string): boolean => {
    if (restore.isHeld()) return false;
    if (t === base) {
      revert();
    } else {
      const result = parseFieldText(col, t, value, lacksFields);
      if (!result.ok) {
        setError(result.error);
        return false;
      }
      if (!stage(result.value)) return false;
    }
    setJsonRowKey(null);
    return true;
  };

  // A click outside the field (a grid row, the toolbar's Commit…) stages the draft BEFORE that
  // click's own handlers run: selecting another row re-targets this panel, and blur comes too late.
  const commitRef = useRef(commit);
  useLayoutEffect(() => {
    commitRef.current = commit;
  });
  useEffect(() => {
    if (!dirty) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && blockRef.current?.contains(e.target)) return;
      commitRef.current();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [dirty]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const combo = comboFromEvent(e.nativeEvent);
    if (combo === "Mod+S") {
      // The box's `grid-edit` scope keeps the global ⌘S away; stage first, then commit the tab
      // once it has re-rendered with the new change.
      e.preventDefault();
      if (!e.repeat) commitTabSoon(commit);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (draft !== null || error) revert();
      else focusActiveGrid();
    } else if (e.key === "Enter") {
      // A one-line input: ↩ (and ⌘↩) stages.
      e.preventDefault();
      commit();
    }
  };

  /** The keys of the CodeMirror box: ⌘S, ⎋ and ↩ as in the native ones (stage, revert, stage). */
  const onCodeKeyDown = (e: KeyboardEvent, view: EditorView): boolean => {
    const combo = comboFromEvent(e);
    if (combo === "Mod+S") {
      e.preventDefault();
      if (!e.repeat) commitTabSoon(commit);
      return true;
    }
    if (e.key === "Escape") {
      // An open search panel and several carets take the first ⎋ (CodeMirror closes / collapses).
      if (searchPanelOpen(view.state) || view.state.selection.ranges.length > 1) return false;
      e.preventDefault();
      if (draft !== null || error) revert();
      else focusActiveGrid();
      return true;
    }
    if (e.key === "Enter") {
      if (combo === "Mod+Enter") {
        e.preventDefault();
        commit();
        return true;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        // ⌥↩ — a line break (like a macOS text field); the box turns multi-line.
        e.preventDefault();
        return insertNewline(view);
      }
      if (!multiline) {
        // A one-line value: ↩ stages, like the native boxes. Once it spans lines a plain ↩ is a
        // line break (CodeMirror's) and ⌘↩ stages.
        e.preventDefault();
        commit();
        return true;
      }
    }
    return false;
  };
  const onReadOnlyCodeKeyDown = (e: KeyboardEvent, view: EditorView): boolean => {
    if (e.key !== "Escape") return false;
    if (searchPanelOpen(view.state) || view.state.selection.ranges.length > 1) return false;
    focusActiveGrid();
    return true;
  };

  const placeholder = mixed
    ? "Multiple values"
    : draft !== null && draft !== base
      ? clearedPlaceholder(col)
      : placeholderOf(value);
  const boxClass = cn(
    BOX,
    changed && "bg-changed",
    error && "border-error focus-visible:border-error focus-visible:ring-error/30",
  );
  const label = col.name;

  let box: React.ReactNode;
  if (isBytes) {
    box = (
      <div
        className={cn(
          BOX,
          "flex items-center gap-2",
          windowsChrome ? "h-6" : "h-7",
          changed && "bg-changed",
        )}
        title={truncatedBlob ? "Only a preview is loaded" : undefined}
      >
        <Binary className="text-muted-foreground size-3 shrink-0" />
        {blobText !== null && (
          <span
            data-testid="field-blob-text"
            className="selectable min-w-0 flex-1 truncate"
            title={blobText}
          >
            {blobText}
          </span>
        )}
        <span
          className={cn(
            "text-muted-foreground selectable truncate",
            blobText !== null ? "shrink-0 font-sans text-xs" : "min-w-0 flex-1",
          )}
        >
          {formatBytes(value.v.len)} binary{truncatedBlob ? " (preview)" : ""}
        </span>
        <button
          type="button"
          onClick={onViewCell}
          aria-label={`Show ${col.name} in the Cell view`}
          title="Hex dump and full value in the Cell view"
          className="text-brand-foreground focus-visible:ring-ring/50 shrink-0 rounded-sm font-sans text-xs outline-none hover:underline focus-visible:ring-2"
        >
          View
        </button>
      </div>
    );
  } else if (mixed && col.kind === "bytes") {
    box = (
      <div
        className={cn(
          BOX,
          "text-muted-foreground flex items-center",
          windowsChrome ? "h-6" : "h-7",
        )}
      >
        Multiple values
      </div>
    );
  } else if (typeable && isChoiceColumn(col)) {
    box = (
      <ChoiceBox
        col={col}
        value={value}
        mixed={mixed}
        className={boxClass}
        onPick={(v) => v && stage(v)}
      />
    );
  } else {
    box = useCode ? (
      <CodeView
        compact
        text={text}
        wrap
        label={label}
        language={language}
        placeholder={placeholder}
        invalid={!!error}
        readOnly={!typeable || restore.held}
        allowChange={() => !restore.isHeld()}
        // Keeps the grid's shortcuts (⌘Z, ⌘S…) off a box being typed in, like the native ones.
        shortcutScope={typeable ? "grid-edit" : "global"}
        onChange={
          typeable
            ? (t) => {
                // What the user typed; the document following a new value is not an edit.
                if (t === text) return;
                changeDraft(t);
              }
            : undefined
        }
        onKeyDown={typeable ? onCodeKeyDown : onReadOnlyCodeKeyDown}
        onBlur={
          typeable
            ? () => {
                if (draft !== null) commit();
              }
            : undefined
        }
        className={cn(
          "bg-surface focus-within:border-ring focus-within:ring-ring/50 w-full min-w-0 font-mono focus-within:ring-2",
          windowsChrome ? "min-h-6" : "min-h-7",
          changed && "bg-changed [&_.cm-editor]:bg-transparent",
          error && "border-error focus-within:border-error focus-within:ring-error/30",
        )}
      />
    ) : (
      <input
        value={text}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        readOnly={!typeable || restore.held}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        // Keeps grid shortcuts (⌘Z, ⌘S…) off a box being typed in; see `onKeyDown` for ⌘S.
        data-scope={typeable ? "grid-edit" : undefined}
        onChange={(e) => changeDraft(e.target.value)}
        onKeyDown={
          typeable
            ? onKeyDown
            : (e) => {
                if (e.key === "Escape") focusActiveGrid();
              }
        }
        onBlur={
          typeable
            ? () => {
                if (draft !== null) commit();
              }
            : undefined
        }
        className={cn(boxClass, "tabular-nums", windowsChrome ? "h-6" : "h-7")}
      />
    );
  }

  const saveCombo = multiline ? "Mod+Enter" : "Enter";
  return (
    <div
      ref={blockRef}
      role="listitem"
      data-details-draft={hasDraft || undefined}
      data-focused={focused || undefined}
      onKeyDownCapture={(e) => {
        // Escape can dismiss Find, revert a draft or move back to the grid. Each takes a press.
        if (e.key !== "Escape" || !e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      className={cn(
        "group/field relative rounded-md pt-1",
        windowsChrome ? "px-1 pb-1" : "px-2 pb-2",
        focused &&
          "bg-brand-soft before:bg-brand before:pointer-events-none before:absolute before:inset-y-3 before:left-0 before:w-0.5 before:rounded-full",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-1 text-[12px] leading-4",
          windowsChrome ? "h-5" : "h-6",
        )}
      >
        {col.isPk && (
          <KeyRound className="text-warning size-3 shrink-0" aria-label="Primary key" role="img" />
        )}
        <span
          className={cn("min-w-0 truncate font-medium", hidden && "text-muted-foreground")}
          title={`${col.name} · ${col.dataType}${col.nullable ? "" : " · not null"}${col.editable ? "" : " · read-only"}`}
        >
          {col.name}
        </span>
        {hidden && (
          <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 text-[10px] leading-none font-medium">
            hidden
          </span>
        )}
        <span className="flex-1" />
        <span className="text-muted-foreground max-w-[50%] shrink-0 truncate font-mono text-xs">
          {col.dataType}
        </span>
        {editable ? (
          <FieldMenu
            col={col}
            value={value}
            mixed={mixed}
            canCopy={!truncatedBlob && !mixed}
            onStage={stage}
            onCopy={() => copy(copyText(value))}
            onEditJson={() => {
              if (!restore.isHeld()) setJsonRowKey(rowKey);
            }}
            onViewCell={onViewCell}
            json={
              jsonText
                ? {
                    pretty: prettyJson,
                    onPrettyChange: setPrettyJson,
                    sort: sortKeys,
                    onSortChange: sortable ? changeSort : undefined,
                    // Format / Minify change the JSON itself (staged like an edit).
                    onReformat: typeable
                      ? (indent) => {
                          const next = reformatJson(text, indent);
                          if (next === editText(value)) return revert();
                          const result = parseFieldText(col, next, value, lacksFields);
                          if (result.ok) stage(result.value);
                        }
                      : undefined,
                  }
                : undefined
            }
          />
        ) : (
          <>
            {sortable && (
              <button
                type="button"
                aria-label={`Sort keys in ${col.name}`}
                aria-pressed={sortKeys}
                title={sortKeys ? "Show the keys as stored" : "Sort keys"}
                onClick={() => changeSort(!sortKeys)}
                className={cn(
                  "hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex size-4 shrink-0 items-center justify-center rounded opacity-60 outline-none group-hover/field:opacity-100 focus-visible:opacity-100 focus-visible:ring-2",
                  sortKeys ? "text-brand-foreground" : "text-muted-foreground",
                )}
              >
                <ArrowDownAZ className="size-3" />
              </button>
            )}
            {jsonText && (
              <button
                type="button"
                aria-label={`Pretty JSON in ${col.name}`}
                aria-pressed={prettyJson}
                title={prettyJson ? "Show the JSON as stored" : "Pretty JSON"}
                onClick={() => setPrettyJson(!prettyJson)}
                className={cn(
                  "hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex size-4 shrink-0 items-center justify-center rounded opacity-60 outline-none group-hover/field:opacity-100 focus-visible:opacity-100 focus-visible:ring-2",
                  prettyJson ? "text-brand-foreground" : "text-muted-foreground",
                )}
              >
                <Braces className="size-3" />
              </button>
            )}
            <button
              type="button"
              aria-label={`Copy ${col.name}`}
              title={truncatedBlob ? "Only a preview is loaded" : "Copy value"}
              disabled={truncatedBlob}
              onClick={() => copy(copyText(value))}
              className="text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex size-4 shrink-0 items-center justify-center rounded opacity-0 outline-none group-hover/field:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 disabled:opacity-0"
            >
              <Copy className="size-3" />
            </button>
          </>
        )}
      </div>
      {box}
      {error ? (
        <p role="alert" className="text-error selectable mt-1 text-xs leading-4">
          {error}
        </p>
      ) : (
        dirty && (
          <p className="text-muted-foreground mt-1 text-xs leading-4">
            <Kbd combo={saveCombo} className="mr-0.5 align-middle" /> to stage ·{" "}
            <Kbd combo="Escape" className="mx-0.5 align-middle" /> to revert
          </p>
        )
      )}
      {jsonOpen && (
        <JsonEditorDialog
          col={col}
          initialText={text}
          onCancel={() => setJsonRowKey(null)}
          onSetNull={
            col.nullable
              ? () => {
                  if (!stage({ t: "null" })) return false;
                  setJsonRowKey(null);
                  return true;
                }
              : undefined
          }
          onSave={applyJson}
        />
      )}
    </div>
  );
}

const NO_CHOICE = "\u0000unselected";

/** bool / enum box: a native picker; choosing stages at once. */
function ChoiceBox({
  col,
  value,
  mixed = false,
  className,
  onPick,
}: {
  col: GridColumn;
  value: Value;
  /** Bulk edit with differing values: nothing is picked yet. */
  mixed?: boolean;
  className: string;
  onPick: (value: Value | null) => void;
}) {
  const lacksFields = useLacksFields();
  const choices = useMemo(() => choicesFor(col), [col]);
  const key = mixed ? null : choiceKeyOf(value, choices);
  const isNullish = mixed || value.t === "null" || value.t === "default";
  return (
    <div className="relative">
      <select
        aria-label={col.name}
        value={key ?? NO_CHOICE}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked === NO_CHOICE) return;
          if (picked === NULL_CHOICE) return onPick({ t: "null" });
          const result = parseFieldText(col, picked, value, lacksFields);
          onPick(result.ok ? result.value : null);
        }}
        className={cn(
          className,
          "appearance-none pr-6",
          windowsChrome ? "h-6" : "h-7",
          isNullish && "text-null italic",
        )}
      >
        {key === null && (
          <option value={NO_CHOICE} disabled>
            {mixed
              ? "Multiple values"
              : value.t === "default"
                ? "DEFAULT"
                : value.t === "null"
                  ? "NULL"
                  : editText(value)}
          </option>
        )}
        {choices.map((c) => (
          <option key={c.key} value={c.key}>
            {c.key === "" ? "Empty string" : c.label}
          </option>
        ))}
      </select>
      <ChevronsUpDown className="text-muted-foreground pointer-events-none absolute top-1/2 right-1.5 size-3 -translate-y-1/2" />
    </div>
  );
}

/**
 * The ⋯ menu of an editable field: Set NULL / EMPTY / DEFAULT / NOW() (dates and times), JSON
 * editor, copy, Cell view.
 */
function FieldMenu({
  col,
  value,
  mixed = false,
  canCopy,
  onStage,
  onCopy,
  onEditJson,
  onViewCell,
  json,
}: {
  col: GridColumn;
  value: Value;
  /** Bulk edit with differing values: every Set item applies. */
  mixed?: boolean;
  canCopy: boolean;
  onStage: (value: Value) => void;
  onCopy: () => void;
  onEditJson: () => void;
  onViewCell: () => void;
  /** A JSON value: the Pretty JSON toggle, Sort keys, and Format / Minify (editable fields). */
  json?: {
    pretty: boolean;
    onPrettyChange: (pretty: boolean) => void;
    /** Sort keys (display only); the item is offered when there is a handler. */
    sort: boolean;
    onSortChange?: (sort: boolean) => void;
    onReformat?: (indent: number | null) => void;
  };
}) {
  const isEmpty = !mixed && value.t === "text" && value.v === "";
  const now = NOW_KINDS.has(col.kind);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`${col.name} options`}
          title="Field options"
          className="text-muted-foreground hover:text-foreground hover:bg-accent data-[state=open]:bg-accent data-[state=open]:text-foreground focus-visible:ring-ring/50 flex h-4 w-5 shrink-0 items-center justify-center rounded opacity-60 outline-none group-hover/field:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 data-[state=open]:opacity-100"
        >
          <Ellipsis className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-40" data-row-details="">
        {col.nullable && (
          <DropdownMenuItem
            disabled={!mixed && value.t === "null"}
            onSelect={() => onStage({ t: "null" })}
          >
            Set NULL
          </DropdownMenuItem>
        )}
        {acceptsEmpty(col) && (
          <DropdownMenuItem disabled={isEmpty} onSelect={() => onStage({ t: "text", v: "" })}>
            Set EMPTY
          </DropdownMenuItem>
        )}
        {col.hasDefault && (
          <DropdownMenuItem
            disabled={!mixed && value.t === "default"}
            onSelect={() => onStage({ t: "default" })}
          >
            Set DEFAULT
          </DropdownMenuItem>
        )}
        {now && (
          <DropdownMenuItem
            onSelect={() => {
              const v = nowValue(col.kind);
              if (v) onStage(v);
            }}
          >
            Set {NOW_LABEL}
          </DropdownMenuItem>
        )}
        {col.kind === "json" && (
          <DropdownMenuItem onSelect={onEditJson}>Edit JSON…</DropdownMenuItem>
        )}
        {json && (
          <>
            <DropdownMenuCheckboxItem
              checked={json.pretty}
              onCheckedChange={(v) => json.onPrettyChange(v === true)}
            >
              Pretty JSON
            </DropdownMenuCheckboxItem>
            {json.onSortChange && (
              <DropdownMenuCheckboxItem
                checked={json.sort}
                onCheckedChange={(v) => json.onSortChange?.(v === true)}
              >
                Sort Keys
              </DropdownMenuCheckboxItem>
            )}
            {json.onReformat && (
              <>
                <DropdownMenuItem onSelect={() => json.onReformat?.(2)}>
                  Format JSON
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => json.onReformat?.(null)}>
                  Minify JSON
                </DropdownMenuItem>
              </>
            )}
          </>
        )}
        {(col.nullable ||
          acceptsEmpty(col) ||
          col.hasDefault ||
          now ||
          col.kind === "json" ||
          !!json) && <DropdownMenuSeparator />}
        <DropdownMenuItem disabled={!canCopy} onSelect={onCopy}>
          Copy Value
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onViewCell}>Show in Cell View</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
