import { ipc, isMock } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { isWindows } from "@/lib/platform";
import type { ExportNamePatternContext } from "./options";

type PatternResult = { child: string; pattern: string | null };

export type PatternEditorResult =
  { kind: "applied"; pattern: string } | { kind: "cancelled" } | { kind: "unavailable" };

/** Opens the Windows native child window; callers keep their in-page dialog as a fallback. */
export async function editExportNamePattern(
  pattern: string,
  context: ExportNamePatternContext,
): Promise<PatternEditorResult> {
  if (!isWindows || isMock) return { kind: "unavailable" };

  let child: string | null = null;
  let early: PatternResult[] = [];
  let resolveResult!: (result: PatternResult) => void;
  const result = new Promise<PatternResult>((resolve) => {
    resolveResult = resolve;
  });

  try {
    const unlisten = await listenWindowEvent("export:pattern-result", (event) => {
      if (child === null) {
        early.push(event);
      } else if (event.child === child) {
        resolveResult(event);
      }
    });
    try {
      child = await ipc.windows.openExportPattern(pattern, context);
      const pending = early.find((event) => event.child === child);
      early = [];
      if (pending) resolveResult(pending);
      const finished = await result;
      return finished.pattern === null
        ? { kind: "cancelled" }
        : { kind: "applied", pattern: finished.pattern };
    } finally {
      unlisten();
    }
  } catch {
    return { kind: "unavailable" };
  }
}
