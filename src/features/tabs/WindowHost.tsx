import { useEffect } from "react";
import { useAction } from "@/features/palette/actions";
import {
  installConnectionClaims,
  moveTabToNewWindow,
  openNewWindow,
  splitRight,
} from "./windowHandoff";

const newWindow = async () => {
  await openNewWindow();
};
const moveTab = async () => {
  await moveTabToNewWindow();
};

/**
 * The window-level actions: File ▸ New Workspace (⌘N / Ctrl+N), Window ▸ Move Tab to New Window,
 * and Navigate ▸ Split Right (⇧⌘D); plus the connections this window owns. Mounted once by the app shell.
 */
export function WindowHost() {
  useAction("window.new", newWindow);
  useAction("window.move-tab", moveTab);
  useAction("workspace.split-right", splitRight);
  useEffect(() => installConnectionClaims(), []);
  return null;
}
