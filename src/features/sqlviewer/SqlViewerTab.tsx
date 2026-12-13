import { FileCode2 } from "lucide-react";
import { useCallback, useLayoutEffect } from "react";
import { registerToolTab, type ToolTabProps } from "@/features/tabs/toolTabs";
import { useConnectionsStore } from "@/stores/connections";
import { loadViewerFile } from "./files";
import { viewerTabTitle } from "./labels";
import {
  SQL_VIEWER_TOOL,
  defaultDialect,
  keepsViewerTab,
  openPathFromViewerTab,
  restoreViewerParams,
  type SqlViewerParams,
} from "./open";
import { SqlViewer } from "./SqlViewer";
import { ensureDoc, getDoc, newDoc, useSqlViewerStore } from "./store";

/** A SQL Viewer in a tab of the active workspace (it only borrows the workspace: nothing runs). */
export function SqlViewerTab({ tab, params, focused }: ToolTabProps<SqlViewerParams | null>) {
  const key = tab.id;
  const initialPath = params?.path ?? null;
  const hasDoc = useSqlViewerStore((s) => s.docs[key] !== undefined);

  // The buffer is created (and its file read) once per tab, before the editor mounts.
  useLayoutEffect(() => {
    if (getDoc(key)) return;
    const driver = useConnectionsStore.getState().byId[tab.connectionId]?.info.driver;
    ensureDoc(key, () => newDoc(null, defaultDialect(driver)));
    if (initialPath) void loadViewerFile(key, initialPath, params?.headOf);
    // Params only matter for the first mount; later changes come from the viewer itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const onOpenPath = useCallback((p: string) => openPathFromViewerTab(key, p), [key]);

  if (!hasDoc) return null;
  return <SqlViewer viewerKey={key} active={focused} onOpenPath={onOpenPath} />;
}

registerToolTab<SqlViewerParams | null>(SQL_VIEWER_TOOL, {
  component: SqlViewerTab,
  icon: FileCode2,
  title: (p) => viewerTabTitle(p?.path ?? null),
  // Only a viewer of a file comes back (an untitled buffer is not kept).
  persist: keepsViewerTab,
  restore: restoreViewerParams,
});
