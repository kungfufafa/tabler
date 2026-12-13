import { format, isValid, parseISO } from "date-fns";
import { CalendarDays } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { mergeDatePart, splitDatePart } from "@/lib/values";
import type { GridColumn } from "../types";
import type { EditorExit } from "./registry";
import { commitTabSoon, isSaveKey } from "./saveKey";
import { preserveDraftOnBlur, useGrabFocus, type CaretPlacement } from "./useGrabFocus";

/** Single-line inline input (text, numbers, typed JSON) — with a calendar button for dates. */
export function InlineInput({
  col,
  text,
  error,
  caret,
  readOnly = false,
  calendar,
  onTextChange,
  onCommit,
  onSave,
  onCancel,
  onAltEnter,
}: {
  col: GridColumn;
  text: string;
  error: string | null;
  caret: CaretPlacement;
  readOnly?: boolean;
  /** Shows the date picker (date / timestamp columns). */
  calendar?: boolean;
  onTextChange: (text: string) => void;
  onCommit: (exit: EditorExit) => boolean | void;
  /**
   * ⌘S: stages the text like a blur does and says whether it did (a text that does not parse
   * stays in the editor with its error); the tab is committed after it. Without it ⌘S stages
   * through `onCommit("blur")`.
   */
  onSave?: () => boolean;
  onCancel: () => void;
  /** ⌥↩ — switch to a richer editor; receives the selection so a newline can go at the caret. */
  onAltEnter?: (selStart: number, selEnd: number) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useGrabFocus(ref, caret);
  // While the calendar popover holds focus, the input's blur must not commit.
  const pickerOpen = useRef(false);

  return (
    <>
      <input
        ref={ref}
        value={text}
        readOnly={readOnly}
        title={error ?? undefined}
        aria-label={`Edit ${col.name}`}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onTextChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (isSaveKey(e.nativeEvent)) {
            e.preventDefault();
            if (!e.repeat) commitTabSoon(() => (onSave ? onSave() : onCommit("blur")));
          } else if (e.key === "Enter" && e.altKey) {
            e.preventDefault();
            const el = e.currentTarget;
            onAltEnter?.(el.selectionStart ?? text.length, el.selectionEnd ?? text.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            onCommit("enter");
          } else if (e.key === "Tab") {
            e.preventDefault();
            onCommit(e.shiftKey ? "shiftTab" : "tab");
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        onBlur={(event) => {
          if (!pickerOpen.current && !preserveDraftOnBlur(event)) onCommit("blur");
        }}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          // Same font and size as the cell it covers (one font, tabular digits).
          "bg-surface h-full w-full border-2 px-1.5 text-[12px] tabular-nums outline-none",
          col.align === "right" && "text-right",
          calendar && "pr-6",
          error ? "border-error" : "border-brand",
        )}
      />
      {calendar && !readOnly && (
        <DatePicker
          text={text}
          inputRef={ref}
          openRef={pickerOpen}
          onPick={(date) => onTextChange(mergeDatePart(text, date))}
        />
      )}
    </>
  );
}

function DatePicker({
  text,
  inputRef,
  openRef,
  onPick,
}: {
  text: string;
  inputRef: RefObject<HTMLInputElement | null>;
  openRef: { current: boolean };
  onPick: (yyyyMmDd: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { date } = splitDatePart(text);
  const parsed = date ? parseISO(date) : null;
  const selected = parsed && isValid(parsed) ? parsed : undefined;
  const setBoth = (o: boolean) => {
    if (o) openRef.current = true;
    setOpen(o);
  };
  return (
    <Popover open={open} onOpenChange={setBoth}>
      <PopoverTrigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label="Pick a date"
          title="Pick a date"
          // Keep focus in the input while clicking (its blur would commit).
          onMouseDown={(e) => e.preventDefault()}
          className="text-muted-foreground hover:text-foreground hover:bg-accent absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded"
        >
          <CalendarDays className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto p-0"
        data-scope="grid-edit"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus({ preventScroll: true });
          openRef.current = false;
        }}
      >
        <Calendar
          mode="single"
          autoFocus
          selected={selected}
          defaultMonth={selected}
          onSelect={(d) => {
            if (d) onPick(format(d, "yyyy-MM-dd"));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
