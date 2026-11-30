import { AppShell } from "@/app/AppShell";
import { AuxShell } from "@/app/AuxShell";
import { Providers } from "@/app/providers";
import { windowView } from "@/lib/windowKind";
import { ExportWindow } from "@/features/export/ExportWindow";
import { ConnectionPickerWindow } from "@/features/connections/ConnectionPickerWindow";
import { ConnectionFormWindow } from "@/features/connections/ConnectionFormWindow";

/** Decided once, before the first render: the Settings, Export, picker, or workspace surface. */
const view = windowView();

export default function App() {
  if (view === "export")
    return (
      <Providers aux>
        <ExportWindow />
      </Providers>
    );
  if (view === "settings")
    return (
      <Providers aux>
        <AuxShell />
      </Providers>
    );
  if (view === "connection-picker")
    return (
      <Providers aux>
        <ConnectionPickerWindow />
      </Providers>
    );
  if (view === "connection-form")
    return (
      <Providers aux>
        <ConnectionFormWindow />
      </Providers>
    );
  return (
    <Providers>
      <AppShell />
    </Providers>
  );
}
