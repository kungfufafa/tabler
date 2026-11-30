import { useCallback, useEffect, useState } from "react";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { useAction } from "@/features/palette/actions";
import { requestWindowClose, useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { PrefsLoader } from "@/features/settings/SettingsPanel";
import { LockHost } from "@/features/lock/LockHost";
import { Button } from "@/components/ui/button";
import { kindOf } from "@/features/drivers/catalog";
import { ipc, type ConnectionProfile, type DatabaseKind } from "@/lib/ipc";
import type { ParsedConnectionUrl } from "./url";
import { ConnectionDialog } from "./ConnectionDialog";
import { HostKeyPromptHost } from "./HostKeyPrompt";
import { PasswordPromptHost } from "./PasswordPrompt";
import { SshPromptHost } from "./SshPrompt";

/** Native child window for the connection form selected in the Welcome provider picker. */
export function ConnectionFormWindow() {
  const [initial, setInitial] = useState<{
    kind: DatabaseKind;
    profile: ConnectionProfile | null;
    prefill: ParsedConnectionUrl | null;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useUnsavedGuard();

  const close = useCallback(() => void requestWindowClose(), []);
  useAction("tab.close", close);
  const reportDirty = useCallback((dirty: boolean, title: string) => {
    void ipc.windows.connectionFormDirty(dirty, title).catch((error: unknown) => {
      console.warn("[connection-form] could not report unsaved edits", error);
    });
  }, []);

  useEffect(() => {
    let gone = false;
    void ipc.windows
      .takeConnectionFormKind()
      .then(async (picked) => {
        if (!picked) throw new Error("The selected database is no longer available.");
        const [profileId, prefill] = await Promise.all([
          ipc.windows.takeConnectionFormProfileId(),
          ipc.windows.takeConnectionFormPrefill(),
        ]);
        const profile = profileId ? await ipc.profiles.get(profileId) : null;
        if (profileId && !profile) throw new Error("The connection to edit could not be found.");
        if (!gone)
          setInitial({
            kind: profile ? kindOf(profile) : picked,
            profile,
            prefill: prefill as ParsedConnectionUrl | null,
          });
      })
      .catch((error: unknown) => {
        console.warn("[connection-form] could not read the selected database", error);
        if (!gone) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (!initial && !loadError) return;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        const window = getCurrentWindow();
        return window.show().then(() => window.setFocus());
      })
      .catch((error: unknown) => console.warn("[connection-form] could not show window", error));
  }, [initial, loadError]);

  const saved = (profile: ConnectionProfile, connect: boolean) =>
    void ipc.windows.connectionFormResult(profile.id, connect).catch((error: unknown) => {
      console.warn("[connection-form] could not notify the owner window", error);
    });

  if (loadError)
    return (
      <main className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden">
        <header className="border-border flex h-8 shrink-0 items-center justify-end border-b px-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close connection form"
            onClick={close}
          >
            ×
          </Button>
        </header>
        <p role="alert" className="text-muted-foreground p-4 text-sm">
          Could not load this connection form: {loadError}
        </p>
      </main>
    );

  return (
    <>
      {initial && (
        <ConnectionDialog
          open
          profile={initial.profile}
          initialKind={initial.profile ? null : initial.kind}
          prefill={initial.prefill}
          windowMode
          onOpenChange={(open) => {
            if (!open)
              void ipc.windows.closeConnectionForm().catch((error: unknown) => {
                console.warn("[connection-form] could not close the native window", error);
              });
          }}
          onSaved={(profile) => saved(profile, false)}
          onSaveNotice={(profile, notice) =>
            void ipc.windows.connectionFormResult(profile.id, false, notice).catch(() => undefined)
          }
          onConnect={(profile) => ipc.windows.connectionFormResult(profile.id, true)}
          onDirtyChange={reportDirty}
        />
      )}
      <UnsavedChangesDialog />
      <PrefsLoader />
      <LockHost />
      <HostKeyPromptHost />
      <PasswordPromptHost />
      <SshPromptHost />
    </>
  );
}
