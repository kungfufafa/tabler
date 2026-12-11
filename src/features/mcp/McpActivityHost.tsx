import { useRef, useState } from "react";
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
    try {
      const { emitTo } = await import("@tauri-apps/api/event");
      await emitTo({ kind: "WebviewWindow", label }, "mcp-activity:refresh", null);
    } catch (error) {
      console.warn("[mcp-activity] could not refresh the existing window", error);
    }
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
  try {
    await child.show();
    await child.setFocus();
  } catch (error) {
    await child.destroy().catch(() => undefined);
    throw error;
  }
}

export function McpActivityHost() {
  const [open, setOpen] = useState(false);
  const opening = useRef<Promise<void> | null>(null);
  useAction("mcp.activity", () => {
    if (open) return;
    if (!supportsNativePromptWindows()) {
      setOpen(true);
      return;
    }
    // A second invocation can arrive before getByLabel can see the window we're creating.
    opening.current ??= openMcpActivityWindow()
      .catch((error: unknown) => {
        console.warn("[mcp-activity] native window unavailable", error);
        setOpen(true);
      })
      .finally(() => {
        opening.current = null;
      });
    return opening.current;
  });
  return <McpActivityDialog open={open} onOpenChange={setOpen} />;
}
