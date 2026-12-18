import { Lock, RotateCcw, Search, TriangleAlert } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { toast } from "sonner";
import { Kbd } from "@/components/Kbd";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { comboFromEvent, formatCombo, isMac } from "@/lib/keys/combo";
import { DEFAULT_KEYMAP, KEYMAP, useKeymapVersion } from "@/lib/keys/keymap";
import {
  captureResult,
  comboProblem,
  EMPTY_OVERRIDES,
  resetBindings,
  setBinding,
  type KeymapOverrides,
} from "@/lib/keys/overrides";
import { beginShortcutCapture } from "@/lib/keys/useShortcuts";
import { cn } from "@/lib/utils";
import { getPrefs, setPref, usePrefs } from "@/stores/prefs";
import { SectionShell, SettingGroup } from "./controls";
import { keymapRows, rowConflicts, rowKey, type KeymapRow, type KeymapSlot } from "./keymapRows";
import {
  groupShortcuts,
  haystack,
  isReference,
  queryTerms,
  SCOPE_ORDER,
  SCOPE_TITLES,
  type ShortcutRow,
} from "./shortcuts";

const LEGEND = isMac ? "⌘ Command  ·  ⌥ Option  ·  ⇧ Shift  ·  ⌃ Control" : null;

const PROBLEM_TEXT = {
  reserved: (combo: string) => `${formatCombo(combo)} is reserved and cannot be assigned.`,
  invalid: (combo: string) => `${formatCombo(combo)} cannot be used as a shortcut.`,
  "needs-modifier": () => `Include ${isMac ? "⌘, ⌃ or ⌥" : "Ctrl or Alt"}: plain keys type text.`,
} as const;

interface Group {
  scope: KeymapRow["scope"];
  title: string;
  rows: KeymapRow[];
  /** Keys the app handles itself (read-only). */
  refs: ShortcutRow[];
}

function buildGroups(rows: readonly KeymapRow[], query: string): Group[] {
  const terms = queryTerms(query);
  const refsByScope = new Map(
    groupShortcuts(KEYMAP, query).map((g) => [g.scope, g.rows.filter(isReference)]),
  );
  const matches = (row: KeymapRow) => {
    if (terms.length === 0) return true;
    const keys = row.slots.map((s) => s.keys).filter(Boolean);
    const text = haystack({ id: row.id, label: row.label, keys }, row.scope, isMac);
    return terms.every((t) => text.includes(t));
  };
  return SCOPE_ORDER.flatMap((scope) => {
    const own = rows.filter((r) => r.scope === scope && matches(r));
    const refs = refsByScope.get(scope) ?? [];
    return own.length + refs.length > 0
      ? [{ scope, title: SCOPE_TITLES[scope], rows: own, refs }]
      : [];
  });
}

interface Recording {
  row: string;
  slot: number;
}

function SlotKey({
  row,
  slot,
  recording,
  onRecord,
  onKey,
  onCancel,
}: {
  row: KeymapRow;
  slot: KeymapSlot;
  recording: boolean;
  onRecord: () => void;
  onKey: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onCancel: () => void;
}) {
  if (slot.fixed) {
    return (
      <span
        title={`${formatCombo(slot.keys)} cannot be changed`}
        className="text-muted-foreground inline-flex items-center gap-1"
      >
        <Lock className="size-3" aria-hidden />
        <Kbd combo={slot.keys} className="bg-surface-2" />
      </span>
    );
  }
  const keys = slot.keys;
  return (
    <button
      type="button"
      data-shortcut-slot=""
      aria-label={
        recording
          ? `${row.label}: type a shortcut`
          : `${row.label}: ${keys ? formatCombo(keys) : "no shortcut"}. Change shortcut`
      }
      aria-pressed={recording}
      onClick={recording ? undefined : onRecord}
      onKeyDown={recording ? onKey : undefined}
      onBlur={recording ? onCancel : undefined}
      ref={(el) => {
        if (recording) el?.focus();
      }}
      className={cn(
        "focus-visible:ring-ring/50 rounded outline-none focus-visible:ring-2",
        recording && "ring-brand ring-2",
      )}
    >
      {recording ? (
        <span className="bg-brand-soft text-brand-foreground inline-flex h-4.5 items-center rounded px-1.5 text-[10px] font-medium">
          Type a shortcut…
        </span>
      ) : keys ? (
        <Kbd
          combo={keys}
          className="bg-surface-2 text-foreground hover:border-border-strong cursor-pointer transition-colors"
        />
      ) : (
        <span className="border-border text-muted-foreground hover:text-foreground inline-flex h-4.5 items-center rounded border border-dashed px-1.5 text-[10px] font-medium transition-colors">
          None
        </span>
      )}
    </button>
  );
}

interface RowActions {
  record: (row: KeymapRow, slot: number) => void;
  key: (row: KeymapRow, slot: KeymapSlot, e: KeyboardEvent<HTMLButtonElement>) => void;
  stop: () => void;
  reset: (row: KeymapRow, button: HTMLButtonElement) => void;
}

/** One editable row; memoised so recording in one row does not re-render the whole list. */
const KeymapRowView = memo(function KeymapRowView({
  row,
  recordingSlot,
  message,
  conflicts,
  actions,
}: {
  row: KeymapRow;
  /** The slot being recorded in this row, if any. */
  recordingSlot: number | null;
  message: string | null;
  /** Labels of the other actions sharing a combo, already joined. */
  conflicts: string;
  actions: RowActions;
}) {
  const shown = row.slots.filter((s) => s.keys !== "" || recordingSlot === s.slot);
  // Keep the same button when the last binding is removed so it can be rebound from the keyboard.
  if (shown.length === 0 && row.slots[0]) shown.push(row.slots[0]);
  return (
    <div
      data-row={row.id}
      className="flex min-h-7 flex-col justify-center gap-0.5 px-3 py-1 text-sm"
    >
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate">{row.label}</span>
        {row.modified && (
          <button
            type="button"
            aria-label={`Reset ${row.label}`}
            title="Reset to the default"
            onClick={(e) => actions.reset(row, e.currentTarget)}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1 rounded px-1 text-xs transition-colors outline-none focus-visible:ring-2"
          >
            <RotateCcw className="size-3" aria-hidden />
            Reset
          </button>
        )}
        <span className="flex shrink-0 items-center gap-1">
          {shown.map((s) => (
            <SlotKey
              key={s.slot}
              row={row}
              slot={s}
              recording={recordingSlot === s.slot}
              onRecord={() => actions.record(row, s.slot)}
              onKey={(e) => actions.key(row, s, e)}
              onCancel={actions.stop}
            />
          ))}
        </span>
      </div>
      {(message || conflicts) && (
        <p className="text-warning flex items-center gap-1 text-xs leading-4">
          <TriangleAlert className="size-3 shrink-0" aria-hidden />
          {message ?? `Also used by ${conflicts}.`}
        </p>
      )}
    </div>
  );
});

/** A key the app handles itself (read-only). */
const ReferenceRowView = memo(function ReferenceRowView({ row }: { row: ShortcutRow }) {
  return (
    <div className="flex h-7 items-center gap-3 px-3 text-sm">
      <span className="text-muted-foreground min-w-0 flex-1 truncate">{row.label}</span>
      <span className="flex shrink-0 items-center gap-1">
        {row.keys.map((k) => (
          <Kbd key={k} combo={k} className="bg-surface-2" />
        ))}
      </span>
    </div>
  );
});

/**
 * Settings ▸ Shortcuts (TablePlus Preferences ▸ Keymap): click a shortcut and type the new one
 * (⎋ cancels, ⌫ removes it); "Reset" puts a row back, "Reset All" every row. A combo another
 * action of the same scope already uses is flagged. ⌘R and ⌘0 cannot be changed. Keys the app
 * handles itself (grid navigation, cell editors, CodeMirror) are listed read-only.
 */
export function ShortcutsSection({
  query,
  onQueryChange,
  searchRef,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  searchRef?: RefObject<HTMLInputElement | null>;
}) {
  // KEYMAP changes in place: re-render (and regroup) whenever it does.
  useKeymapVersion();
  const overrides = usePrefs((p) => p.keymapOverrides);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [problem, setProblem] = useState<{ row: string; message: string } | null>(null);
  const ownSearchRef = useRef<HTMLInputElement>(null);
  const inputRef = searchRef ?? ownSearchRef;
  const focusAfterBindingChange = useRef<{
    button: HTMLButtonElement;
    row: HTMLElement | null;
  } | null>(null);
  const rows = useMemo(() => keymapRows(DEFAULT_KEYMAP, overrides), [overrides]);
  const groups = buildGroups(rows, query);
  const modified = Object.keys(overrides).length > 0;

  // While recording, keys reach the recorder instead of running their actions.
  useEffect(() => (recording ? beginShortcutCapture() : undefined), [recording]);

  useLayoutEffect(() => {
    const previous = focusAfterBindingChange.current;
    focusAfterBindingChange.current = null;
    if (previous && !previous.button.isConnected && document.activeElement === document.body) {
      // Continue editing the same row, or return to search if it left the filter.
      const row = previous.row;
      const binding = row?.isConnected
        ? row.querySelector<HTMLButtonElement>("[data-shortcut-slot]")
        : null;
      (binding ?? inputRef.current)?.focus({ preventScroll: true });
    }
  });

  // Stable, so the memoised rows only re-render when their own props change. They read the
  // overrides at call time.
  const actions = useMemo<RowActions>(() => {
    const stop = () => setRecording(null);
    const update = (fn: (o: KeymapOverrides) => KeymapOverrides) =>
      setPref("keymapOverrides", fn(getPrefs().keymapOverrides));
    const rememberFocus = (button: HTMLButtonElement) => {
      if (document.activeElement === button) {
        focusAfterBindingChange.current = {
          button,
          row: button.closest<HTMLElement>("[data-row]"),
        };
      }
    };
    return {
      stop,
      record: (row, slot) => {
        setProblem(null);
        setRecording({ row: rowKey(row.id, row.label), slot });
      },
      reset: (row, button) => {
        rememberFocus(button);
        setProblem(null);
        update((o) =>
          resetBindings(
            DEFAULT_KEYMAP,
            o,
            row.id,
            row.slots.map((s) => s.slot),
          ),
        );
      },
      key: (row, slot, e) => {
        // Nothing else may act on a key being recorded (the dialog's ⌘1…4 / ⌘F, the native menu).
        e.preventDefault();
        e.stopPropagation();
        const result = captureResult(e.nativeEvent, comboFromEvent(e.nativeEvent));
        if (result.type === "pending") return;
        if (result.type === "cancel") return stop();
        const next = result.type === "clear" ? "" : result.combo;
        if (next !== "") {
          const why = comboProblem(next, { id: row.id, keys: slot.defaultKeys });
          if (why) {
            setProblem({ row: rowKey(row.id, row.label), message: PROBLEM_TEXT[why](next) });
            return;
          }
        }
        setProblem(null);
        rememberFocus(e.currentTarget);
        update((o) => setBinding(DEFAULT_KEYMAP, o, row.id, slot.slot, next));
        stop();
      },
    };
  }, []);

  return (
    <SectionShell
      title="Shortcuts"
      actions={
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search
              aria-hidden
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
            />
            <Input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Search shortcuts"
              aria-label="Search shortcuts"
              spellCheck={false}
              autoComplete="off"
              className="h-7 w-52 rounded-md pl-7 text-xs md:text-xs [&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          <Button
            variant="outline"
            size="xs"
            disabled={!modified}
            onClick={(event) => {
              if (document.activeElement === event.currentTarget)
                inputRef.current?.focus({ preventScroll: true });
              setProblem(null);
              // One click wipes every custom key: Undo brings them back instead of a confirm.
              const before = getPrefs().keymapOverrides;
              setPref("keymapOverrides", EMPTY_OVERRIDES);
              toast.success("All shortcuts are back to their defaults", {
                action: { label: "Undo", onClick: () => setPref("keymapOverrides", before) },
              });
            }}
          >
            Reset All
          </Button>
        </div>
      }
    >
      {/* At the top, where TablePlus's Keymap explains it, not below a long list. */}
      <p className="text-muted-foreground px-1 text-xs leading-4">
        Click a shortcut, then press the new keys.{" "}
        <Kbd combo="Escape" className="mx-0.5 align-middle" /> cancels,{" "}
        <Kbd combo="Backspace" className="mx-0.5 align-middle" /> or{" "}
        <Kbd combo="Delete" className="mx-0.5 align-middle" /> removes it. Menus show your keys too.
        {LEGEND && <span className="block whitespace-pre">{LEGEND}</span>}
      </p>
      {groups.length === 0 ? (
        <p className="text-muted-foreground py-10 text-center text-xs">No matches</p>
      ) : (
        groups.map((g) => (
          <SettingGroup key={g.scope} title={g.title}>
            {g.rows.map((row) => {
              const key = rowKey(row.id, row.label);
              return (
                <KeymapRowView
                  key={key}
                  row={row}
                  recordingSlot={recording?.row === key ? recording.slot : null}
                  message={problem?.row === key ? problem.message : null}
                  conflicts={rowConflicts(row, KEYMAP)
                    .map((l) => `“${l}”`)
                    .join(", ")}
                  actions={actions}
                />
              );
            })}
            {g.refs.map((row) => (
              <ReferenceRowView key={`${row.id}:${row.label}`} row={row} />
            ))}
          </SettingGroup>
        ))
      )}
    </SectionShell>
  );
}
