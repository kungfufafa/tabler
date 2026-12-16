import { closeSearchPanel } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import {
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  PictureInPicture2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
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
import { RESTORE_BUSY_REASON } from "@/features/commit/store";
import { parseFieldText } from "@/features/inspector/fields";
import { actions, type ActionId } from "@/features/palette/actions";
import { isCancelled, toIpcError, type Value } from "@/lib/ipc";
import { useUiText } from "@/lib/i18n/messages";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { formatCombo } from "@/lib/keys/combo";
import { KEYMAP } from "@/lib/keys/keymap";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import {
  cellDisplay,
  decodeBytesText,
  editText,
  formatBytes,
  isMissingValue,
  MISSING_PLACEHOLDER,
} from "@/lib/values";
import { bytesHex } from "../cellText";
import { jsonError, reformatJson } from "../editors/json";
import { MapView } from "../geometry/GeometryView";
import { parseWkt } from "../geometry/wkt";
import type { GridColumn } from "../types";
import { sniffBase64Image } from "./bytes";
import { useLacksFields } from "../lacksFields";
import { floatPanel, type FloatBox } from "./floatPanel";
import { useDraftWork, useRestoreEditGuard } from "../useDraftWork";
import { CodeView } from "./CodeView";
import { Seg, Toggle } from "./controls";
import { readSortKeys, writeSortKeys } from "./jsonPrefs";
import { nodeSummary, parseJsonTree, sortJsonKeys, type JsonNode } from "./jsonTree";
import { detectLanguage } from "./languages";
import type { QuickLookWindowMessage, QuickLookWindowOpenResult } from "./windowContext";

/** The rows an FK cell points at (Quick Look's foreign-key viewer). */
export interface ReferencedRows {
  /** `schema.table` (or the table name). */
  table: string;
  columns: Array<{ name: string; dataType: string }>;
  rows: Value[][];
}

export type QuickLookRestoreStatus = Extract<
  QuickLookWindowMessage,
  { type: "restore-check-result" }
>["status"];

export type QuickLookRestoreRefresh = "waiting" | "unavailable";

export interface QuickLookProps {
  column: GridColumn;
  value: Value;
  /** 1-based row number, shown in the title. */
  rowNumber?: number;
  /** Stages an edited value (editable tables only); absent = read-only. */
  onSave?: (value: Value) => void | boolean | Promise<void | boolean>;
  onClose: () => void;
  /** Loads the referenced row of an FK cell (`=` filter on the referenced column). */
  loadReferenced?: (value: Value) => Promise<ReferencedRows>;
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
  onOpenWindow?: (value: Value, isCurrent: () => boolean) => Promise<QuickLookWindowOpenResult>;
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
  /** The native owner asks for the live state even before React publishes another dirty event. */
  restoreStatusRef?: Ref<() => QuickLookRestoreStatus>;
  restoreRefresh?: QuickLookRestoreRefresh | null;
  /** Rechecks the current cell's refresh gate before new owner messages reach React props. */
  isRestoreRefreshBlocked?: () => boolean;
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
  const t = useUiText();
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
      aria-label={t("JSON tree")}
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
    <div className="border-border bg-surface-2 flex max-h-64 min-h-0 items-center justify-center overflow-hidden rounded-md border p-2">
      <img
        src={`data:${image};base64,${base64}`}
        alt={`${image.slice(6).toUpperCase()} image preview`}
        className="max-h-full max-w-full object-contain"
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
          className="border-border bg-surface selectable min-h-16 flex-1 overflow-auto rounded-md border p-2 font-mono text-xs whitespace-pre"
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
            className="min-h-16"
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
        <CodeView text={base64} readOnly wrap label="Base64 value" className="min-h-16" />
      )}
    </div>
  );
}

type Load<T> =
  { status: "loading" } | { status: "done"; data: T } | { status: "error"; error: string };

function ReferencedBody({
  load,
  value,
  onOpen,
}: {
  load: (value: Value) => Promise<ReferencedRows>;
  value: Value;
  onOpen?: () => void;
}) {
  const t = useUiText();
  const lacksFields = useLacksFields();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    value: Value;
    attempt: number;
    result: Load<ReferencedRows>;
  } | null>(null);
  const last = loaded?.value === value ? loaded : null;
  const state = last?.attempt === attempt ? last.result : null;
  const data = state?.status === "done" ? state.data : null;
  const error = state?.status === "error" ? state.error : null;
  const retrying = !state && last?.result.status === "error";
  const retryAction = error !== null || retrying;
  useEffect(() => {
    let alive = true;
    const finish = (result: Load<ReferencedRows>) => {
      if (alive) setLoaded({ value, attempt, result });
    };
    void load(value).then(
      (data) => finish({ status: "done", data }),
      (error: unknown) => finish({ status: "error", error: toIpcError(error).message }),
    );
    return () => {
      alive = false;
    };
    // Fetch on value changes and explicit retries. The caller can recreate the loader on render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, attempt]);
  const first = data?.rows[0];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="text-muted-foreground flex items-center gap-2 text-xs">
        {data ? (
          <>
            <span className="text-foreground font-mono">{data.table}</span>
            <span>
              {data.rows.length === 0
                ? "· no matching row"
                : data.rows.length > 1
                  ? `· ${data.rows.length} matching rows (first shown)`
                  : "· 1 row"}
            </span>
          </>
        ) : error !== null ? (
          <FormError>Could not load the referenced row: {error}</FormError>
        ) : (
          <QuietStatus delay={retrying ? 500 : undefined}>Loading the referenced row</QuietStatus>
        )}
        <span className="flex-1" />
        {(retryAction || (data && onOpen)) && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="aria-disabled:opacity-50"
            aria-label={retryAction ? "Retry referenced row" : undefined}
            aria-disabled={retrying || undefined}
            onKeyDown={(event) => {
              if (event.key === "Enter" && event.repeat) event.preventDefault();
            }}
            onClick={() => {
              if (retrying) return;
              if (retryAction) setAttempt((current) => current + 1);
              else onOpen?.();
            }}
          >
            {retryAction ? (
              "Retry"
            ) : (
              <>
                <ExternalLink /> Open {data?.table}
              </>
            )}
          </Button>
        )}
      </div>
      {data && first && (
        <div
          role="list"
          aria-label={t("Referenced row")}
          className="border-border bg-surface min-h-0 flex-1 divide-y overflow-auto rounded-md border"
        >
          {data.columns.map((c, i) => {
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

function guardEscape(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "Escape" || (!e.repeat && !e.nativeEvent.isComposing)) return;
  // A held key must not reach either CodeMirror's Find panel or the Quick Look close handler.
  e.preventDefault();
  e.stopPropagation();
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
  const t = useUiText();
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
      onKeyDownCapture={guardEscape}
      onKeyDown={onKeyDown}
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
        <Button variant="ghost" size="icon-xs" aria-label={t("Close Quick Look")} onClick={onClose}>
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
  restoreStatusRef,
  restoreRefresh = null,
  isRestoreRefreshBlocked,
  replacementRequestId,
  onReplacementReady,
}: QuickLookProps) {
  const t = useUiText();
  const lacksFields = useLacksFields();
  const restore = useRestoreEditGuard();
  const isRestoreHeld = restore.isHeld;
  const editBlocked = restore.held || restoreRefresh !== null;
  const isRefreshBlocked = () => restoreRefresh !== null || isRestoreRefreshBlocked?.() === true;
  const isEditBlocked = () => restore.isHeld() || isRefreshBlocked();
  const [shown, setShown] = useState(value);
  const [fullState, setFullState] = useState<Load<null> | null>(null);
  const bytes = shown.t === "bytes" || column.kind === "bytes";
  const json = !bytes && (column.kind === "json" || shown.t === "json");
  const wholeBlob = shown.t !== "bytes" || !shown.v.truncated;
  const editable = !!onSave && (!bytes || (column.kind === "bytes" && wholeBlob));
  /**
   * The editor's text for `v`: blobs as grouped hex, valid JSON with its keys in order while
   * `sortOn` ("Sort keys") and indented while `prettyOn`.
   */
  const textOf = useCallback(
    (v: Value, prettyOn: boolean, sortOn: boolean): string => {
      if (isMissingValue(v, lacksFields)) return "";
      if (v.t === "bytes") return v.v.truncated ? "" : bytesHex(v.v.base64, true);
      let t = editText(v);
      if (!json || jsonError(t) !== null) return t;
      if (sortOn) t = sortJsonKeys(t);
      return prettyOn ? reformatJson(t, 2) : t;
    },
    [json, lacksFields],
  );
  const stored = shown.t === "bytes" ? textOf(shown, false, false) : editText(shown);
  const storedValid = json && jsonError(stored) === null;
  const [pretty, setPretty] = useState(storedValid);
  // "Sort keys" is remembered per viewer; it only changes what is shown (see `toggleSort`).
  const [sorted, setSorted] = useState(() => storedValid && readSortKeys("quicklook"));
  const base = textOf(shown, pretty, sorted);
  const [text, setDraftText] = useState(base);
  const latestText = useRef(text);
  const setText = (next: string) => {
    latestText.current = next;
    setDraftText(next);
  };
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [openingWindow, setOpeningWindow] = useState(false);
  const pendingEditorOperation = useRef(false);
  const windowOpenRequest = useRef<symbol | null>(null);
  useLayoutEffect(
    () => () => {
      windowOpenRequest.current = null;
    },
    [],
  );
  const close = () => {
    windowOpenRequest.current = null;
    onClose();
  };
  const hasReference = !!loadReferenced && shown.t !== "null";
  const [selectedView, setView] = useState<View>(hasReference ? "referenced" : "value");
  const view = hasReference ? selectedView : "value";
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
    setFullState(null);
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

  const save = async (trigger?: HTMLButtonElement) => {
    if (pendingEditorOperation.current || isEditBlocked()) return;
    if (!dirty) return close();
    if (!editable) return;
    // Leave the value ready for another edit before Save becomes disabled.
    if ((detached || windowMode) && trigger && trigger.ownerDocument.activeElement === trigger)
      trigger
        .closest('[data-scope="grid-edit"]')
        ?.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]')
        ?.focus({ preventScroll: true });
    const result = parseFieldText(column, text, shown, lacksFields);
    if (!result.ok) return setError(result.error);
    pendingEditorOperation.current = true;
    setSaving(true);
    try {
      const staged = await onSave?.(result.value);
      if (staged === false)
        return setError("The table changed or closed before this edit could be staged.");
      // The acknowledged value is the new staged baseline. Keep text typed while Save waited.
      setShown(result.value);
      if (latestText.current === text) setText(textOf(result.value, pretty, sorted));
      setError(null);
    } catch (e) {
      setError((e as Error).message || "Could not stage this edit");
    } finally {
      pendingEditorOperation.current = false;
      setSaving(false);
    }
  };
  const replacementInFlight = useRef<string | null>(null);
  useEffect(() => {
    const requestId = replacementRequestId;
    if (
      !requestId ||
      !onReplacementReady ||
      pendingEditorOperation.current ||
      saving ||
      openingWindow
    )
      return;
    if (replacementInFlight.current === requestId) return;
    replacementInFlight.current = requestId;
    let completed = false;
    const finish = (ok: boolean) => {
      if (completed) return;
      completed = true;
      onReplacementReady(requestId, ok);
    };
    const prepare = async () => {
      if (isRestoreHeld()) return finish(false);
      // An explicit replacement can leave a frozen cell once no draft would be lost.
      if (restoreRefresh !== null || isRestoreRefreshBlocked?.())
        return finish(latestText.current === base);
      if (!dirty) return finish(true);
      if (!editable) {
        setError("This value cannot be edited.");
        return finish(false);
      }
      const result = parseFieldText(column, text, shown, lacksFields);
      if (!result.ok) {
        setError(result.error);
        return finish(false);
      }
      pendingEditorOperation.current = true;
      setSaving(true);
      try {
        const staged = await onSave?.(result.value);
        if (staged === false) {
          setError("The table changed or closed before this edit could be staged.");
          return finish(false);
        }
        setShown(result.value);
        if (latestText.current !== text) {
          // The submitted value was staged, but changing cells would drop the newer draft.
          return finish(false);
        }
        setText(textOf(result.value, pretty, sorted));
        setError(null);
        finish(true);
      } catch (error) {
        setError((error as Error).message || "Could not stage this edit");
        finish(false);
      } finally {
        pendingEditorOperation.current = false;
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
    pretty,
    sorted,
    textOf,
    lacksFields,
    isRestoreHeld,
    isRestoreRefreshBlocked,
    restoreRefresh,
    base,
  ]);
  const openInWindow = async () => {
    if (pendingEditorOperation.current || (dirty && !editable) || (editable && isEditBlocked()))
      return;
    const continuedEditing = () => {
      if (latestText.current === text) return false;
      setError("The separate window shows the earlier value. Your current text is still here.");
      return true;
    };
    let next = shown;
    if (dirty) {
      const result = parseFieldText(column, text, shown, lacksFields);
      if (!result.ok) return setError(result.error);
      next = result.value;
    }
    const request = Symbol();
    windowOpenRequest.current = request;
    const isCurrent = () => windowOpenRequest.current === request;
    pendingEditorOperation.current = true;
    setOpeningWindow(true);
    try {
      const outcome = await onOpenWindow?.(next, isCurrent);
      // A closed or replaced preview has no work left to stage in its source grid.
      if (!isCurrent()) return;
      if (outcome === "blocked") {
        setError(
          "The separate Quick Look could not switch to this cell. Check that window and try again.",
        );
        return;
      }
      if (outcome !== "opened") {
        onDetach?.();
        return;
      }
      // Staging from the grid can close this editor, so check the draft before dispatching it.
      if (continuedEditing()) return;
      if (dirty) {
        if (isEditBlocked()) return;
        setSaving(true);
        const staged = await onSave?.(next);
        if (!isCurrent()) return;
        if (staged === false) {
          setError("The table changed or closed before this edit could be staged.");
          return;
        }
        setShown(next);
        if (continuedEditing()) return;
        setText(textOf(next, pretty, sorted));
        setError(null);
      }
      close();
    } catch (e) {
      if (isCurrent()) setError((e as Error).message || "Could not open Quick Look in a window");
    } finally {
      if (isCurrent()) windowOpenRequest.current = null;
      pendingEditorOperation.current = false;
      setSaving(false);
      setOpeningWindow(false);
    }
  };
  useShieldShortcuts(save, close, !detached || focused);

  const togglePretty = (next: boolean) => {
    if (isRefreshBlocked() || (dirty && restore.isHeld())) return;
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
    if (isRefreshBlocked()) return;
    if (dirty) {
      if (restore.isHeld()) return;
      if (jsonError(text) !== null) return setError("Fix the JSON first");
      if (next) setText(sortJsonKeys(text));
    } else setText(textOf(shown, pretty, next));
    setError(null);
    setSorted(next);
    writeSortKeys("quicklook", next);
  };
  /** Show raw: the stored text as it is (no formatting, sorting, colours, tree or map). */
  const toggleRaw = (next: boolean) => {
    if (isRefreshBlocked() || (dirty && restore.isHeld())) return;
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

  // A source refresh can replace the preview while Quick Look stays mounted on the same cell.
  const fullLoad = useRef<AbortController | null>(null);
  const loadFullButton = useRef<HTMLButtonElement>(null);
  const loadCancelFocus = useRef<{ dialog: Element | null } | null>(null);
  useImperativeHandle(
    restoreStatusRef,
    () => () => {
      if (pendingEditorOperation.current || fullLoad.current || replacementRequestId)
        return "unavailable";
      return latestText.current === base ? "clean" : "dirty";
    },
    [base, replacementRequestId],
  );
  const abortWhole = useCallback(() => {
    const load = fullLoad.current;
    fullLoad.current = null;
    load?.abort();
  }, []);
  useLayoutEffect(() => abortWhole, [value, abortWhole]);
  useLayoutEffect(() => {
    const canceled = loadCancelFocus.current;
    loadCancelFocus.current = null;
    if (canceled) capturePickerFocus(loadFullButton.current, canceled.dialog)();
  }, [fullState]);
  const cancelWhole = (button: HTMLButtonElement) => {
    if (button.ownerDocument.activeElement === button)
      loadCancelFocus.current = { dialog: button.closest('[role="dialog"]') };
    abortWhole();
    setFullState(null);
  };
  const loadWhole = async () => {
    if (!loadFull || isRefreshBlocked()) return;
    abortWhole();
    const load = new AbortController();
    fullLoad.current = load;
    setFullState({ status: "loading" });
    try {
      const v = await loadFull(load.signal);
      if (fullLoad.current !== load) return;
      if (v.t === "bytes" && v.v.truncated) throw new Error("Only a preview could be loaded.");
      setShown(v);
      if (!dirty) {
        setText(textOf(v, pretty, sorted));
        setError(null);
      }
      setFullState({ status: "done", data: null });
    } catch (e) {
      if (fullLoad.current !== load) return;
      setFullState(isCancelled(e) ? null : { status: "error", error: (e as Error).message });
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
    if ((detached || windowMode) && e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      close();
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
    if (isEditBlocked()) return;
    setText(t);
    setError(null);
  };

  const titleText = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono">{column.name}</span>
      <span className="text-muted-foreground shrink-0 font-mono text-xs font-normal">
        {column.dataType}
        {rowNumber !== undefined && ` · ${t("row {row}", { row: String(rowNumber) })}`}
      </span>
    </span>
  );
  const toolbar = (
    <div className="flex min-h-6 flex-wrap items-center gap-2">
      {hasReference && (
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
          disabled={restoreRefresh !== null || (dirty && restore.held)}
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
          disabled={restoreRefresh !== null || (dirty && restore.held)}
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
          ref={loadFullButton}
          variant="outline"
          size="xs"
          disabled={restoreRefresh !== null || fullState?.status === "loading"}
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
          onClick={() => void loadWhole()}
        >
          <Download />
          Load Full Value
        </Button>
      )}
      {view === "value" && truncated && loadFull && fullState?.status === "loading" && (
        <Button variant="ghost" size="xs" onClick={(event) => cancelWhole(event.currentTarget)}>
          Cancel
        </Button>
      )}
      {showsText && !bytes && (
        <Toggle pressed={wrap} onChange={setWrap} title="Wrap long lines">
          {t("Wrap")}
        </Toggle>
      )}
      {view === "value" && !bytes && (
        <Toggle
          pressed={raw}
          disabled={restoreRefresh !== null || (dirty && restore.held)}
          onChange={toggleRaw}
          title="Show the stored value as it is: no formatting, colors, tree or map"
        >
          {t("Show raw")}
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
          <PictureInPicture2 /> {t("Detach")}
        </Button>
      )}
      {!detached && !windowMode && onOpenWindow && (
        <Button
          variant="ghost"
          size="xs"
          title="Open this value in a resizable window while you work in the table"
          onClick={() => void openInWindow()}
          disabled={openingWindow || saving || (dirty && !editable) || (editable && editBlocked)}
          className="text-muted-foreground hover:text-foreground"
        >
          <ExternalLink /> {t("Open in Window")}
        </Button>
      )}
    </div>
  );
  const body =
    view === "referenced" && loadReferenced ? (
      <ReferencedBody
        load={loadReferenced}
        value={shown}
        onOpen={onOpenReferenced ? () => onOpenReferenced(shown) : undefined}
      />
    ) : bytes && editable && bytesView === "hex" ? (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {shown.t === "bytes" && <ImagePreview base64={shown.v.base64} />}
        <CodeView
          text={text}
          onChange={changeText}
          readOnly={editBlocked}
          allowChange={() => !isEditBlocked()}
          wrap
          label={t("Hex bytes of {name}", { name: column.name })}
          autoFocus={!detached}
          className="min-h-16 font-mono"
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
        placeholder={isMissingValue(shown, lacksFields) ? MISSING_PLACEHOLDER : undefined}
        onChange={changeText}
        readOnly={!editable || editBlocked}
        allowChange={() => !isEditBlocked()}
        wrap={wrap}
        language={language}
        label={t("Value of {name}", { name: column.name })}
        autoFocus={!detached}
      />
    );
  const restoreMessage = restore.held
    ? RESTORE_BUSY_REASON
    : restoreRefresh === "waiting"
      ? "Refreshing the cell after Restore…"
      : restoreRefresh === "unavailable"
        ? "The source row could not be refreshed. Open Quick Look from the grid to edit it."
        : undefined;
  const statusText = restoreRefresh === null ? (error ?? restoreMessage) : restoreMessage;
  const statusError = restoreRefresh === null && error !== null;
  const status = (
    <p
      role={statusError ? "alert" : restoreMessage ? "status" : undefined}
      title={statusText ? t(statusText) : undefined}
      className={cn(
        "min-w-0 text-xs",
        restoreRefresh === "unavailable" ? "whitespace-normal" : "truncate",
        statusError ? "text-error" : "text-muted-foreground",
      )}
    >
      {statusText
        ? t(statusText)
        : isNull && view === "value" && !(bytes && !editable)
          ? "NULL"
          : dirty
            ? saving
              ? t("Saving…")
              : t("Edited — not staged yet")
            : isMissingValue(shown, lacksFields)
              ? t("Missing field")
              : editable
                ? ""
                : t("Read-only")}
    </p>
  );
  const buttons = (
    <div className="flex shrink-0 gap-1.5">
      {!detached && !windowMode && (
        <Button variant="outline" size="sm" onClick={close}>
          {t(editable ? "Cancel" : "Close")}
        </Button>
      )}
      {(detached || windowMode) && dirty && (
        <Button
          variant="outline"
          size="sm"
          disabled={saving}
          title={t(
            windowMode
              ? "Drop the edit and restore the value from when Quick Look opened"
              : "Drop the edit; the panel follows the focused cell again",
          )}
          onClick={() => {
            setText(base);
            setError(null);
          }}
        >
          {t("Discard")}
        </Button>
      )}
      {editable && (
        <Button
          size="sm"
          onClick={(event) => void save(event.currentTarget)}
          disabled={!dirty || saving || openingWindow || editBlocked}
        >
          {t("Save")}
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
        aria-label={t("Quick Look: {name}", { name: column.name })}
        className="flex h-full min-h-0 flex-col gap-3 p-3"
        onKeyDownCapture={guardEscape}
        onKeyDown={onKeyDown}
      >
        <header className="border-border flex shrink-0 items-center border-b pb-2">
          <h1 className="flex min-w-0 items-center gap-2 text-sm font-medium">{titleText}</h1>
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
        label={t("Quick Look: {name}", { name: column.name })}
        title={titleText}
        onClose={close}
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
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        data-scope="grid-edit"
        // Its editor keeps the SQL editor's keyboard scope: the shield above takes those keys.
        data-shortcut-scope="editor"
        aria-label={t("Quick Look: {name}", { name: column.name })}
        className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
        onEscapeKeyDown={(e) => {
          if (e.repeat || e.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          // Radix sees Escape before CodeMirror. Let the focused editor dismiss Find first.
          const editor = e.target instanceof Element ? e.target.closest(".cm-editor") : null;
          const view = editor instanceof HTMLElement ? EditorView.findFromDOM(editor) : null;
          if (view && closeSearchPanel(view)) e.preventDefault();
        }}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">{titleText}</DialogTitle>
          <DialogDescription className="sr-only">
            {t("The cell value in a larger editor. Save with {combo}, close with Escape.", {
              combo: formatCombo("Mod+Enter"),
            })}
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
