import { create } from "zustand";
import { ipc, toIpcError, type AssistantAgentStatus, type AssistantProvider } from "@/lib/ipc";

/**
 * Whether Claude Code / Codex are installed and signed in, per provider and chosen path. Read
 * when Settings or the composer shows the agent, and again on Refresh.
 */

type Entry =
  | { kind: "loading" }
  | { kind: "ready"; status: AssistantAgentStatus }
  | { kind: "error"; message: string };

interface AgentStatusState {
  byKey: Record<string, Entry>;
}

export const useAgentStatusStore = create<AgentStatusState>()(() => ({ byKey: {} }));

/** Keys whose first read was started. */
const requested = new Set<string>();

const keyOf = (provider: AssistantProvider, path: string | null) =>
  `${provider}\u0000${path ?? ""}`;

/** Reads the status (again). */
export async function refreshAgentStatus(
  provider: AssistantProvider,
  path: string | null,
): Promise<void> {
  const key = keyOf(provider, path);
  useAgentStatusStore.setState((s) => ({ byKey: { ...s.byKey, [key]: { kind: "loading" } } }));
  let entry: Entry;
  try {
    entry = { kind: "ready", status: await ipc.assistant.agentStatus(provider, path) };
  } catch (err) {
    entry = { kind: "error", message: toIpcError(err).message };
  }
  useAgentStatusStore.setState((s) => ({ byKey: { ...s.byKey, [key]: entry } }));
}

/** The status, read once when first asked for. */
export function useAgentStatus(provider: AssistantProvider, path: string | null): Entry | null {
  const key = keyOf(provider, path);
  const entry = useAgentStatusStore((s) => s.byKey[key] ?? null);
  if (entry === null && !requested.has(key)) {
    requested.add(key);
    queueMicrotask(() => void refreshAgentStatus(provider, path));
  }
  return entry;
}

/** Test-only. */
export function resetAgentStatusForTests(): void {
  requested.clear();
  useAgentStatusStore.setState({ byKey: {} });
}
