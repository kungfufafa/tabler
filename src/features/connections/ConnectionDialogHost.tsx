import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConnectionDialog } from "./ConnectionDialog";
import { ConnectionUrlDialog } from "./ConnectionUrlDialog";
import { ExportConnectionsDialog } from "./ExportConnectionsDialog";
import { GroupNameDialog } from "./GroupNameDialog";
import { knownGroups, useGroupActions, useStoredGroups } from "./groups";
import { ImportConnectionsDialog } from "./ImportConnectionsDialog";
import { useConnectionsIo, type GroupDialogRequest } from "./ioStore";
import { PasswordPromptHost } from "./PasswordPrompt";
import { openConnectionDialog, useConnectionDialog, useLauncherPrefs } from "./store";
import { profileKeys, useProfiles } from "./useConnections";
import { useOpenProfile } from "./openProfile";
import { ipc } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";

/** "New Group…" / "Rename Group…", with the groups it must not clash with. */
function GroupDialogHost() {
  const request = useConnectionsIo((s) => s.groupDialog);
  const profiles = useProfiles();
  const stored = useStoredGroups();
  const actions = useGroupActions();
  const groups = useMemo(
    () => knownGroups(stored.data ?? [], profiles.data ?? []),
    [stored.data, profiles.data],
  );
  const submit = async (req: GroupDialogRequest, name: string) => {
    if (req.kind === "new") {
      const created = await actions.create(name);
      if (created && req.moveIds.length > 0) return actions.moveTo(req.moveIds, name);
      return created;
    }
    const renamed = await actions.rename(req.group, name);
    if (renamed) useLauncherPrefs.getState().renameCollapsed(req.group, name);
    return renamed;
  };
  return (
    <GroupNameDialog
      request={request}
      groups={groups}
      onSubmit={submit}
      onClose={() => useConnectionsIo.setState({ groupDialog: null })}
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
  const setOpen = useConnectionDialog((s) => s.setOpen);
  const urlOpen = useConnectionDialog((s) => s.urlOpen);
  const setUrlOpen = useConnectionDialog((s) => s.setUrlOpen);
  const exportScope = useConnectionsIo((s) => s.exportScope);
  const importPath = useConnectionsIo((s) => s.importPath);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenEvent("connection:form-result", (event) => {
      if (event.notice) toast.success(event.notice);
      void (async () => {
        await queryClient.invalidateQueries({ queryKey: profileKeys.all });
        await queryClient.fetchQuery({
          queryKey: profileKeys.all,
          queryFn: ipc.profiles.list,
          staleTime: 0,
        });
        useConnectionDialog.setState({ savedId: event.profileId });
        if (event.connect) openProfile(event.profileId);
      })().catch((error: unknown) => {
        console.warn("[connection-form] could not refresh the saved connection", error);
      });
    }).then((unlisten) => {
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
    void listenEvent("connection:form-dirty", (event) => {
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
  // Owned picker/form windows stay above this window and would cover its close prompt.
  const closePromptShown = useTabsStore((s) => s.closeRequest?.kind === "window");
  useEffect(() => {
    if (!closePromptShown) return;
    void ipc.windows.hideConnectionChildren(true).catch(() => undefined);
    return () => void ipc.windows.hideConnectionChildren(false).catch(() => undefined);
  }, [closePromptShown]);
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
        onSaved={(p) => useConnectionDialog.setState({ savedId: p.id })}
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
