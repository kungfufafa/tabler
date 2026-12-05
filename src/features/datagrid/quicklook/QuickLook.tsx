import {
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  PictureInPicture2,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { base64Head, hexDump } from "@/features/inspector/hex";
import { parseFieldText } from "@/features/inspector/fields";
import { actions, type ActionId } from "@/features/palette/actions";
import { isCancelled, type Value } from "@/lib/ipc";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { formatCombo } from "@/lib/keys/combo";
import { KEYMAP } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { cellDisplay, decodeBytesText, editText, formatBytes } from "@/lib/values";
import { bytesHex } from "../cellText";
import { jsonError, reformatJson } from "../editors/json";
import { MapView } from "../geometry/GeometryView";
import { parseWkt } from "../geometry/wkt";
import type { GridColumn } from "../types";
import { sniffBase64Image } from "./bytes";
import { useLacksFields } from "../lacksFields";
import { floatPanel, type FloatBox } from "./floatPanel";
import { useDraftWork } from "../useDraftWork";
import { CodeView } from "./CodeView";
import { Seg, Toggle } from "./controls";
import { readSortKeys, writeSortKeys } from "./jsonPrefs";
import { nodeSummary, parseJsonTree, sortJsonKeys, type JsonNode } from "./jsonTree";
import { detectLanguage } from "./languages";

/** The rows an FK cell points at (Quick Look's foreign-key viewer). */
export interface ReferencedRows {
  /** `schema.table` (or the table name). */
  table: string;
  columns: Array<{ name: string; dataType: string }>;
  rows: Value[][];
}

export interface QuickLookProps {
  column: GridColumn;
  value: Value;
  /** 1-based row number, shown in the title. */
  rowNumber?: number;
  /** Stages an edited value (editable tables only); absent = read-only. */
  onSave?: (value: Value) => void | boolean | Promise<void | boolean>;
  onClose: () => void;
  /** Loads the referenced row of an FK cell (`=` filter on the referenced column). */
  loadReferenced?: () => Promise<ReferencedRows>;
  /** Opens the referenced table filtered to the value. */
  onOpenReferenced?: (value: Value) => void;
  /** Loads a blob whose preview was cut off in full. */
  loadFull?: (signal: AbortSignal) => Promise<Value>;
  /**
   * A floating panel instead of a dialog (TablePlus's detached Quick Look): it stays open while
   * the grid is used, and the grid hands it the newly focused cell.
   */
  detached?: boolean;
  /** Shows the Detach button (the dialog becomes the floating panel). */
  onDetach?: () => void;
  /** Opens a fixed cell in a separate native window; false lets the browser mock detach it. */
  onOpenWindow?: (value: Value) => Promise<boolean>;
  /** The Quick Look editor is hosted by a resizable native window instead of a dialog/panel. */
  windowMode?: boolean;
  /** A replacement cell is waiting; stage this editor before switching the window to it. */
  replacementRequestId?: string | null;
  onReplacementReady?: (requestId: string, ok: boolean) => void;
  /**
   * Told whenever the editor holds an edit that was not saved (and `false` when it goes away), so
   * the grid does not hand a floating panel another cell while its edit would be lost.
   */
  onDirtyChange?: (dirty: boolean) => void;
}

/** Bytes shown in the hex view. */
const HEX_LIMIT = 64 * 1024;
/** Bytes decoded for the Text view. */
const TEXT_LIMIT = 64 * 1024;

type View = "value" | "referenced";
type JsonView = "json" | "tree";
type BytesView = "hex" | "base64" | "text";
type GeoView = "map" | "text";

/** One collapsible node of the JSON tree (objects and arrays open two levels deep). */
function TreeNode({ name, node, depth }: { name: string | null; node: JsonNode; depth: number }) {
  const [open, setOpen] = useState(depth < 2);
  const container = node.type === "object" || node.type === "array";
  const scalar = cn(
    node.type === "string" && "text-[color:var(--syn-string)]",
    node.type === "number" && "text-[color:var(--syn-number)]",
    (node.type === "boolean" || node.type === "null") && "text-[color:var(--syn-keyword)]",
  );
  const label = name !== null && <span className="text-foreground font-medium">{name}: </span>;
  if (!container)
    return (
      <div role="treeitem" aria-selected={false} className="pl-4 leading-5 whitespace-pre-wrap">
        {label}
        <span className={scalar}>{nodeSummary(node)}</span>
      </div>
    );
  const children =
    node.type === "object"
      ? node.entries.map((e, i) => ({ key: `${i}`, name: e.key, node: e.value }))
      : node.items.map((item, i) => ({ key: `${i}`, name: String(i), node: item }));
  return (
    <div role="treeitem" aria-expanded={open} aria-selected={false}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="hover:bg-row-hover focus-visible:ring-ring flex items-center rounded leading-5 outline-none focus-visible:ring-1 focus-visible:ring-inset"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {label}
        <span className="text-muted-foreground">{nodeSummary(node)}</span>
      </button>
      {open && (
        <div role="group" className="border-border ml-[7px] border-l pl-1">
          {children.map((c) => (
            <TreeNode key={c.key} name={c.name} node={c.node} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

function JsonTree({ text, sort }: { text: string; sort: boolean }) {
  const tree = useMemo(() => {
    try {
      // Sorted for display only: the text itself (and the staged value) stays as it is.
      return { node: parseJsonTree(sort ? sortJsonKeys(text) : text), error: null };
    } catch (e) {
      return { node: null, error: (e as Error).message };
    }
  }, [text, sort]);
  if (!tree.node) return <div className="text-error p-3 text-xs">Not valid JSON: {tree.error}</div>;
  return (
    <div
      role="tree"
      aria-label="JSON tree"
      className="border-border bg-surface selectable min-h-0 flex-1 overflow-auto rounded-md border p-2 font-mono text-[12px]"
    >
      <TreeNode name={null} node={tree.node} depth={0} />
    </div>
  );
}

/** An image blob (PNG, JPEG, GIF, WebP) shown as itself. */
function ImagePreview({ base64 }: { base64: string }) {
  const image = sniffBase64Image(base64);
  if (!image) return null;
  return (
    <div className="border-border bg-surface-2 flex max-h-64 shrink-0 items-center justify-center overflow-hidden rounded-md border p-2">
      <img
        src={`data:${image};base64,${base64}`}
        alt={`${image.slice(6).toUpperCase()} image preview`}
        className="max-h-60 max-w-full object-contain"
      />
    </div>
  );
}

function BytesBody({
  value,
  view,
  text,
  column,
}: {
  value: Extract<Value, { t: "bytes" }>;
  view: BytesView;
  /** The bytes decoded as text, when they are text (the Text view). */
  text: string | null;
  column: string;
}) {
  const { base64, len, truncated } = value.v;
  const dump = useMemo(() => {
    if (view !== "hex") return "";
    try {
      return hexDump(base64Head(base64, HEX_LIMIT));
    } catch {
      return "";
    }
  }, [base64, view]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {!truncated && <ImagePreview base64={base64} />}
      {view === "hex" ? (
        <pre
          data-testid="quick-look-hex"
          className="border-border bg-surface selectable min-h-0 flex-1 overflow-auto rounded-md border p-2 font-mono text-xs whitespace-pre"
        >
          {dump}
          {len > HEX_LIMIT && `\n… first ${formatBytes(HEX_LIMIT)} of ${formatBytes(len)}`}
        </pre>
      ) : view === "text" && text !== null ? (
        <>
          <CodeView
            text={text}
            readOnly
            wrap
            label={`Text of ${column}`}
            language={detectLanguage("text", "bytea", text)}
          />
          {(truncated || len > TEXT_LIMIT) && (
            <p className="text-muted-foreground text-xs">
              {truncated
                ? "Only a preview is loaded: the text stops where it does."
                : `The first ${formatBytes(TEXT_LIMIT)} of ${formatBytes(len)} as text.`}
            </p>
          )}
        </>
      ) : (
        <CodeView text={base64} readOnly wrap label="Base64 value" />
      )}
    </div>
  );
}

type Load<T> =
  { status: "loading" } | { status: "done"; data: T } | { status: "error"; error: string };

function ReferencedBody({
  load,
  onOpen,
}: {
  load: () => Promise<ReferencedRows>;
  onOpen?: () => void;
}) {
  const lacksFields = useLacksFields();
  const [state, setState] = useState<Load<ReferencedRows>>({ status: "loading" });
  useEffect(() => {
    let alive = true;
    load().then(
      (data) => alive && setState({ status: "done", data }),
      (e: unknown) => alive && setState({ status: "error", error: (e as Error).message }),
    );
    return () => {
      alive = false;
    };
    // Loaded once per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (state.status === "loading")
    return (
      <div className="flex-1">
        <QuietStatus>Loading the referenced row</QuietStatus>
      </div>
    );
  if (state.status === "error")
    return (
      <div className="text-error p-3 text-xs">Could not load the referenced row: {state.error}</div>
    );
  const { table, columns, rows } = state.data;
  const first = rows[0];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="text-muted-foreground flex items-center gap-2 text-xs">
        <span className="text-foreground font-mono">{table}</span>
        <span>
          {rows.length === 0
            ? "· no matching row"
            : rows.length > 1
              ? `· ${rows.length} matching rows (first shown)`
              : "· 1 row"}
        </span>
        <span className="flex-1" />
        {onOpen && (
          <Button variant="outline" size="xs" onClick={onOpen}>
            <ExternalLink /> Open {table}
          </Button>
        )}
      </div>
      {first && (
        <div
          role="list"
          aria-label="Referenced row"
          className="border-border bg-surface min-h-0 flex-1 divide-y overflow-auto rounded-md border"
        >
          {columns.map((c, i) => {
            const d = cellDisplay(first[i] ?? { t: "null" }, lacksFields);
            return (
              <div
                key={`${i}\u0000${c.name}`}
                role="listitem"
                className="border-border grid grid-cols-[minmax(8rem,30%)_1fr] gap-3 px-2.5 py-1 text-xs"
              >
                <span className="text-muted-foreground truncate" title={c.dataType}>
                  {c.name}
                </span>
                <span
                  className={cn(
                    "selectable font-mono break-all",
                    d.placeholder && "text-null italic",
                  )}
                >
                  {d.text}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Keeps the app's shortcuts out of the Quick Look editor. Its CodeMirror opts in to the SQL
 * editor's keyboard scope (`data-shortcut-scope`), so ⌘↩ (Run current), ⌘S, ⌘W… would reach the
 * tab behind the dialog: while it is open (the floating panel: while it has the focus) its own
 * handlers sit on top — ⌘↩ saves, ⌘W closes, the rest do nothing.
 */
function useShieldShortcuts(save: () => void, close: () => void, enabled = true) {
  const latest = useRef({ save, close });
  latest.current = { save, close };
  useEffect(() => {
    if (!enabled) return;
    const ids = new Set<ActionId>();
    for (const d of KEYMAP)
      if (d.scope === "editor" || (d.scope === "global" && (d.allowInEditor || d.allowInDialog)))
        ids.add(d.id);
    const off = [...ids].map((id) =>
      actions.register(id, () => {
        if (id === "query.run-current") latest.current.save();
        else if (id === "tab.close") latest.current.close();
      }),
    );
    return () => off.forEach((f) => f());
  }, [enabled]);
}

function fitFloatBox(box: FloatBox) {
  if (typeof window === "undefined") return box;
  return {
    ...box,
    x: Math.max(0, Math.min(box.x, window.innerWidth - Math.min(box.w, window.innerWidth))),
    y: Math.max(0, Math.min(box.y, window.innerHeight - Math.min(box.h, window.innerHeight))),
  };
}

function initialFloatBox() {
  const w = 460;
  const h = 400;
  const vw = typeof window === "undefined" ? 1200 : window.innerWidth;
  return { x: Math.max(8, vw - w - 24), y: 84, w, h };
}

/** The detached Quick Look: a movable (drag its title bar), resizable, non-modal panel. */
function FloatingPanel({
  label,
  title,
  onClose,
  onKeyDown,
  onFocusChange,
  children,
}: {
  label: string;
  title: ReactNode;
  onClose: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  onFocusChange: (focused: boolean) => void;
  children: ReactNode;
}) {
  const [box, setBox] = useState(
    () => (floatPanel.box = fitFloatBox(floatPanel.box ?? initialFloatBox())),
  );
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; bx: number; by: number } | null>(null);
  useEffect(() => {
    const fit = () => {
      if (!floatPanel.box) return;
      floatPanel.box = fitFloatBox(floatPanel.box);
      setBox(floatPanel.box);
    };
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!floatPanel.box) return;
      const previous = floatPanel.box;
      floatPanel.box = fitFloatBox({
        ...previous,
        // A viewport constraint is temporary; keep the user's chosen size for when it grows.
        w:
          el.offsetWidth &&
          !(el.offsetWidth >= window.innerWidth && previous.w >= window.innerWidth)
            ? el.offsetWidth
            : previous.w,
        h:
          el.offsetHeight &&
          !(el.offsetHeight >= window.innerHeight && previous.h >= window.innerHeight)
            ? el.offsetHeight
            : previous.h,
      });
      if (floatPanel.box.x !== previous.x || floatPanel.box.y !== previous.y)
        setBox(floatPanel.box);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest("button")) return;
    drag.current = { x: e.clientX, y: e.clientY, bx: box.x, by: box.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    floatPanel.box = fitFloatBox({
      ...(floatPanel.box ?? box),
      x: d.bx + e.clientX - d.x,
      y: d.by + e.clientY - d.y,
    });
    setBox(floatPanel.box);
  };
  const endDrag = () => {
    drag.current = null;
  };
  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-modal={false}
      aria-label={label}
      data-scope="grid-edit"
      data-shortcut-scope="editor"
      data-quick-look="detached"
      className="border-border bg-popover text-popover-foreground fixed z-40 flex min-h-56 min-w-80 resize flex-col gap-2 overflow-hidden rounded-lg border p-2.5 shadow-xl"
      style={{
        left: box.x,
        top: box.y,
        width: box.w,
        height: box.h,
        minWidth: "min(20rem, 100vw)",
        minHeight: "min(14rem, 100vh)",
        maxWidth: "100vw",
        maxHeight: "100vh",
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) {
          e.preventDefault();
          onClose();
          return;
        }
        onKeyDown(e);
      }}
      onFocus={() => onFocusChange(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusChange(false);
      }}
    >
      <div
        data-testid="quick-look-handle"
        className="-mx-2.5 -mt-2.5 flex h-8 shrink-0 cursor-move items-center gap-2 border-b px-2.5 text-sm font-medium select-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="min-w-0 flex-1 truncate">{title}</div>
        <Button variant="ghost" size="icon-xs" aria-label="Close Quick Look" onClick={onClose}>
          <X />
        </Button>
      </div>
      {children}
    </div>,
    document.body,
  );
}

/**
 * TablePlus's Quick Look Editor (⌘↩ on a cell, middle-click, or the cell menu): the value in a
 * large editor. Text gets a monospace editor (JSON and XML coloured) with a wrap toggle; JSON a
 * Json | Tree switch with Format / Raw; spatial values a Map; blobs a hex view (editable as hex)
 * or base64 and an image preview (PNG, JPEG, GIF, WebP); a foreign-key cell also shows the row
 * it references. Show raw shows the stored text as it is. Save (⌘↩) stages the edit on editable
 * tables; ⎋ closes. Detach turns it into a floating panel that follows the focused cell.
 */
export function QuickLook({
  column,
  value,
  rowNumber,
  onSave,
  onClose,
  loadReferenced,
  onOpenReferenced,
  loadFull,
  detached = false,
  onDetach,
  onOpenWindow,
  windowMode = false,
  onDirtyChange,
  replacementRequestId,
  onReplacementReady,
}: QuickLookProps) {
  const lacksFields = useLacksFields();
  const [shown, setShown] = useState(value);
  const [fullState, setFullState] = useState<Load<null> | null>(null);
  const bytes = shown.t === "bytes" || column.kind === "bytes";
  const json = !bytes && (column.kind === "json" || shown.t === "json");
  const wholeBlob = shown.t !== "bytes" || !shown.v.truncated;
  const editable = !!onSave && (!bytes || (column.kind === "bytes" && wholeBlob));
  const isJsonText = (t: string) => json && jsonError(t) === null;
  /**
   * The editor's text for `v`: blobs as grouped hex, valid JSON with its keys in order while
   * `sortOn` ("Sort keys") and indented while `prettyOn`.
   */
  const textOf = (v: Value, prettyOn: boolean, sortOn: boolean): string => {
    if (v.t === "bytes") return v.v.truncated ? "" : bytesHex(v.v.base64, true);
    let t = editText(v);
    if (!isJsonText(t)) return t;
    if (sortOn) t = sortJsonKeys(t);
    return prettyOn ? reformatJson(t, 2) : t;
  };
  const stored = shown.t === "bytes" ? textOf(shown, false, false) : editText(shown);
  const storedValid = isJsonText(stored);
  const [pretty, setPretty] = useState(storedValid);
  // "Sort keys" is remembered per viewer; it only changes what is shown (see `toggleSort`).
  const [sorted, setSorted] = useState(() => storedValid && readSortKeys("quicklook"));
  const base = textOf(shown, pretty, sorted);
  const [text, setText] = useState(base);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [openingWindow, setOpeningWindow] = useState(false);
  const [view, setView] = useState<View>(loadReferenced ? "referenced" : "value");
  const [jsonView, setJsonView] = useState<JsonView>("json");
  const [bytesPick, setBytesPick] = useState<BytesView | null>(null);
  const [geoView, setGeoView] = useState<GeoView>("map");
  const [raw, setRaw] = useState(false);
  const [wrap, setWrap] = useState(json ? false : true);
  const [focused, setFocused] = useState(false);
  const dirty = text !== base;
  // Until Save stages it, the editor text exists only in this window. Include it in
  // the same close and quit guard as an inline cell editor.
  useDraftWork(dirty, column.name);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  // A new value for the same cell (staged here or in the grid): shown unless being edited.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (!dirty) {
      setShown(value);
      setText(textOf(value, pretty, sorted));
      setError(null);
    }
  }

  // A blob that is text can be read as text (Text view, the default); otherwise hex.
  const bytesText = useMemo(
    () =>
      shown.t === "bytes" ? decodeBytesText(shown.v.base64, TEXT_LIMIT, shown.v.truncated) : null,
    [shown],
  );
  const bytesView: BytesView =
    bytesPick === "text" && bytesText === null
      ? "hex"
      : (bytesPick ?? (bytesText !== null ? "text" : "hex"));

  const geometry = useMemo(
    () => (column.kind === "geometry" && !bytes ? parseWkt(text) : null),
    [column.kind, bytes, text],
  );
  const language = raw || bytes ? null : detectLanguage(column.kind, column.dataType, text);

  const save = async () => {
    if (saving || openingWindow) return;
    if (!editable || !dirty) return onClose();
    const result = parseFieldText(column, text, shown);
    if (!result.ok) return setError(result.error);
    setSaving(true);
    try {
      const staged = await onSave?.(result.value);
      if (staged === false)
        return setError("The table changed or closed before this edit could be staged.");
      // What was saved is the value now: the edit is staged, no longer pending (the floating
      // panel stays open on its cell).
      setShown(result.value);
      setText(textOf(result.value, pretty, sorted));
      setError(null);
    } catch (e) {
      setError((e as Error).message || "Could not stage this edit");
    } finally {
      setSaving(false);
    }
  };
  const replacementInFlight = useRef<string | null>(null);
  useEffect(() => {
    const requestId = replacementRequestId;
    if (!requestId || !onReplacementReady || saving || openingWindow) return;
    if (replacementInFlight.current === requestId) return;
    replacementInFlight.current = requestId;
    let completed = false;
    const finish = (ok: boolean) => {
      if (completed) return;
      completed = true;
      onReplacementReady(requestId, ok);
    };
    const prepare = async () => {
      if (!dirty) return finish(true);
      if (!editable) {
        setError("This value cannot be edited.");
        return finish(false);
      }
      const result = parseFieldText(column, text, shown);
      if (!result.ok) {
        setError(result.error);
        return finish(false);
      }
      setSaving(true);
      try {
        const staged = await onSave?.(result.value);
        if (staged === false) {
          setError("The table changed or closed before this edit could be staged.");
          return finish(false);
        }
        finish(true);
      } catch (error) {
        setError((error as Error).message || "Could not stage this edit");
        finish(false);
      } finally {
        setSaving(false);
      }
    };
    void prepare();
  }, [
    replacementRequestId,
    onReplacementReady,
    saving,
    openingWindow,
    dirty,
    editable,
    column,
    text,
    shown,
    onSave,
  ]);
  const openInWindow = async () => {
    if (saving || openingWindow) return;
    let next = shown;
    if (dirty) {
      const result = parseFieldText(column, text, shown);
      if (!result.ok) return setError(result.error);
      next = result.value;
    }
    setOpeningWindow(true);
    try {
      const opened = await onOpenWindow?.(next);
      if (!opened) {
        onDetach?.();
        return;
      }
      if (dirty) {
        setSaving(true);
        const staged = await onSave?.(next);
        if (staged === false) {
          setError("The table changed or closed before this edit could be staged.");
          return;
        }
        setShown(next);
        setText(textOf(next, pretty, sorted));
        setError(null);
      }
      onClose();
    } catch (e) {
      setError((e as Error).message || "Could not open Quick Look in a window");
    } finally {
      setSaving(false);
      setOpeningWindow(false);
    }
  };
  useShieldShortcuts(save, onClose, !detached || focused);

  const togglePretty = (next: boolean) => {
    if (!dirty) {
      setPretty(next);
      setText(textOf(shown, next, sorted));
      return setError(null);
    }
    if (jsonError(text) !== null) return setError("Fix the JSON first");
    setPretty(next);
    setText(reformatJson(text, next ? 2 : null));
    setError(null);
  };
  /**
   * Sort keys: the JSON's object entries in key order, in the Json text and the Tree. Display only,
   * like Format: nothing is staged until the sorted text is saved. An edit in progress is sorted
   * as it stands (and stays as it is when the toggle goes off: it is the user's text by then).
   */
  const toggleSort = (next: boolean) => {
    if (dirty) {
      if (jsonError(text) !== null) return setError("Fix the JSON first");
      if (next) setText(sortJsonKeys(text));
    } else setText(textOf(shown, pretty, next));
    setError(null);
    setSorted(next);
    writeSortKeys("quicklook", next);
  };
  /** Show raw: the stored text as it is (no formatting, sorting, colours, tree or map). */
  const toggleRaw = (next: boolean) => {
    setRaw(next);
    if (!next || !json || !(pretty || sorted)) return;
    if (!dirty) setText(textOf(shown, false, false));
    else if (jsonError(text) === null) setText(reformatJson(text, null));
    else return setError("Fix the JSON first");
    setError(null);
    setPretty(false);
    // Not remembered: raw is a look at the stored text, not a choice about sorting.
    setSorted(false);
  };

  // The full-value load in flight: stopped by its Cancel button and when Quick Look closes.
  const fullLoad = useRef<AbortController | null>(null);
  useEffect(() => () => fullLoad.current?.abort(), []);
  const cancelWhole = () => fullLoad.current?.abort();
  const loadWhole = async () => {
    if (!loadFull) return;
    fullLoad.current?.abort();
    const load = new AbortController();
    fullLoad.current = load;
    setFullState({ status: "loading" });
    try {
      const v = await loadFull(load.signal);
      if (v.t === "bytes" && v.v.truncated) throw new Error("Only a preview could be loaded.");
      setShown(v);
      if (!dirty) {
        setText(textOf(v, pretty, sorted));
        setError(null);
      }
      setFullState({ status: "done", data: null });
    } catch (e) {
      // A load that was stopped or replaced is not a failure: no error, just no loading state.
      if (isCancelled(e) || load.signal.aborted) {
        if (fullLoad.current === load) setFullState(null);
        return;
      }
      setFullState({ status: "error", error: (e as Error).message });
    } finally {
      if (fullLoad.current === load) fullLoad.current = null;
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Outside CodeMirror (buttons): ⌘↩ saves. Inside it the shield above does.
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.defaultPrevented) {
      e.preventDefault();
      save();
    }
    e.stopPropagation();
  };

  const truncated = shown.t === "bytes" && shown.v.truncated;
  const isNull = shown.t === "null";
  const showsText =
    view === "value" &&
    !(bytes && !(editable && bytesView === "hex")) &&
    !(json && !raw && jsonView === "tree") &&
    !(geometry && !raw && geoView === "map");
  const changeText = (t: string) => {
    setText(t);
    setError(null);
  };

  const titleText = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono">{column.name}</span>
      <span className="text-muted-foreground shrink-0 font-mono text-xs font-normal">
        {column.dataType}
        {rowNumber !== undefined && ` · row ${rowNumber}`}
      </span>
    </span>
  );
  const toolbar = (
    <div className="flex min-h-6 flex-wrap items-center gap-2">
      {loadReferenced && (
        <Seg
          label="Quick Look view"
          value={view}
          options={[
            { value: "referenced", label: "Referenced row" },
            { value: "value", label: "Value" },
          ]}
          onChange={setView}
        />
      )}
      {view === "value" && json && !raw && (
        <Seg
          label="JSON view"
          value={jsonView}
          options={[
            { value: "json", label: "Json" },
            { value: "tree", label: "Tree" },
          ]}
          onChange={setJsonView}
        />
      )}
      {view === "value" && json && !raw && jsonView === "json" && (
        <Seg
          label="JSON text"
          value={pretty ? "format" : "raw"}
          options={[
            { value: "format", label: "Format" },
            { value: "raw", label: "Raw" },
          ]}
          onChange={(v) => togglePretty(v === "format")}
        />
      )}
      {view === "value" && json && !raw && (
        <Toggle
          pressed={sorted}
          onChange={toggleSort}
          title="List the keys of every object in order (display only: nothing is staged until you save)"
        >
          Sort Keys
        </Toggle>
      )}
      {view === "value" && geometry && !raw && (
        <Seg
          label="Geometry view"
          value={geoView}
          options={[
            { value: "map", label: "Map" },
            { value: "text", label: "WKT" },
          ]}
          onChange={setGeoView}
        />
      )}
      {view === "value" && bytes && (shown.t === "bytes" || editable) && (
        <Seg
          label="Binary view"
          value={bytesView}
          options={[
            { value: "hex", label: "Hex" },
            { value: "base64", label: "Base64" },
            ...(bytesText !== null ? [{ value: "text" as const, label: "Text" }] : []),
          ]}
          onChange={setBytesPick}
        />
      )}
      <span className="flex-1" />
      {view === "value" && shown.t === "bytes" && (
        <span className="text-muted-foreground text-xs tabular-nums">
          {formatBytes(shown.v.len)}
          {truncated && " (preview)"}
        </span>
      )}
      {view === "value" && truncated && loadFull && (
        <Button
          variant="outline"
          size="xs"
          disabled={fullState?.status === "loading"}
          onClick={() => void loadWhole()}
        >
          <Download />
          Load Full Value
        </Button>
      )}
      {view === "value" && truncated && loadFull && fullState?.status === "loading" && (
        <Button variant="ghost" size="xs" onClick={cancelWhole}>
          Cancel
        </Button>
      )}
      {showsText && !bytes && (
        <Toggle pressed={wrap} onChange={setWrap} title="Wrap long lines">
          Wrap
        </Toggle>
      )}
      {view === "value" && !bytes && (
        <Toggle
          pressed={raw}
          onChange={toggleRaw}
          title="Show the stored value as it is: no formatting, colors, tree or map"
        >
          Show raw
        </Toggle>
      )}
      {!detached && onDetach && (
        <Button
          variant="ghost"
          size="xs"
          title="Detach: a floating panel that stays open and follows the selected cell"
          onClick={onDetach}
          className="text-muted-foreground hover:text-foreground"
        >
          <PictureInPicture2 /> Detach
        </Button>
      )}
      {!detached && !windowMode && onOpenWindow && (
        <Button
          variant="ghost"
          size="xs"
          title="Open this value in a resizable window while you work in the table"
          onClick={() => void openInWindow()}
          disabled={openingWindow || saving}
          className="text-muted-foreground hover:text-foreground"
        >
          <ExternalLink /> Open in Window
        </Button>
      )}
    </div>
  );
  const body =
    view === "referenced" && loadReferenced ? (
      <ReferencedBody
        load={loadReferenced}
        onOpen={onOpenReferenced ? () => onOpenReferenced(shown) : undefined}
      />
    ) : bytes && editable && bytesView === "hex" ? (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {shown.t === "bytes" && <ImagePreview base64={shown.v.base64} />}
        <CodeView
          text={text}
          onChange={changeText}
          wrap
          label={`Hex bytes of ${column.name}`}
          autoFocus={!detached}
          className="font-mono"
        />
      </div>
    ) : bytes && shown.t === "bytes" ? (
      <BytesBody value={shown} view={bytesView} text={bytesText} column={column.name} />
    ) : bytes ? (
      <div className="text-null flex flex-1 items-center justify-center text-xs italic">
        {cellDisplay(shown, lacksFields).text}
      </div>
    ) : json && !raw && jsonView === "tree" ? (
      <JsonTree text={text} sort={sorted} />
    ) : geometry && !raw && geoView === "map" ? (
      <MapView g={geometry} typeName={column.dataType} />
    ) : (
      <CodeView
        text={text}
        onChange={changeText}
        readOnly={!editable}
        wrap={wrap}
        language={language}
        label={`Value of ${column.name}`}
        autoFocus={!detached}
      />
    );
  const status = (
    <p
      role={error ? "alert" : undefined}
      className={cn("min-w-0 truncate text-xs", error ? "text-error" : "text-muted-foreground")}
    >
      {error ??
        (isNull && view === "value" && !(bytes && !editable)
          ? "NULL"
          : dirty
            ? saving
              ? "Saving…"
              : "Edited — not staged yet"
            : editable
              ? ""
              : "Read-only")}
    </p>
  );
  const buttons = (
    <div className="flex shrink-0 gap-1.5">
      {!detached && !windowMode && (
        <Button variant="outline" size="sm" onClick={onClose}>
          {editable ? "Cancel" : "Close"}
        </Button>
      )}
      {(detached || windowMode) && dirty && (
        <Button
          variant="outline"
          size="sm"
          title={
            windowMode
              ? "Drop the edit and restore the value from when Quick Look opened"
              : "Drop the edit; the panel follows the focused cell again"
          }
          onClick={() => {
            setText(base);
            setError(null);
          }}
        >
          Discard
        </Button>
      )}
      {editable && (
        <Button size="sm" onClick={() => void save()} disabled={!dirty || saving}>
          Save
          <KbdHint combo="Mod+Enter" />
        </Button>
      )}
    </div>
  );
  const fullError = fullState?.status === "error" && <FormError>{fullState.error}</FormError>;

  if (windowMode)
    return (
      <section
        data-scope="grid-edit"
        data-shortcut-scope="editor"
        aria-label={`Quick Look: ${column.name}`}
        className="flex h-full min-h-0 flex-col gap-3 p-3"
        onKeyDown={onKeyDown}
      >
        <header className="border-border flex shrink-0 items-center justify-between border-b pb-2">
          <h1 className="flex min-w-0 items-center gap-2 text-sm font-medium">{titleText}</h1>
          <Button variant="ghost" size="icon-xs" aria-label="Close Quick Look" onClick={onClose}>
            <X />
          </Button>
        </header>
        {toolbar}
        {body}
        {fullError}
        <div className="flex items-center justify-between gap-2">
          {status}
          {buttons}
        </div>
      </section>
    );

  if (detached)
    return (
      <FloatingPanel
        label={`Quick Look: ${column.name}`}
        title={titleText}
        onClose={onClose}
        onKeyDown={onKeyDown}
        onFocusChange={setFocused}
      >
        {toolbar}
        {body}
        {fullError}
        <div className="flex items-center justify-between gap-2">
          {status}
          {buttons}
        </div>
      </FloatingPanel>
    );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-scope="grid-edit"
        // Its editor keeps the SQL editor's keyboard scope: the shield above takes those keys.
        data-shortcut-scope="editor"
        aria-label={`Quick Look: ${column.name}`}
        className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">{titleText}</DialogTitle>
          <DialogDescription className="sr-only">
            The cell value in a larger editor. Save with {formatCombo("Mod+Enter")}, close with Escape.
          </DialogDescription>
        </DialogHeader>
        {toolbar}
        {body}
        {fullError}
        <DialogFooter className="items-center sm:justify-between">
          {status}
          {buttons}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
