import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { capsOf } from "@/lib/caps";
import { DESCRIPTORS } from "@/features/drivers/catalog";
import { hasSingleHost } from "@/features/export/singleHost";
import { closeExport, useExportStore } from "@/features/export/store";
import { beginWorkspaceActivation, showWorkspace } from "@/features/tabs/workspaces";
import { ipc, toIpcError, type ConnectionProfile, type ProfileInput } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { rememberClosedWorkspace } from "@/stores/sessionPersist";
import { useUiStore } from "@/stores/ui";
import { closeConnectionTabs } from "./closeGuard";
import {
  askConnectionPassword,
  isPromptCancelled,
  PasswordPromptCancelled,
  takeHandedOverPassword,
} from "./passwordPromptStore";
import { openConnectionDialog } from "./store";

export const profileKeys = {
  all: ["profiles"] as const,
  detail: (id: string) => ["profiles", id, "detail"] as const,
  secret: (id: string) => ["profiles", id, "secret"] as const,
};

/** Each renderer has its own cache of profiles saved by any Tabler window. */
export function useProfileChanges() {
  const qc = useQueryClient();
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const listQuery = { queryKey: profileKeys.all, exact: true };
    const refreshList = () => void qc.invalidateQueries(listQuery);
    const refreshChangedList = async () => {
      const list = qc.getQueryState(profileKeys.all);
      // Invalidating an initial read can reuse the request made before the profile edit.
      if (list?.fetchStatus === "fetching" && list.data === undefined)
        await qc.cancelQueries(listQuery);
      if (!cancelled) refreshList();
    };
    void listenEvent("profile:changed", (id) => {
      if (cancelled) return;
      void refreshChangedList();
      void qc.invalidateQueries({ queryKey: profileKeys.detail(id) });
      void qc.invalidateQueries({ queryKey: profileKeys.secret(id) });
    })
      .then((stop) => {
        if (cancelled) stop();
        else {
          unlisten = stop;
          // Catch a saved profile from another window while this listener was registering.
          refreshList();
        }
      })
      .catch((error: unknown) =>
        console.warn("[profiles] could not listen for profile changes", error),
      );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [qc]);
}

export function useProfiles() {
  return useQuery({ queryKey: profileKeys.all, queryFn: ipc.profiles.list, staleTime: 60_000 });
}

export function fetchConnectionProfile(qc: QueryClient, id: string) {
  // A profile can be opened before the list loads or after an edit in another window.
  return qc.fetchQuery({
    queryKey: profileKeys.detail(id),
    queryFn: () => ipc.profiles.get(id),
    networkMode: "always", // The app stores profiles locally.
    staleTime: 0,
    retry: false,
  });
}

export function useSecretStatus(id: string | null) {
  return useQuery({
    queryKey: profileKeys.secret(id ?? ""),
    queryFn: () => ipc.profiles.secretStatus(id!),
    enabled: id !== null,
  });
}

export function useSaveProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ input, preserveTag }: { input: ProfileInput; preserveTag: boolean }) =>
      preserveTag ? ipc.profiles.save(input, true) : ipc.profiles.save(input),
    onSuccess: (profile) => {
      // Show the saved profile right away, then refetch the list.
      qc.setQueryData<ConnectionProfile[]>(profileKeys.all, (list) =>
        list
          ? list.some((p) => p.id === profile.id)
            ? list.map((p) => (p.id === profile.id ? profile : p))
            : [...list, profile]
          : list,
      );
      void qc.invalidateQueries({ queryKey: profileKeys.all });
      void qc.invalidateQueries({ queryKey: profileKeys.secret(profile.id) });
    },
  });
}

export function useDeleteProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => ipc.profiles.delete(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: profileKeys.all }),
    onError: (e) => toast.error("Could not delete connection", { description: e.message }),
  });
}

export function useDuplicateProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => ipc.profiles.duplicate(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: profileKeys.all }),
    onError: (e) => toast.error("Could not duplicate connection", { description: e.message }),
  });
}

// ---- SSH host keys ---------------------------------------------------------------------------

/** `payload.data` of SSH_HOST_KEY_UNKNOWN / SSH_HOST_KEY_CHANGED errors. */
export interface HostKeyInfo {
  host: string;
  port: number;
  /** OpenSSH algorithm name, e.g. `ssh-ed25519`. */
  keyType: string;
  /** `SHA256:<base64>`. */
  fingerprint: string;
  /** True when the server presents a different key than the one trusted before. */
  changed: boolean;
}

/** The host key a connect / test was refused over, or null for any other error. */
export function hostKeyFromError(err: unknown): HostKeyInfo | null {
  const e = toIpcError(err);
  if (e.code !== "SSH_HOST_KEY_UNKNOWN" && e.code !== "SSH_HOST_KEY_CHANGED") return null;
  const d = (
    typeof e.payload.data === "object" && e.payload.data !== null ? e.payload.data : {}
  ) as Partial<Record<keyof HostKeyInfo, unknown>>;
  return {
    host: typeof d.host === "string" ? d.host : "unknown host",
    port: typeof d.port === "number" ? d.port : 22,
    keyType: typeof d.keyType === "string" ? d.keyType : "",
    fingerprint: typeof d.fingerprint === "string" ? d.fingerprint : "",
    changed: e.code === "SSH_HOST_KEY_CHANGED",
  };
}

/** `ssh-ed25519` → `ED25519`, `ecdsa-sha2-nistp256` → `ECDSA`, `rsa-sha2-512` → `RSA`. */
export function keyTypeLabel(keyType: string): string {
  const k = keyType.toLowerCase();
  if (k.includes("ed25519")) return "ED25519";
  if (k.includes("ed448")) return "ED448";
  if (k.startsWith("ecdsa") || k.includes("nistp")) return "ECDSA";
  if (k.includes("rsa")) return "RSA";
  if (k.includes("dss") || k.includes("dsa")) return "DSA";
  return keyType ? keyType.toUpperCase() : "Host";
}

export type HostKeyPurpose = "connect" | "test";

export interface HostKeyPromptRequest extends HostKeyInfo {
  id: number;
  profileId: string;
  purpose: HostKeyPurpose;
  /** Connection name, for context ("Connecting to …"). */
  label: string | null;
}

export interface HostKeyDecision {
  /** Also append the key to ~/.ssh/known_hosts. */
  persist: boolean;
}

/**
 * How a prompt ended: trusted (`HostKeyDecision`), declined (null), or "abandoned" when the prompt
 * went away before anyone answered it (its host unmounted).
 */
export type HostKeyAnswer = HostKeyDecision | null | "abandoned";

/** Prompts waiting for an answer; the first one is on screen (see `HostKeyPromptHost`). */
export const useHostKeyPromptStore = create<{ queue: HostKeyPromptRequest[] }>()(() => ({
  queue: [],
}));

/** Name of the single-host slot `HostKeyPromptHost` registers. */
export const HOST_KEY_PROMPT_HOST = "ssh-host-key-prompt";

let nextPromptId = 0;
const resolvers = new Map<number, (answer: HostKeyAnswer) => void>();

/**
 * Shows the host-key prompt and resolves with the user's answer (null = cancelled / closed,
 * "abandoned" = the prompt host went away first). Returns null right away when no prompt host is
 * mounted, so callers fall back to the plain error.
 */
export function requestHostKeyDecision(
  req: Omit<HostKeyPromptRequest, "id">,
): Promise<HostKeyAnswer> | null {
  if (!hasSingleHost(HOST_KEY_PROMPT_HOST)) return null;
  const id = ++nextPromptId;
  return new Promise((resolve) => {
    resolvers.set(id, resolve);
    useHostKeyPromptStore.setState((s) => ({ queue: [...s.queue, { ...req, id }] }));
  });
}

/** Answers prompt `id` (idempotent: later answers for the same prompt are ignored). */
export function answerHostKeyPrompt(id: number, decision: HostKeyDecision | null): void {
  const resolve = resolvers.get(id);
  resolvers.delete(id);
  useHostKeyPromptStore.setState((s) =>
    s.queue.some((r) => r.id === id) ? { queue: s.queue.filter((r) => r.id !== id) } : s,
  );
  resolve?.(decision);
}

/**
 * Ends every pending prompt as "abandoned", so the connects / tests waiting on them report their
 * original error instead of hanging. Called when the last prompt host unmounts.
 */
export function abandonHostKeyPrompts(): void {
  const pending = [...resolvers.values()];
  resolvers.clear();
  useHostKeyPromptStore.setState((s) => (s.queue.length > 0 ? { queue: [] } : s));
  pending.forEach((resolve) => resolve("abandoned"));
}

const declined = new WeakSet<object>();

/** True for a host-key error the user already saw in the prompt and did not trust: no extra toast. */
export function hostKeyDeclined(err: unknown): boolean {
  return typeof err === "object" && err !== null && declined.has(err);
}

/**
 * Runs `run` (a connect or a connection test); when the SSH server's key is unknown, asks the user
 * to trust it, records the answer with `accept_host_key` (the backend parks pending keys by profile
 * id) and retries. A changed key only shows the warning. Rethrows the original error when the user
 * declines (`hostKeyDeclined` is then true for it), or when no prompt can be shown or it goes away
 * unanswered.
 */
export async function withHostKeyTrust<T>(
  profileId: string,
  purpose: HostKeyPurpose,
  label: string | null,
  run: () => Promise<T>,
  isCurrent?: () => boolean,
): Promise<T> {
  const requireCurrent = () => {
    if (isCurrent?.() === false) throw new PasswordPromptCancelled();
  };
  let accepted: string | null = null;
  for (;;) {
    requireCurrent();
    try {
      return await run();
    } catch (err) {
      requireCurrent();
      const key = hostKeyFromError(err);
      // Refused again for the key just trusted: report it instead of asking forever.
      if (!key || key.fingerprint === accepted) throw err;
      const asking = requestHostKeyDecision({ ...key, profileId, purpose, label });
      if (!asking) throw err;
      const decision = await asking;
      requireCurrent();
      // Nobody answered (the prompt was unmounted): report the error as if there were no prompt.
      if (decision === "abandoned") throw err;
      if (!decision || key.changed) {
        if (typeof err === "object" && err !== null) declined.add(err);
        throw err;
      }
      await ipc.connections.acceptHostKey(profileId, key.fingerprint, decision.persist);
      accepted = key.fingerprint;
    }
  }
}

/** Tests an unsaved profile; SSH host keys are confirmed under the form's (unsaved) profile id. */
export function useTestConnection() {
  return useMutation({
    mutationFn: ({ input, isCurrent }: { input: ProfileInput; isCurrent: () => boolean }) =>
      withHostKeyTrust(
        input.profile.id,
        "test",
        input.profile.name.trim() || null,
        () => ipc.profiles.test(input),
        isCurrent,
      ),
  });
}

type ConnectProfile = string | { profileId: string; passwordTicket: string };
const connectProfileId = (request: ConnectProfile) =>
  typeof request === "string" ? request : request.profileId;

/** Opens and registers a connection. Foreground requests follow the user's workspace selection. */
export function useConnect({
  foreground = true,
  chooseDatabase = foreground,
}: { foreground?: boolean; chooseDatabase?: boolean } = {}) {
  const qc = useQueryClient();
  return useMutation({
    onMutate: () => ({
      activation: foreground ? beginWorkspaceActivation() : undefined,
      chooseDatabase,
    }),
    mutationFn: async (request: ConnectProfile) => {
      const profileId = connectProfileId(request);
      const profile = await fetchConnectionProfile(qc, profileId);
      const label = profile.name.trim() || null;
      if (typeof request !== "string") {
        let ticket: string | undefined = request.passwordTicket;
        return withHostKeyTrust(profileId, "connect", label, async () => {
          if (ticket !== undefined) {
            const current = ticket;
            ticket = undefined;
            return ipc.connections.connect(profileId, undefined, undefined, undefined, current);
          }
          // SSH trust can require another connection attempt after the ticket was consumed.
          const password = await askConnectionPassword(profile.name, "connect", profile.driver);
          return ipc.connections.connect(profileId, password);
        });
      }
      const password =
        profile.options.passwordMode === "ask"
          ? (takeHandedOverPassword(profileId) ??
            (await askConnectionPassword(profile.name, "connect", profile.driver)))
          : undefined;
      return withHostKeyTrust(profileId, "connect", label, () =>
        password === undefined
          ? ipc.connections.connect(profileId)
          : ipc.connections.connect(profileId, password),
      );
    },
    onSuccess: (info, input, request) => {
      const profileId = connectProfileId(input);
      const profile = qc.getQueryData<ConnectionProfile>(profileKeys.detail(profileId));
      const activation = request?.activation;
      const needsDatabaseChoice =
        request?.chooseDatabase &&
        capsOf(info).namespaces.databases &&
        DESCRIPTORS[info.driver].location !== "file" &&
        (!info.currentDatabase || (profile !== undefined && !profile.database?.trim()));
      // File profiles select their catalog by path. Network drivers can use a maintenance
      // database to discover the server (e.g. postgres) while waiting for a database choice.
      // Like TablePlus, the workspace then opens empty: the database list waits for the user
      // (⌘K, the toolbar, or the sidebar's "Choose database") instead of covering the window.
      useConnectionsStore
        .getState()
        .add(needsDatabaseChoice ? { ...info, currentDatabase: null } : info, {
          activate: false,
        });
      if (activation?.isCurrent()) {
        activation.cancel();
        showWorkspace(info.connectionId);
      }
      void qc.invalidateQueries({ queryKey: profileKeys.all });
    },
    onError: (e, input) => {
      // The host-key prompt already told the user why the connection was not opened; a
      // cancelled password prompt or SSH question (2FA code) needs no message.
      if (hostKeyDeclined(e) || isPromptCancelled(e) || toIpcError(e).code === "CANCELLED") return;
      const profileId = connectProfileId(input);
      const profile =
        qc.getQueryData<ConnectionProfile>(profileKeys.detail(profileId)) ??
        qc.getQueryData<ConnectionProfile[]>(profileKeys.all)?.find((p) => p.id === profileId);
      // Most failures are a wrong host, password or database: Edit… goes straight back to the
      // form to fix it (TablePlus keeps that form one step away).
      toast.error(`Could not connect${profile ? ` to ${profile.name}` : ""}`, {
        description: e.message,
        action: profile
          ? { label: "Edit…", onClick: () => openConnectionDialog(profile) }
          : undefined,
      });
    },
    onSettled: (_info, _error, _profileId, request) => request?.activation?.cancel(),
  });
}

/**
 * Raw disconnect: drops the connection's tabs without asking. UI entry points go through
 * `useGuardedDisconnect` so unsaved work gets the "Discard changes?" prompt first.
 */
export function useDisconnect() {
  return useMutation({
    mutationFn: disconnect,
  });
}

function removeFromWorkspace(connectionId: string): void {
  const ui = useUiStore.getState();
  const leavingMetrics =
    ui.view === "metrics" && useConnectionsStore.getState().activeId === connectionId;
  rememberClosedWorkspace(connectionId);
  useTabsStore.getState().closeForConnection(connectionId);
  useConnectionsStore.getState().remove(connectionId);
  if (useConnectionsStore.getState().order.length === 0) ui.setView("launcher");
  else if (leavingMetrics) ui.setView("workspace");
}

async function disconnect(connectionId: string): Promise<void> {
  const connections = useConnectionsStore.getState();
  if (connections.disconnecting.includes(connectionId)) return;
  const exporting = useExportStore.getState().run?.connectionId === connectionId;
  // A reconnect's reply may arrive while native teardown is still closing the old tunnel.
  useConnectionsStore.setState({ disconnecting: [...connections.disconnecting, connectionId] });
  try {
    if (exporting) {
      // A multi-database export can make more IPC calls after the current one completes. Keep the
      // backend connection (and the workspace's claim for close/quit) until the whole job has ended.
      const finished = new Promise<void>((resolve) => {
        const off = useExportStore.subscribe((s) => {
          if (s.run?.connectionId === connectionId) return;
          off();
          resolve();
        });
      });
      closeExport();
      removeFromWorkspace(connectionId);
      await finished;
    }
    await ipc.connections.disconnect(connectionId);
  } finally {
    if (!exporting) removeFromWorkspace(connectionId);
    useConnectionsStore.setState((s) => ({
      disconnecting: s.disconnecting.filter((id) => id !== connectionId),
    }));
  }
}

/**
 * Disconnect behind the unsaved-changes guard: the connection's tabs are closed first (asking when
 * any hold staged edits or an unsaved query). Resolves false when the user kept them.
 */
export function useGuardedDisconnect(): (connectionId: string) => Promise<boolean> {
  const { mutate } = useDisconnect();
  return useCallback(
    (connectionId: string) => closeConnectionTabs(connectionId, () => mutate(connectionId)),
    [mutate],
  );
}
