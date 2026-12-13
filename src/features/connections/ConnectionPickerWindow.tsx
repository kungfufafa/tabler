import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { visibleKinds } from "@/features/drivers/catalog";
import { useAction } from "@/features/palette/actions";
import { useUiText } from "@/lib/i18n/messages";
import { ipc, isMock, isTauri, toIpcError, type DatabaseKind } from "@/lib/ipc";
import { CONNECTION_PICKER_WINDOW_PREFIX } from "@/lib/windowKind";
import { useAppInfo } from "@/stores/appInfo";
import { DriverPicker, matchingKinds } from "./ConnectionDialog";
import { useConnectionPickerPrefs } from "./store";

async function closeOrphanedPicker(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const window = getCurrentWindow();
  if (!window.label.startsWith(CONNECTION_PICKER_WINDOW_PREFIX))
    throw new Error("Could not close the window");
  await window.destroy();
}

/** Native child window shown by the Welcome screen's Add Connection actions. */
export function ConnectionPickerWindow() {
  const text = useUiText();
  const built = visibleKinds(useAppInfo());
  const lastKind = useConnectionPickerPrefs((s) => s.lastKind);
  const setLastKind = useConnectionPickerPrefs((s) => s.setLastKind);
  const [pickedKind, setPickedKind] = useState<DatabaseKind | null>(null);
  const [query, setQuery] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [orphaned, setOrphaned] = useState(false);
  const orphanedRef = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const finishing = useRef(false);
  const kinds = matchingKinds(built, query);
  // A delayed catalog can add the remembered provider, but it must keep a user's choice.
  const preferredKind = pickedKind ?? lastKind ?? "mysql";
  const kind = kinds.includes(preferredKind) ? preferredKind : kinds[0];

  useEffect(() => {
    if (isMock) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const window = getCurrentWindow();
      return window.show().then(() => window.setFocus());
    });
  }, []);

  const finish = useCallback((request: () => Promise<void>, closingRegisteredPicker = false) => {
    if (finishing.current) return;
    finishing.current = true;
    setFailure(null);
    void request().catch(async (cause: unknown) => {
      const error = toIpcError(cause);
      if (
        isTauri() &&
        error.code === "INTERNAL" &&
        error.message === "invalid connection picker window"
      ) {
        // The native registry has already retired this child. Retrying its actions cannot succeed.
        orphanedRef.current = true;
        setOrphaned(true);
        if (closingRegisteredPicker) {
          try {
            await closeOrphanedPicker();
            return;
          } catch (closeError) {
            setFailure(toIpcError(closeError).message);
          }
        }
      } else {
        setFailure(error.message);
      }
      finishing.current = false;
    });
  }, []);
  const close = useCallback(() => {
    if (orphanedRef.current) finish(closeOrphanedPicker);
    else finish(ipc.windows.closeConnectionPicker, true);
  }, [finish]);
  useAction("tab.close", close);

  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat)
        return;
      event.preventDefault();
      if (finishing.current) return;
      const input = search.current;
      if (input?.value && !orphanedRef.current) {
        setQuery("");
        input.focus({ preventScroll: true });
        return;
      }
      close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [close]);

  useLayoutEffect(() => {
    if (orphaned) closeButton.current?.focus({ preventScroll: true });
  }, [orphaned]);

  const choose = (picked: DatabaseKind) => {
    if (orphanedRef.current || !kinds.includes(picked)) return;
    finish(() => {
      setLastKind(picked);
      return ipc.windows.selectConnectionKind(picked);
    });
  };

  return (
    <main
      className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden"
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" || !event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <header className="shrink-0 px-2 pt-4 pb-2">
        <div className="relative">
          <Search
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          />
          <Input
            ref={search}
            value={query}
            disabled={orphaned}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing)
                return;
              if (!kind) return;
              event.preventDefault();
              choose(kind);
            }}
            aria-label={text("Search databases")}
            placeholder={text("Search…")}
            className="h-[22px] pl-7 text-xs focus-visible:border-[#26b7dc] focus-visible:ring-0"
            spellCheck={false}
            autoComplete="off"
            autoFocus
          />
        </div>
      </header>
      <section
        inert={orphaned}
        className="border-border mx-2 min-h-0 flex-1 overflow-y-auto rounded-md border p-3"
      >
        <DriverPicker
          kinds={kinds}
          wide={built.length > 4}
          value={kind ?? preferredKind}
          onChange={setPickedKind}
          onConfirm={choose}
        />
      </section>
      {(orphaned || failure !== null) && (
        <div
          role="alert"
          className="border-error/30 bg-error/5 text-error mx-2 mt-2 max-h-20 shrink-0 overflow-y-auto rounded-md border px-2 py-1.5 text-xs break-words"
        >
          <p className="font-medium">{text("Connection picker action failed.")}</p>
          {orphaned && <p>{text("Close this picker and open it again.")}</p>}
          {failure && <p>{text(failure)}</p>}
        </div>
      )}
      <footer className="flex shrink-0 items-center justify-between gap-2 px-2 pt-4 pb-2.5">
        <Button
          ref={closeButton}
          type="button"
          variant="outline"
          size="xs"
          className="min-w-20"
          onClick={close}
        >
          {text(orphaned ? "Close" : "Cancel")}
        </Button>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={orphaned}
            className="min-w-[7.5rem]"
            onClick={() => finish(() => ipc.windows.connectionPickerAction("import"))}
          >
            {text("Import Connection")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={orphaned}
            className="min-w-[5.5rem]"
            onClick={() => finish(() => ipc.windows.connectionPickerAction("new-group"))}
          >
            {text("New group")}
          </Button>
          <Button
            type="button"
            size="xs"
            className="min-w-[5.5rem]"
            disabled={orphaned || !kind}
            onClick={() => kind && choose(kind)}
          >
            {text("Create")}
          </Button>
        </div>
      </footer>
    </main>
  );
}
