import { McpActivityDialog } from "./McpActivityDialog";

/** Full MCP activity surface inside its owned, resizable native window. */
export function McpActivityWindow() {
  return (
    <McpActivityDialog
      open
      windowed
      onOpenChange={(open) => {
        if (open) return;
        void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
          getCurrentWindow()
            .close()
            .catch(() => undefined),
        );
      }}
    />
  );
}
