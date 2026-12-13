import { useEffect, useMemo, useRef, useState } from "react";
import type { Value } from "@/lib/ipc";
import type { GridColumn } from "../types";
import { useDraftWork, useRestoreEditGuard } from "../useDraftWork";
import { choiceKeyOf, choicesFor, type EditorExit } from "./registry";
import { commitTabSoon, isSaveKey } from "./saveKey";
import { preserveDraftOnBlur, useGrabFocus } from "./useGrabFocus";

// An empty string can be a real enum choice.
const NO_CHOICE = "\u0000unselected";

/**
 * bool / enum picker (a native select). Choosing with the mouse commits at once; with the keyboard
 * the choice is confirmed with ↩ or ⇥ (arrow keys would otherwise commit on the first press).
 */
export function ChoiceSelect({
  col,
  previous,
  typed,
  onPick,
  onCancel,
}: {
  col: GridColumn;
  previous: Value;
  /** The character that opened the editor, to preselect the first matching option. */
  typed?: string;
  /** `key` is a choice key (`NULL_CHOICE` for NULL). */
  onPick: (key: string, exit: EditorExit) => boolean;
  onCancel: () => void;
}) {
  const choices = useMemo(() => choicesFor(col), [col]);
  const storedChoice = choiceKeyOf(previous, choices);
  const initial = useMemo(() => {
    const t = typed?.toLowerCase();
    if (t) {
      const hit = choices.find((c) => c.label.toLowerCase().startsWith(t));
      if (hit) return hit.key;
    }
    return storedChoice;
  }, [choices, storedChoice, typed]);
  const [value, setValue] = useState(initial ?? NO_CHOICE);
  const keyboard = useRef(false);
  const ref = useRef<HTMLSelectElement>(null);
  const restore = useRestoreEditGuard();
  useDraftWork(value !== NO_CHOICE && value !== storedChoice, col.name, () =>
    onPick(value, "blur"),
  );
  useGrabFocus(ref);
  useEffect(() => {
    // Open the option list right away when the browser allows it (needs a recent user gesture).
    if (typed) return;
    const el = ref.current as (HTMLSelectElement & { showPicker?: () => void }) | null;
    try {
      el?.showPicker?.();
    } catch {
      // Not allowed here; the select is focused and opens with ↓ or a click.
    }
  }, [typed]);

  const pick = (key: string, exit: EditorExit) =>
    key === NO_CHOICE ? onCancel() : onPick(key, exit);

  return (
    <select
      ref={ref}
      value={value}
      disabled={restore.held}
      aria-label={`Edit ${col.name}`}
      onPointerDown={() => {
        keyboard.current = false;
      }}
      onChange={(e) => {
        if (restore.isHeld()) return;
        setValue(e.target.value);
        if (!keyboard.current) pick(e.target.value, "enter");
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        keyboard.current = true;
        if (isSaveKey(e.nativeEvent)) {
          e.preventDefault();
          if (!e.repeat && value !== NO_CHOICE) commitTabSoon(() => onPick(value, "blur"));
        } else if (e.key === "Enter") {
          e.preventDefault();
          pick(value, "enter");
        } else if (e.key === "Tab") {
          e.preventDefault();
          pick(value, e.shiftKey ? "shiftTab" : "tab");
        } else if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
      onBlur={(event) => {
        if (!restore.isHeld() && !preserveDraftOnBlur(event)) onCancel();
      }}
      className="border-brand bg-surface h-full w-full border-2 px-1.5 text-[12px] outline-none"
    >
      {initial === null && (
        <option value={NO_CHOICE} disabled>
          {previous.t === "default" ? "DEFAULT" : "—"}
        </option>
      )}
      {choices.map((c) => (
        <option key={c.key} value={c.key}>
          {c.key === "" ? "Empty string" : c.label}
        </option>
      ))}
    </select>
  );
}
