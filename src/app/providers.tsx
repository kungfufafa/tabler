import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { installCustomTagsSync } from "@/features/connections/tags";
import { NotificationToaster } from "@/features/notify/NotificationToaster";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { PrefsLoader } from "@/features/settings/PrefsLoader";
import { useConnectionEvents } from "@/hooks/useConnectionEvents";
import { useNativeMenu } from "@/hooks/useNativeMenu";
import { useSuppressNativeContextMenu } from "@/hooks/useSuppressNativeContextMenu";
import { useTheme } from "@/hooks/useTheme";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { loadAppInfo } from "@/stores/appInfo";

function GlobalEffects() {
  useTheme();
  useSuppressNativeContextMenu();
  useDefaultActions();
  useConnectionEvents();
  useNativeMenu();
  // The visible tab and the active connection (sidebar, status bar, banner, ⌘T) never drift apart.
  useEffect(() => installActiveSync(), []);
  // The drivers and databases this build has (the new-connection picker's tiles).
  useEffect(() => void loadAppInfo(), []);
  return null;
}

/**
 * Auxiliary windows share the theme, their native menu handling, and the build info. They do not
 * install workspace-wide connection or tab effects.
 */
function AuxEffects() {
  useTheme();
  useSuppressNativeContextMenu();
  useNativeMenu();
  useEffect(() => void loadAppInfo(), []);
  return null;
}

export function Providers({
  children,
  aux = false,
}: {
  children: ReactNode;
  /** A window that is not an app window (the Settings window): only what it needs. */
  aux?: boolean;
}) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // Native IPC can reach local files and databases even when the WebView reports offline.
          queries: {
            networkMode: "always",
            staleTime: 30_000,
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: true,
          },
          mutations: { networkMode: "always", retry: false },
        },
      }),
  );
  useEffect(() => installCustomTagsSync(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={400}>
        <KeyboardProvider>
          <PrefsLoader />
          {aux ? <AuxEffects /> : <GlobalEffects />}
          {children}
          <NotificationToaster compact={aux} />
        </KeyboardProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
