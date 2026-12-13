import { useCallback, useEffect, useRef, useState } from "react";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { useAction } from "@/features/palette/actions";
import { requestWindowClose, useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { LockHost } from "@/features/lock/LockHost";
import { Button } from "@/components/ui/button";
import { kindOf } from "@/features/drivers/catalog";
import { afterWindowLayout } from "@/lib/afterWindowLayout";
import { useUiText } from "@/lib/i18n/messages";
import { ipc, type ConnectionProfile, type DatabaseKind } from "@/lib/ipc";
import { hasUnsaved, useTabsStore } from "@/stores/tabs";
import type { ParsedConnectionUrl } from "./url";
import { ConnectionDialog } from "./ConnectionDialog";
import { HostKeyPromptHost } from "./HostKeyPrompt";
import { PasswordPromptHost } from "./PasswordPrompt";
import { SshPromptHost } from "./SshPrompt";

/** Native child window for the connection form selected in the Welcome provider picker. */
export function ConnectionFormWindow() {
  const text = useUiText();
  const [initial, setInitial] = useState<{
    kind: DatabaseKind;
    profile: ConnectionProfile | null;
    prefill: ParsedConnectionUrl | null;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const formClose = useRef<(() => void) | null>(null);
  const handleNativeClose = useCallback(() => {
    const tabs = useTabsStore.getState();
    if (!formClose.current || !hasUnsaved() || tabs.closeRequest) return tabs.requestWindowClose();
    formClose.current();
    return false;
  }, []);
  useUnsavedGuard(handleNativeClose);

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
    let gone = false;
    void Promise.all([import("@tauri-apps/api/window"), afterWindowLayout()])
      .then(([{ getCurrentWindow }]) => {
        if (gone) return;
        const window = getCurrentWindow();
        return window.show().then(() => window.setFocus());
      })
      .catch((error: unknown) => console.warn("[connection-form] could not show window", error));
    return () => {
      gone = true;
    };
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
            aria-label={text("Close connection form")}
            onClick={close}
          >
            ×
          </Button>
        </header>
        <p role="alert" className="text-muted-foreground p-4 text-sm">
          {text("Could not load this connection form.")} {text(loadError)}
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
          windowCloseRequest={formClose}
          onOpenChange={(open) => {
            if (!open)
              void ipc.windows.closeConnectionForm().catch((error: unknown) => {
                console.warn("[connection-form] could not close the native window", error);
              });
          }}
          onSaved={(profile) => saved(profile, false)}
          onConnect={(profile, testedPassword) =>
            testedPassword === undefined
              ? ipc.windows.connectionFormResult(profile.id, true)
              : ipc.windows.connectionFormResult(profile.id, true, {
                  formPassword: testedPassword,
                  profileRevision: profile.updatedAt,
                })
          }
          onDirtyChange={reportDirty}
        />
      )}
      <UnsavedChangesDialog />
      <LockHost />
      <HostKeyPromptHost />
      <PasswordPromptHost />
      <SshPromptHost />
    </>
  );
}
