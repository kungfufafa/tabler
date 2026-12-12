import { AppShell } from "@/app/AppShell";
import { AuxShell } from "@/app/AuxShell";
import { Providers } from "@/app/providers";
import { windowView } from "@/lib/windowKind";
import { ExportWindow } from "@/features/export/ExportWindow";
import { ConnectionPickerWindow } from "@/features/connections/ConnectionPickerWindow";
import { ConnectionFormWindow } from "@/features/connections/ConnectionFormWindow";
import { ExportNamePatternWindow } from "@/features/export/ExportNamePatternWindow";
import { QuickLookWindow } from "@/features/datagrid/quicklook/QuickLookWindow";
import { BackupWindow } from "@/features/backup/BackupWindow";
import { HostKeyPromptHost } from "@/features/connections/HostKeyPrompt";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import { McpActivityWindow } from "@/features/mcp/McpActivityWindow";
import { NativeFeatureWindowShell } from "@/features/dialogs/NativeFeatureWindowHost";
import { AppearanceHost } from "@/features/appearance";
import { LockHost } from "@/features/lock/LockHost";
import { NotifyHost } from "@/features/notify/NotifyHost";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";

function NativePromptShell() {
  useUiStoreFollowsOtherWindows();
  return (
    <>
      <NativePromptWindow />
      <AppearanceHost />
      <LockHost />
    </>
  );
}

/** Decided once, before the first render: the Settings, Export, picker, or workspace surface. */
const view = windowView();

export default function App() {
  if (view === "export")
    return (
      <Providers aux>
        <ExportWindow />
      </Providers>
    );
  if (view === "backup")
    return (
      <Providers aux>
        <BackupWindow />
        <HostKeyPromptHost />
        <NotifyHost />
        <SafetyHost />
      </Providers>
    );
  if (view === "export-pattern")
    return (
      <Providers aux>
        <ExportNamePatternWindow />
      </Providers>
    );
  if (view === "quick-look")
    return (
      <Providers aux>
        <QuickLookWindow />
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
  if (view === "native-prompt")
    return (
      <Providers aux>
        <NativePromptShell />
      </Providers>
    );
  if (view === "feature-window")
    return (
      <Providers aux>
        <NativeFeatureWindowShell />
      </Providers>
    );
  if (view === "mcp-activity")
    return (
      <Providers aux>
        <McpActivityWindow />
      </Providers>
    );
  return (
    <Providers>
      <AppShell />
    </Providers>
  );
}
