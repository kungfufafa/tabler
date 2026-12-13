import { create } from "zustand";
import { toast } from "sonner";
import { blockSessionSwitchDuringRestore } from "@/features/commit/store";

type SessionChange = "database" | "encoding";

export const useConnectionSessionChanges = create<{
  pending: ReadonlyMap<string, SessionChange>;
}>()(() => ({ pending: new Map() }));

/** A renderer must wait for the replacement session and its updated connection info. */
export function blockWhileChangingEncoding(connectionId: string): boolean {
  if (useConnectionSessionChanges.getState().pending.get(connectionId) !== "encoding") return false;
  toast.error("Wait for the encoding change to finish.", {
    id: `safe-mode-target:${connectionId}`,
  });
  return true;
}

/**
 * Keep both session replacements exclusive until the renderer applies their full connection info.
 * Native serialization alone cannot order independently delivered IPC replies.
 */
export function beginConnectionSessionChange(
  connectionId: string,
  change: SessionChange,
): (() => void) | null {
  const { pending } = useConnectionSessionChanges.getState();
  if (pending.has(connectionId)) return null;
  if (change === "database" && blockSessionSwitchDuringRestore(connectionId)) return null;
  useConnectionSessionChanges.setState({ pending: new Map(pending).set(connectionId, change) });
  return () => {
    useConnectionSessionChanges.setState((state) => {
      const pending = new Map(state.pending);
      pending.delete(connectionId);
      return { pending };
    });
  };
}
