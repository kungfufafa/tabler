import { FileCode2, LayoutGrid, Table2, TableProperties } from "lucide-react";
import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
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
import { openPendingSheet } from "@/features/objects/pendingActions";
import { actions } from "@/features/palette/actions";
import { pendingCount } from "@/features/staging/model";
import { structurePendingCount } from "@/features/structure/store";
import { closeWindowNow, forgetQuitRequest } from "@/hooks/useUnsavedGuard";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { comboFromEvent } from "@/lib/keys/combo";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore, type CloseRequest } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";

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
function keepWork(): void {
  const tabs = useTabsStore.getState();
  const request = tabs.closeRequest;
  tabs.cancelClose();
  if (request?.kind !== "window") return;
  forgetQuitRequest();
  void ipc.windows.cancelQuit().catch(() => undefined);
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

function describe(req: CloseRequest): string {
  const only = req.dirty.length === 1 ? req.dirty[0] : undefined;
  if (only?.running && only.count === 1)
    return req.kind === "window"
      ? `“${only.title}” is still running; closing the window stops it.`
      : `“${only.title}” is still running; this stops it.`;
  const subject = !only
    ? `${plural(req.dirty.length, "tab")} have unsaved work`
    : only.kind === "query"
      ? `“${only.title}” has unsaved changes`
      : `“${only.title}” has ${plural(only.count, "uncommitted edit")}`;
  // Unsaved text AND a running query: discarding stops the run as well.
  if (only?.running === true)
    return req.kind === "window"
      ? `${subject} and is still running; closing the window stops it and loses the changes.`
      : `${subject} and is still running; this stops it and loses the changes.`;
  return req.kind === "window"
    ? `${subject} that will be lost if the window closes.`
    : `${subject} that will be lost.`;
}

/** Every entry is only a running query: nothing to discard but the run itself. */
const onlyRunning = (req: CloseRequest | null) =>
  req !== null && req.dirty.length > 0 && req.dirty.every((d) => d.running && d.count === 1);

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
      <span className="truncate">
        {conn.info.name}
        {conn.info.currentDatabase ? ` · ${conn.info.currentDatabase}` : ""}
      </span>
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
  const live = useTabsStore((s) => s.closeRequest);
  const cancel = keepWork;
  // Keep showing the last request while the dialog animates out.
  const [last, setLast] = useState<CloseRequest | null>(live);
  if (live && live !== last) setLast(live);
  const request = live ?? last;
  const [failedFor, setFailedFor] = useState<CloseRequest | null>(null);
  const native = supportsNativePromptWindows() && failedFor !== live;
  // Table and structure tabs both answer `grid.preview` with their Preview SQL sheet.
  const reviewTarget =
    request?.dirty.find(
      (d) => (d.kind === "table" || d.kind === "structure") && d.connectionId === undefined,
    ) ?? null;
  // A connection's staged sidebar operations have no tab: Review shows their own sheet.
  const reviewConnection =
    reviewTarget === null
      ? (request?.dirty.find((d) => d.connectionId !== undefined)?.connectionId ?? null)
      : null;

  const discard = useCallback(() => {
    const req = useTabsStore.getState().confirmClose();
    if (req?.kind === "window") void closeWindowNow();
  }, []);

  const review = useCallback(() => {
    if (reviewConnection !== null) {
      keepWork();
      useUiStore.getState().setView("workspace");
      openPendingSheet(reviewConnection);
      return;
    }
    if (!reviewTarget) return;
    const tabs = useTabsStore.getState();
    keepWork();
    tabs.activate(reviewTarget.id);
    // A table's tab keeps row edits and structure changes in its two views: show the view that
    // holds the work (rows first), whichever one is up, so its Preview SQL sheet answers.
    const slice = useTableTabsStore.getState().slices[reviewTarget.id];
    if (slice && pendingCount(slice.staging) > 0) tabs.setView(reviewTarget.id, "table");
    else if (structurePendingCount(reviewTarget.id) > 0) tabs.setView(reviewTarget.id, "structure");
    useUiStore.getState().setView("workspace");
    // Always the Preview SQL sheet: "Review…" must not apply even when ⌘S skips the preview.
    afterTabSwitch(() => void actions.run("grid.preview"));
  }, [reviewConnection, reviewTarget]);

  const n = request?.total ?? 0;
  useEffect(() => {
    if (!live || !native) return;
    let active = true;
    const controller = new AbortController();
    const running = onlyRunning(live);
    const title = running
      ? `Stop ${plural(live.total, "running query", "running queries")}?`
      : `Discard ${plural(live.total, "pending change")}?`;
    const details =
      live.dirty.length > 1
        ? `\n\n${live.dirty
            .map((item) => {
              const status = item.running
                ? item.count > 1
                  ? "unsaved · still running"
                  : "still running"
                : item.kind === "query"
                  ? "unsaved"
                  : plural(item.count, "change");
              return `• ${item.title} — ${status}`;
            })
            .join("\n")}`
        : "";
    const hasReview = reviewTarget !== null || reviewConnection !== null;
    void openNativePrompt(
      {
        title,
        message: `${describe(live)}${details}`,
        width: 570,
        height: Math.min(460, live.dirty.length > 1 ? 250 + live.dirty.length * 24 : 270),
        defaultButtonId: "cancel",
        shortcuts: [{ combo: DISCARD_COMBO, buttonId: "discard" }],
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          ...(hasReview ? [{ id: "review", label: "Review…", variant: "outline" as const }] : []),
          {
            id: "discard",
            label: running ? "Stop Query" : "Discard",
            variant: "destructive" as const,
          },
        ],
      },
      controller.signal,
    )
      .then((result) => {
        if (!active) return;
        if (result?.buttonId === "review") review();
        else if (result?.buttonId === "discard") discard();
        else cancel();
      })
      .catch((error: unknown) => {
        console.warn("[unsaved-changes] native window unavailable", error);
        if (active) setFailedFor(live);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [live, native, reviewConnection, reviewTarget, cancel, review, discard]);

  if (native) return null;
  return (
    <AlertDialog open={live !== null} onOpenChange={(open) => !open && cancel()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-md"
        onKeyDown={(e) => {
          if (comboFromEvent(e) === DISCARD_COMBO) {
            e.preventDefault();
            discard();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm">
            {onlyRunning(request)
              ? `Stop ${plural(n, "running query", "running queries")}?`
              : `Discard ${plural(n, "pending change")}?`}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-xs">
            {request ? describe(request) : null}
          </AlertDialogDescription>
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
                    <DirtyOwner workspaceId={d.workspaceId} />
                  </span>
                  <span className="text-muted-foreground ml-auto shrink-0 tabular-nums">
                    {d.running
                      ? d.count > 1
                        ? "unsaved · still running"
                        : "still running"
                      : d.kind === "query"
                        ? "unsaved"
                        : plural(d.count, "change")}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <AlertDialogFooter className="items-center sm:justify-between">
          {reviewTarget || reviewConnection !== null ? (
            <Button variant="outline" size="sm" onClick={review} className="sm:mr-auto">
              Review…
            </Button>
          ) : (
            <span className="hidden sm:block" />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" size="sm" onClick={discard}>
              Discard
              <KbdHint combo={DISCARD_COMBO} />
            </AlertDialogAction>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
