import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FormError } from "@/components/FormError";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { LockHost } from "@/features/lock/LockHost";
import { useLockStore } from "@/features/lock/store";
import { useAction } from "@/features/palette/actions";
import { ipc, toIpcError } from "@/lib/ipc";
import {
  EXPORT_NAME_PATTERN_TOKENS,
  expandExportNamePattern,
  type ExportNamePatternContext,
} from "./options";

interface InitialPattern {
  pattern: string;
  context: ExportNamePatternContext;
}

function isInitialPattern(value: unknown): value is InitialPattern {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { pattern?: unknown; context?: unknown };
  if (typeof candidate.pattern !== "string" || typeof candidate.context !== "object") return false;
  if (candidate.context === null) return false;
  const context = candidate.context as Record<string, unknown>;
  return ["connection", "database", "schema", "table", "tag"].every(
    (key) => typeof context[key] === "string",
  );
}

/** Native child window for TablePlus's nested Customize file name editor. */
export function ExportNamePatternWindow() {
  const [initial, setInitial] = useState<InitialPattern | null>(null);
  const [editingPattern, setEditingPattern] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const finishRequested = useRef(false);
  const editorRef = useRef<HTMLElement>(null);
  const patternRef = useRef<HTMLTextAreaElement>(null);
  const selectionRef = useRef({ start: 0, end: 0 });
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const initialRequest = useRef<ReturnType<typeof ipc.windows.takeExportPattern> | null>(null);

  useEffect(() => {
    let gone = false;
    // The backend consumes the request once. Keep it through StrictMode's effect replay.
    initialRequest.current ??= ipc.windows.takeExportPattern();
    void initialRequest.current
      .then((value) => {
        if (gone) return;
        if (!isInitialPattern(value)) {
          void ipc.windows.finishExportPattern(null).catch(() => undefined);
          return;
        }
        selectionRef.current = { start: 0, end: value.pattern.length };
        setInitial(value);
        setEditingPattern(value.pattern);
      })
      .catch((error: unknown) => {
        console.warn("[export] could not load the filename pattern", error);
        if (!gone) void ipc.windows.finishExportPattern(null).catch(() => undefined);
      });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (!initial) return;
    // Set up the text selection before showing the window. A later native focus reply must
    // leave the caret where the user put it.
    const textarea = patternRef.current;
    textarea?.focus();
    textarea?.select();
    if (textarea) selectionRef.current = { start: 0, end: textarea.value.length };
    let gone = false;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        if (gone) return;
        const window = getCurrentWindow();
        await ipc.windows.showExportPattern();
        if (!gone && !finishRequested.current) void window.setFocus().catch(() => undefined);
      })
      .catch((error: unknown) => {
        if (gone) return;
        console.warn("[export] could not show filename editor", error);
        void ipc.windows
          .finishExportPattern(null)
          .catch((finishError: unknown) =>
            console.warn("[export] could not close unavailable filename editor", finishError),
          );
      });
    return () => {
      gone = true;
    };
  }, [initial]);

  useLayoutEffect(() => {
    const selection = pendingSelectionRef.current;
    const textarea = patternRef.current;
    if (!selection || !textarea) return;
    pendingSelectionRef.current = null;
    textarea.focus();
    textarea.setSelectionRange(selection.start, selection.end);
    selectionRef.current = selection;
  }, [editingPattern]);

  const insertToken = (key: string) => {
    const textarea = patternRef.current;
    const start = textarea?.selectionStart ?? selectionRef.current.start;
    const end = textarea?.selectionEnd ?? selectionRef.current.end;
    const insertion = `{${key}}`;
    const next = `${editingPattern.slice(0, start)}${insertion}${editingPattern.slice(end)}`;
    const caret = start + insertion.length;
    selectionRef.current = { start: caret, end: caret };
    if (next === editingPattern) {
      pendingSelectionRef.current = null;
      textarea?.focus();
      textarea?.setSelectionRange(caret, caret);
      return;
    }
    pendingSelectionRef.current = { start: caret, end: caret };
    setEditingPattern(next);
  };

  const finish = useCallback((pattern: string | null) => {
    if (finishRequested.current) return;
    finishRequested.current = true;
    setFinishing(true);
    setFinishError(null);
    void ipc.windows.finishExportPattern(pattern).catch((error: unknown) => {
      console.warn("[export] could not finish filename editor", error);
      finishRequested.current = false;
      setFinishing(false);
      const retry =
        pattern === null
          ? "Could not close the filename editor. Press Escape to retry."
          : "Could not apply the filename pattern. Click OK to retry.";
      setFinishError(`${retry} ${toIpcError(error).message}`);
    });
  }, []);
  useAction("tab.close", () => finish(null));

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (useLockStore.getState().status === "locked") return;
      const target = event.target;
      const inside = target instanceof Node && editorRef.current?.contains(target);
      if (
        event.key === "Escape" &&
        (inside || target === document.body || target === document.documentElement)
      ) {
        event.preventDefault();
        finish(null);
      } else if (inside && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (initial && editingPattern.trim()) finish(editingPattern);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [editingPattern, finish, initial]);

  const preview = initial
    ? expandExportNamePattern(editingPattern, initial.context, new Date())
    : "";

  return (
    <main
      ref={editorRef}
      className="bg-background text-foreground flex h-screen w-screen flex-col gap-4 overflow-hidden p-4"
    >
      <div className="flex min-w-0 items-center gap-3 text-xs">
        <span className="text-muted-foreground shrink-0">File name:</span>
        <code
          aria-label="File name preview"
          className="bg-surface-2 min-w-0 flex-1 truncate rounded px-2 py-1 font-mono"
        >
          {preview || "—"}
        </code>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <label htmlFor="export-file-name-pattern" className="text-xs font-medium">
          Patterns
        </label>
        <Textarea
          ref={patternRef}
          id="export-file-name-pattern"
          aria-label="Patterns"
          value={editingPattern}
          readOnly={finishing}
          onChange={(event) => {
            selectionRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
            setEditingPattern(event.target.value);
          }}
          onSelect={(event) => {
            selectionRef.current = {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            };
          }}
          spellCheck={false}
          autoFocus
          className="min-h-24 flex-1 resize-none font-mono text-xs"
        />
      </div>
      <div className="flex min-h-0 flex-col gap-2">
        <h3 className="text-xs font-medium">Available patterns</h3>
        <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
          {EXPORT_NAME_PATTERN_TOKENS.map((token) => (
            <Button
              key={token.key}
              type="button"
              variant="outline"
              size="xs"
              disabled={!initial || finishing}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insertToken(token.key)}
            >
              {token.label}
            </Button>
          ))}
        </div>
      </div>
      {finishError && (
        <FormError clamp title={finishError} className="shrink-0">
          {finishError}
        </FormError>
      )}
      <footer className="flex shrink-0 justify-center">
        <Button
          type="button"
          size="sm"
          disabled={!initial || !editingPattern.trim() || finishing}
          onClick={() => finish(editingPattern)}
          className="min-w-[7.5rem]"
        >
          OK
        </Button>
      </footer>
      <LockHost manageIdle={false} />
    </main>
  );
}
