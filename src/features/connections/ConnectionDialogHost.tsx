import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ConnectionDialog } from "./ConnectionDialog";
import { ConnectionUrlDialog } from "./ConnectionUrlDialog";
import { ExportConnectionsDialog } from "./ExportConnectionsDialog";
import { GroupNameDialog } from "./GroupNameDialog";
import { knownGroups, saveGroup, useStoredGroups, type GroupAppearanceChanges } from "./groups";
import { ImportConnectionsDialog } from "./ImportConnectionsDialog";
import { useConnectionsIo, type GroupDialogRequest } from "./ioStore";
import { PasswordPromptHost } from "./PasswordPrompt";
import {
  openConnectionDialog,
  takeInlineFileChoice,
  takeNativeFileChoice,
  useConnectionDialog,
  useLauncherPrefs,
} from "./store";
import { profileKeys, useProfiles } from "./useConnections";
import { useOpenProfile } from "./openProfile";
import { listenWindowEvent } from "@/lib/ipc/events";
import { registerWindowWork } from "@/stores/tabs";

/** "New Group…" / "Rename Group…", with the groups it must not clash with. */
function GroupDialogHost() {
  const qc = useQueryClient();
  const request = useConnectionsIo((s) => s.groupDialog);
  const profiles = useProfiles();
  const stored = useStoredGroups();
  const groups = useMemo(
    () => knownGroups(stored.data ?? [], profiles.data ?? []),
    [stored.data, profiles.data],
  );
  const submit = async (
    req: GroupDialogRequest,
    name: string,
    appearance: GroupAppearanceChanges,
  ) => {
    await saveGroup(qc, req, name, appearance);
    if (req.kind === "rename" && req.group !== name)
      useLauncherPrefs.getState().renameCollapsed(req.group, name);
    return true;
  };
  return (
    <GroupNameDialog
      request={request}
      groups={groups}
      onSubmit={submit}
      onClose={() =>
        useConnectionsIo.setState((state) =>
          state.groupDialog === request ? { groupDialog: null } : state,
        )
      }
    />
  );
}

/**
 * The New/Edit connection form and "New connection from URL…", plus the connection list's
 * export / import / group dialogs and the "Ask every time" password prompt, mounted once for the
 * whole app so they open over the workspace as well as on the welcome screen.
 */
export function ConnectionDialogHost() {
  const queryClient = useQueryClient();
  const openProfile = useOpenProfile();
  const [nativeFormWork, setNativeFormWork] = useState<Record<string, string>>({});
  const open = useConnectionDialog((s) => s.open);
  const profile = useConnectionDialog((s) => s.profile);
  const initialKind = useConnectionDialog((s) => s.initialKind);
  const prefill = useConnectionDialog((s) => s.prefill);
  const fileChoice = useConnectionDialog((s) => s.fileChoice);
  const setOpen = useConnectionDialog((s) => s.setOpen);
  const urlOpen = useConnectionDialog((s) => s.urlOpen);
  const setUrlOpen = useConnectionDialog((s) => s.setUrlOpen);
  const exportScope = useConnectionsIo((s) => s.exportScope);
  const importPath = useConnectionsIo((s) => s.importPath);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenWindowEvent(
      "connection:form-result",
      ({ child, profileId, connect, passwordTicket }) => {
        useConnectionDialog.setState({ savedId: profileId });
        // Opening fetches the saved profile independently of the launcher's list.
        if (connect)
          void takeNativeFileChoice(child).then((choice) => {
            if (disposed) choice?.finish();
            else if (passwordTicket) openProfile(profileId, choice, passwordTicket);
            else openProfile(profileId, choice);
          });
        void queryClient
          .invalidateQueries(
            { queryKey: profileKeys.all, exact: true },
            { cancelRefetch: false, throwOnError: true },
          )
          .catch((error: unknown) => {
            console.warn("[connection-form] could not refresh the saved connection", error);
          });
      },
    ).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [openProfile, queryClient]);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenWindowEvent("connection:form-dirty", (event) => {
      if (event.closed) void takeNativeFileChoice(event.child).then((choice) => choice?.finish());
      setNativeFormWork((current) => {
        const next = { ...current };
        if (event.dirty && event.title) next[event.child] = event.title;
        else delete next[event.child];
        return next;
      });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);
  useEffect(
    () =>
      registerWindowWork(() =>
        Object.entries(nativeFormWork).map(([child, title]) => ({
          id: `connection-form:${child}`,
          title,
          count: 1,
        })),
      ),
    [nativeFormWork],
  );
  return (
    <>
      <ConnectionDialog
        open={open}
        profile={profile}
        initialKind={initialKind}
        prefill={prefill}
        onOpenChange={setOpen}
        onCloseAutoFocus={(event) => {
          const { open, restoreInlineFocus } = useConnectionDialog.getState();
          if (!restoreInlineFocus) return;
          event.preventDefault();
          if (open) return;
          useConnectionDialog.setState({ restoreInlineFocus: null });
          restoreInlineFocus();
        }}
        onSaved={(p) => useConnectionDialog.setState({ savedId: p.id })}
        onConnect={
          fileChoice
            ? (saved) => openProfile(saved.id, takeInlineFileChoice(fileChoice) ? fileChoice : null)
            : undefined
        }
      />
      <ConnectionUrlDialog
        open={urlOpen}
        onOpenChange={setUrlOpen}
        onParsed={(parsed) => openConnectionDialog(null, parsed)}
      />
      <ExportConnectionsDialog
        scope={exportScope}
        onClose={() => useConnectionsIo.setState({ exportScope: null })}
      />
      <ImportConnectionsDialog
        path={importPath}
        onClose={() => useConnectionsIo.setState({ importPath: null })}
        onImported={(imported) => {
          const first = imported[0];
          if (first) useConnectionDialog.setState({ savedId: first.id });
        }}
      />
      <GroupDialogHost />
      <PasswordPromptHost />
    </>
  );
}
