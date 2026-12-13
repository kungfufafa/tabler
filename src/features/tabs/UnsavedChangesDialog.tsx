import { FileCode2, LayoutGrid, Table2, TableProperties } from "lucide-react";
import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { KbdHint } from "@/components/KbdHint";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TagPill } from "@/features/connections/badges";
import { profileKeys } from "@/features/connections/useConnections";
import { captureEditorFocus } from "@/features/editor/captureEditorFocus";
import { splitKey } from "@/features/editor/split";
import { openPendingSheet } from "@/features/objects/pendingActions";
import { actions } from "@/features/palette/actions";
import { pendingCount } from "@/features/staging/model";
import { structurePendingCount } from "@/features/structure/store";
import { cancelPendingQuit, closeWindowNow } from "@/hooks/useUnsavedGuard";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText, useUiText } from "@/lib/i18n/messages";
import { ipc, type ConnectionInfo, type ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { comboFromEvent } from "@/lib/keys/combo";
import { useTableTabsStore } from "@/stores/tableTabs";
import { getPrefs } from "@/stores/prefs";
import { useTabsStore, type CloseRequest, type DirtyTab } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";
import { canRestoreTabCloseFocus, restoreTabCloseFocus, tabCloseFocus } from "./tabCloseFocus";

const DISCARD_COMBO = "Mod+D";
const KIND_ICONS = {
  table: Table2,
  structure: TableProperties,
  query: FileCode2,
  tool: LayoutGrid,
} as const;

/**
 * Keeps the work the dialog asked about. A quit waits for every window to agree, so keeping the
 * work of a window close (kind "window": the quit's own question too) calls the quit off.
 */
function keepWork(resumeOwnedDialogs = false): void {
  const tabs = useTabsStore.getState();
  const request = tabs.closeRequest;
  tabs.cancelClose({ resumeOwnedDialogs });
  if (request?.kind === "window") cancelPendingQuit();
}

type Translate = ReturnType<typeof useUiText>;

function closeCopy(req: CloseRequest, t: Translate) {
  const only = req.dirty.length === 1 ? req.dirty[0] : undefined;
  const running = req.dirty.filter((entry) => entry.running).length;
  const changes = req.total - running;
  const title = changes
    ? t(changes === 1 ? "Discard {count} pending change?" : "Discard {count} pending changes?")
    : t(running === 1 ? "Stop {count} running query?" : "Stop {count} running queries?");
  const confirm = changes ? t("Discard") : t(running === 1 ? "Stop Query" : "Stop Queries");
  const sentences: string[] = [];
  if (req.reconfirm) sentences.push(t("Pending work changed. Confirm again to close."));
  if (changes) {
    if (only) {
      const draft =
        only.kind === "query"
          ? t("“{title}” has unsaved changes.")
          : t(
              changes === 1
                ? "“{title}” has {count} uncommitted edit."
                : "“{title}” has {count} uncommitted edits.",
            ).replace("{count}", String(changes));
      sentences.push(draft.replace("{title}", () => only.title));
      if (only.kind === "query") {
        const main = req.queryDrafts.has(only.id);
        const split = req.queryDrafts.has(splitKey(only.id));
        if (split)
          sentences.push(
            t(
              main
                ? "Both SQL panes have unsaved changes."
                : "The split SQL pane has unsaved changes.",
            ),
          );
        else if (main && req.savedQueryDrafts?.get(only.id)?.split?.())
          sentences.push(t("The split SQL pane was saved with the workspace."));
      }
    }
    sentences.push(
      t(
        req.kind === "window"
          ? changes === req.queryDrafts.size
            ? "Close without saving the pending SQL to a file."
            : "Closing this window will discard these changes."
          : "These changes will be discarded.",
      ),
    );
  }
  if (running) {
    sentences.push(
      only
        ? t("“{title}” is still running.").replace("{title}", () => only.title)
        : t(
            running === 1 ? "1 tab is running a query." : "{count} tabs are running queries.",
          ).replace("{count}", String(running)),
      t(
        req.kind === "window"
          ? "Closing this window will stop the running queries."
          : "The running queries will stop.",
      ),
    );
  }
  return {
    title: title.replace("{count}", String(changes || running)),
    confirm,
    description: sentences.join(" "),
  };
}

function workStatus(entry: DirtyTab, t: Translate): string {
  if (entry.running) return t(entry.count > 1 ? "Unsaved · still running" : "Still running");
  if (entry.kind === "query") return t("Unsaved changes");
  return t(entry.count === 1 ? "{count} change" : "{count} changes").replace(
    "{count}",
    String(entry.count),
  );
}

function connectionCaption(info: ConnectionInfo): string {
  return info.currentDatabase ? `${info.name} · ${info.currentDatabase}` : info.name;
}

/**
 * Which connection a dirty tab belongs to (name, environment tag, database) as a muted second
 * line, so equal titles on different connections can be told apart.
 */
function DirtyOwner({ workspaceId }: { workspaceId?: string }) {
  const conn = useConnectionsStore((s) => (workspaceId ? s.byId[workspaceId] : undefined));
  // The dialog also mounts where no query client does: read the profile list when there is one,
  // follow it when it changes, and ask for it when it was never loaded.
  const qc = useContext(QueryClientContext);
  const profiles = useSyncExternalStore(
    (notify) => (qc ? qc.getQueryCache().subscribe(notify) : () => undefined),
    () => qc?.getQueryData<ConnectionProfile[]>(profileKeys.all),
  );
  useEffect(() => {
    if (!qc || qc.getQueryData(profileKeys.all)) return;
    void qc
      .ensureQueryData({ queryKey: profileKeys.all, queryFn: ipc.profiles.list })
      .catch(() => undefined);
  }, [qc]);
  if (!conn) return null;
  const tag = profiles?.find((p) => p.id === conn.info.profileId)?.options.tag ?? null;
  return (
    <span
      data-slot="dirty-owner"
      className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-[11px]"
    >
      <span className="truncate">{connectionCaption(conn.info)}</span>
      {tag && <TagPill tag={tag} />}
    </span>
  );
}

/** Runs `fn` once the newly activated tab has rendered and registered its actions. */
function afterTabSwitch(fn: () => void) {
  setTimeout(fn, 0);
}

/**
 * The one confirmation for every close path (tab button, ⌘W, context menu, close others/all, and
 * the native window). Driven by `closeRequest` in the tabs store.
 */
export function UnsavedChangesDialog() {
  const t = useUiText();
  const qc = useContext(QueryClientContext);
  const live = useTabsStore((s) => s.closeRequest);
  const inlineDialog = useRef<HTMLDivElement>(null);
  const inlineCancel = useRef<HTMLButtonElement>(null);
  const restoreInlineEditor = useRef<ReturnType<typeof captureEditorFocus>>(null);
  const restoreInlineTab = useRef<ReturnType<typeof restoreTabCloseFocus>>(null);
  // A native reply can arrive after the store changes and before React cleans up its prompt.
  const isCurrent = useCallback(
    () => live !== null && useTabsStore.getState().closeRequest === live,
    [live],
  );
  const cancel = useCallback(
    (restoreNativeTab = false) => {
      if (!live || !isCurrent()) return;
      const origin = restoreNativeTab ? tabCloseFocus.get(live) : undefined;
      keepWork(true);
      if (origin)
        afterTabSwitch(() => {
          if (
            !useTabsStore.getState().closeRequest &&
            !origin.tab.closest("[inert]") &&
            canRestoreTabCloseFocus(origin, null)
          )
            origin.tab.focus({ preventScroll: true });
        });
    },
    [isCurrent, live],
  );
  // Keep showing the last request while the dialog animates out.
  const [last, setLast] = useState<CloseRequest | null>(live);
  if (live && live !== last) setLast(live);
  const request = live ?? last;
  const [failedFor, setFailedFor] = useState<CloseRequest | null>(null);
  const native = supportsNativePromptWindows() && failedFor !== live;
  // Table and structure tabs review their own work. Staged query results use the workspace sheet.
  const reviewTarget =
    request?.dirty.find(
      (d) => (d.kind === "table" || d.kind === "structure") && d.connectionId === undefined,
    ) ??
    request?.dirty.find(
      (d) => d.kind === "query" && d.workspaceId !== undefined && request.resultEdits.has(d.id),
    ) ??
    null;
  // A connection's staged sidebar operations have no tab: Review shows their own sheet.
  const reviewConnection =
    reviewTarget === null
      ? (request?.dirty.find((d) => d.connectionId !== undefined)?.connectionId ?? null)
      : null;

  const discard = useCallback(
    (inline = false) => {
      if (!live || !isCurrent()) return;
      const origin = tabCloseFocus.get(live);
      const restore =
        origin && canRestoreTabCloseFocus(origin, inline ? inlineDialog.current : null);
      const tabs = useTabsStore.getState();
      const req = tabs.confirmClose();
      if (req?.kind === "window") void closeWindowNow(() => tabs.completeWindowClose(req));

      if (!req) {
        const updated = useTabsStore.getState().closeRequest;
        if (updated?.reconfirm) {
          if (inline) inlineCancel.current?.focus({ preventScroll: true });
          if (restore) tabCloseFocus.set(updated, origin);
        }
        return;
      }
      if (!restore) return;
      const restoreTab = restoreTabCloseFocus(origin);
      if (inline) restoreInlineTab.current = restoreTab;
      else if (restoreTab) afterTabSwitch(restoreTab);
    },
    [isCurrent, live],
  );

  const review = useCallback(() => {
    if (!isCurrent()) return false;
    if (reviewConnection !== null) {
      keepWork();
      useUiStore.getState().setView("workspace");
      openPendingSheet(reviewConnection);
      return true;
    }
    if (!reviewTarget) return false;
    const tabs = useTabsStore.getState();
    keepWork();
    if (!tabs.navigate(reviewTarget.id)) return false;
    if (reviewTarget.kind === "query" && reviewTarget.workspaceId !== undefined) {
      useUiStore.getState().setView("workspace");
      openPendingSheet(reviewTarget.workspaceId);
      return true;
    }
    // A table's tab keeps row edits and structure changes in its two views: show the view that
    // holds the work (rows first), whichever one is up, so its Preview SQL sheet answers.
    const slice = useTableTabsStore.getState().slices[reviewTarget.id];
    const view =
      slice && pendingCount(slice.staging) > 0
        ? "table"
        : structurePendingCount(reviewTarget.id) > 0
          ? "structure"
          : null;
    if (view !== null) {
      tabs.setView(reviewTarget.id, view);
      if (useTabsStore.getState().tabs.find((tab) => tab.id === reviewTarget.id)?.kind !== view)
        return false;
    }
    useUiStore.getState().setView("workspace");
    // Always the Preview SQL sheet: "Review…" must not apply even when ⌘S skips the preview.
    afterTabSwitch(() => void actions.run("grid.preview"));
    return true;
  }, [isCurrent, reviewConnection, reviewTarget]);

  const copy = request ? closeCopy(request, t) : null;
  useEffect(() => {
    if (!live || !native) return;
    const restoreEditor = captureEditorFocus();
    let active = true;
    const controller = new AbortController();
    const locale = resolveUiLocale(getPrefs().uiLanguage);
    const t = (message: string) => uiText(message, locale);
    const { title, description, confirm } = closeCopy(live, t);
    const connections = useConnectionsStore.getState().byId;
    const profiles = qc?.getQueryData<ConnectionProfile[]>(profileKeys.all);
    const details =
      live.dirty.length > 1
        ? `\n\n${live.dirty
            .map((item) => {
              const id = item.workspaceId ?? item.connectionId;
              const info = id ? connections[id]?.info : undefined;
              const tag =
                info && profiles?.find((profile) => profile.id === info.profileId)?.options.tag;
              const owner = info ? ` (${connectionCaption(info)}${tag ? ` · ${tag}` : ""})` : "";
              return `• ${item.title}${owner} — ${workStatus(item, t)}`;
            })
            .join("\n")}`
        : "";
    const hasReview = reviewTarget !== null || reviewConnection !== null;
    void openNativePrompt(
      {
        title,
        message: `${description}${details}`,
        width: 570,
        height: Math.min(460, live.dirty.length > 1 ? 250 + live.dirty.length * 24 : 270),
        defaultButtonId: "cancel",
        shortcuts: [{ combo: DISCARD_COMBO, buttonId: "discard" }],
        buttons: [
          { id: "cancel", label: t("Cancel"), variant: "outline" },
          ...(hasReview
            ? [{ id: "review", label: t("Review…"), variant: "outline" as const }]
            : []),
          {
            id: "discard",
            label: confirm,
            variant: "destructive" as const,
          },
        ],
      },
      controller.signal,
    )
      .then((result) => {
        if (!active || !isCurrent()) return;
        if (result?.buttonId === "review") {
          if (!review()) restoreEditor?.();
        } else if (result?.buttonId === "discard") discard();
        else {
          cancel(true);
          restoreEditor?.();
        }
      })
      .catch((error: unknown) => {
        if (!active || !isCurrent()) return;
        console.warn("[unsaved-changes] native window unavailable", error);
        restoreEditor?.();
        setFailedFor(live);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [live, native, reviewConnection, reviewTarget, cancel, review, discard, isCurrent, qc]);

  if (native) return null;
  return (
    <AlertDialog open={live !== null} onOpenChange={(open) => !open && cancel()}>
      <AlertDialogContent
        ref={inlineDialog}
        className="data-[size=default]:sm:max-w-md"
        onOpenAutoFocus={() => {
          restoreInlineEditor.current = captureEditorFocus();
        }}
        onCloseAutoFocus={(event) => {
          const restoreEditor = restoreInlineEditor.current;
          const restoreTab = restoreInlineTab.current;
          restoreInlineEditor.current = null;
          restoreInlineTab.current = null;
          if (restoreTab?.() || restoreEditor?.()) event.preventDefault();
        }}
        onKeyDown={(e) => {
          if (e.defaultPrevented || e.nativeEvent.isComposing) return;
          if (e.repeat && e.key === "Enter") {
            e.preventDefault();
            return;
          }
          if (comboFromEvent(e.nativeEvent) !== DISCARD_COMBO) return;
          e.preventDefault();
          if (!e.repeat) discard(true);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm">{copy?.title}</AlertDialogTitle>
          <AlertDialogDescription className="text-xs">{copy?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {request && request.dirty.length > 1 && (
          <ul className="border-border bg-surface-2 max-h-32 overflow-y-auto rounded-md border py-1 text-xs">
            {request.dirty.map((d) => {
              const Icon = KIND_ICONS[d.kind];
              return (
                <li key={d.id} className="flex min-h-7 items-center gap-2 px-2 py-0.5">
                  <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{d.title}</span>
                    <DirtyOwner workspaceId={d.workspaceId ?? d.connectionId} />
                  </span>
                  <span className="text-muted-foreground ml-auto shrink-0 tabular-nums">
                    {workStatus(d, t)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <AlertDialogFooter className="items-center sm:justify-between">
          {reviewTarget || reviewConnection !== null ? (
            <Button variant="outline" size="sm" onClick={review} className="sm:mr-auto">
              {t("Review…")}
            </Button>
          ) : (
            <span className="hidden sm:block" />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <AlertDialogCancel ref={inlineCancel} size="sm">
              {t("Cancel")}
            </AlertDialogCancel>
            <AlertDialogAction variant="destructive" size="sm" onClick={() => discard(true)}>
              {copy?.confirm}
              <KbdHint combo={DISCARD_COMBO} />
            </AlertDialogAction>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
