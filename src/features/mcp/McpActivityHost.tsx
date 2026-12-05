import { useState } from "react";
import { useAction } from "@/features/palette/actions";
import { supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";
import { McpActivityDialog } from "./McpActivityDialog";

async function openMcpActivityWindow(): Promise<void> {
  const [{ getCurrentWindow }, { WebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/window"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  const owner = getCurrentWindow();
  const label = `dialog-mcp-activity-${owner.label}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.show();
    await existing.setFocus();
    return;
  }
  const url = new URL(window.location.href);
  url.searchParams.set("view", "mcp-activity");
  const child = new WebviewWindow(label, {
    url: url.href,
    title: "MCP Activity",
    width: 980,
    height: 680,
    minWidth: 760,
    minHeight: 520,
    center: true,
    parent: owner,
    resizable: true,
    minimizable: false,
    maximizable: true,
    decorations: true,
    skipTaskbar: true,
    visible: false,
    focus: false,
  });
  await new Promise<void>((resolve, reject) => {
    void child.once("tauri://created", () => resolve()).catch(reject);
    void child
      .once("tauri://error", (event) => reject(new Error(String(event.payload))))
      .catch(reject);
  });
  await child.show();
  await child.setFocus();
}

export function McpActivityHost() {
  const [open, setOpen] = useState(false);
  useAction("mcp.activity", () => {
    if (!supportsNativePromptWindows()) {
      setOpen(true);
      return;
    }
    void openMcpActivityWindow().catch((error: unknown) => {
      console.warn("[mcp-activity] native window unavailable", error);
      setOpen(true);
    });
  });
  return <McpActivityDialog open={open} onOpenChange={setOpen} />;
}
