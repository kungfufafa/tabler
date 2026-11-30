import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KINDS, visibleKinds } from "@/features/drivers/catalog";
import { ipc, isMock, type DatabaseKind } from "@/lib/ipc";
import { useAppInfo } from "@/stores/appInfo";
import { matchingKinds } from "@/features/drivers/pickerTiles";
import { DriverPicker } from "./ConnectionDialog";
import { useLauncherPrefs } from "./store";

/** Native child window shown by the Welcome screen's Add Connection actions. */
export function ConnectionPickerWindow() {
  const built = visibleKinds(useAppInfo());
  const builtKindsKey = built.join("|");
  const lastKind = useLauncherPrefs((s) => s.lastKind);
  const setLastKind = useLauncherPrefs((s) => s.setLastKind);
  const [kind, setKind] = useState<DatabaseKind>("mysql");
  const [query, setQuery] = useState("");
  const kinds = matchingKinds(built, query);

  useEffect(() => {
    const builtKinds = builtKindsKey.split("|");
    const available = KINDS.map((k) => k.kind).filter((k) => builtKinds.includes(k));
    setKind(
      lastKind && available.includes(lastKind)
        ? lastKind
        : available.includes("mysql")
          ? "mysql"
          : (available[0] ?? "postgres"),
    );
  }, [lastKind, builtKindsKey]);

  useEffect(() => {
    if (isMock) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const window = getCurrentWindow();
      return window.show().then(() => window.setFocus());
    });
  }, []);

  useEffect(() => {
    if (kinds.length > 0 && !kinds.includes(kind)) setKind(kinds[0]!);
  }, [kind, kinds]);

  const close = () => void ipc.windows.closeConnectionPicker().catch(() => undefined);
  const choose = (picked: DatabaseKind) => {
    if (!kinds.includes(picked)) return;
    setLastKind(picked);
    void ipc.windows.selectConnectionKind(picked).catch(() => undefined);
  };

  return (
    <main
      className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      <header className="shrink-0 px-2 pt-4 pb-2">
        <div className="relative">
          <Search
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && kinds.length > 0) {
                event.preventDefault();
                choose(kind);
              }
            }}
            aria-label="Search databases"
            placeholder="Search…"
            className="h-[22px] pl-7 text-xs focus-visible:border-[#26b7dc] focus-visible:ring-0"
            spellCheck={false}
            autoComplete="off"
            autoFocus
          />
        </div>
      </header>
      <section className="border-border mx-2 min-h-0 flex-1 overflow-y-auto rounded-md border p-3">
        <DriverPicker
          kinds={kinds}
          wide={built.length > 4}
          value={kind}
          onChange={setKind}
          onConfirm={choose}
        />
      </section>
      <footer className="flex shrink-0 items-center justify-between gap-2 px-2 pt-4 pb-2.5">
        <Button type="button" variant="outline" size="xs" className="min-w-20" onClick={close}>
          Cancel
        </Button>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="min-w-[7.5rem]"
            onClick={() => void ipc.windows.connectionPickerAction("import").catch(() => undefined)}
          >
            Import Connection
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="min-w-[5.5rem]"
            onClick={() =>
              void ipc.windows.connectionPickerAction("new-group").catch(() => undefined)
            }
          >
            New group
          </Button>
          <Button
            type="button"
            size="xs"
            className="min-w-[5.5rem]"
            disabled={kinds.length === 0}
            onClick={() => choose(kind)}
          >
            Create
          </Button>
        </div>
      </footer>
    </main>
  );
}
