import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { create } from "zustand";
import { tablesWithPendingEdits } from "@/features/structure/invalidate";
import { ipc, toIpcError } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { beginConnectionSessionChange, useConnectionSessionChanges } from "./sessionChange";

/** Connection ▸ View Using Encoding… */
export const useEncodingDialog = create<{
  connectionId: string | null;
  session: number;
}>()(() => ({
  connectionId: null,
  session: 0,
}));

export function openEncodingDialog(connectionId: string): void {
  useEncodingDialog.setState((state) => ({ connectionId, session: state.session + 1 }));
}

/** UTF-8 encoding names of MySQL and PostgreSQL (case-insensitive); none or blank: the default. */
const UTF8_ENCODINGS = new Set(["utf8", "utf-8", "utf8mb3", "utf8mb4", "unicode"]);

/**
 * Whether `name` is a UTF-8 encoding. Tabler reads and writes text as UTF-8, so a session with
 * another one (latin1, sjis…) is read-only: the backend refuses writes (`conn_options`).
 */
export function isUtf8Encoding(name: string | null | undefined): boolean {
  const n = name?.trim().toLowerCase();
  return !n || UTF8_ENCODINGS.has(n);
}

/** Why a session that reads another encoding is read-only (View Using Encoding…). */
export const NON_UTF8_NOTE =
  "Tabler reads and writes text as UTF-8. With another encoding the session is read-only, so edits cannot be stored mis-encoded. Use Reset to leave it.";

export const WAIT_FOR_DATABASE_SWITCH = "Wait for the database switch to finish.";

export const encodingKey = (connectionId: string) => ["connectionEncoding", connectionId] as const;

/** Every cached query of the connection refetches (tabs, sidebar, completion…). */
export function reloadConnection(qc: QueryClient, connectionId: string): void {
  void qc.invalidateQueries({
    predicate: (q) => q.queryKey.some((part) => part === connectionId),
  });
}

/** Applies `encoding` (null: the connection's own) to the open session and reloads its tabs. */
export async function applyEncoding(
  qc: QueryClient,
  connectionId: string,
  encoding: string | null,
): Promise<boolean> {
  const pending = useConnectionSessionChanges.getState().pending.get(connectionId);
  if (pending !== undefined) {
    if (pending === "database") toast.error(WAIT_FOR_DATABASE_SWITCH);
    return false;
  }
  const held = tablesWithPendingEdits(connectionId);
  if (held.length > 0) {
    toast.error("Commit or discard the changes first", {
      description: `Tables with uncommitted edits: ${held.map((t) => t.name).join(", ")}`,
    });
    return false;
  }
  const endChange = beginConnectionSessionChange(connectionId, "encoding");
  if (!endChange) return false;
  const name = useConnectionsStore.getState().byId[connectionId]?.info.name;
  try {
    const info = await ipc.connections.setEncoding(connectionId, encoding);
    useConnectionsStore.getState().setInfo(info);
    reloadConnection(qc, connectionId);
    return true;
  } catch (err) {
    toast.error(
      name ? `Could not change the encoding of ${name}` : "Could not change the encoding",
      {
        description: toIpcError(err).message,
      },
    );
    return false;
  } finally {
    endChange();
  }
}
