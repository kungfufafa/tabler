import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type {
  NativePromptField,
  NativePromptFieldValue,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import { toIpcError } from "@/lib/ipc";
import { usePrefs } from "@/stores/prefs";
import {
  closeSavedQueryDialog,
  keywordProblem,
  useSavedQueryDialogStore,
  type SavedQueryDialogRequest,
  type SavedQueryDraft,
} from "./dialogStore";
import { putSavedQuery, queriesFor, useSavedQueriesStore } from "./store";
import { folderOptions } from "./tree";

const ALL = "__all__";
const TOP = "__top__";
/** "Auto Save Favorite": quiet time after the last edit before it is saved. */
export const FAVORITE_AUTOSAVE_MS = 600;

const sameDraft = (a: SavedQueryDraft, b: SavedQueryDraft) =>
  a.name === b.name &&
  a.keyword === b.keyword &&
  a.sql === b.sql &&
  a.folderId === b.folderId &&
  a.profileId === b.profileId;

function writeDraft(draft: SavedQueryDraft) {
  return putSavedQuery({
    ...draft,
    name: draft.name.trim(),
    keyword: draft.keyword.trim() || null,
  });
}

function draftFromFields(fields: Record<string, NativePromptFieldValue>, draft: SavedQueryDraft) {
  return {
    ...draft,
    name: typeof fields.name === "string" ? fields.name : draft.name,
    keyword: typeof fields.keyword === "string" ? fields.keyword : draft.keyword,
    sql: typeof fields.sql === "string" ? fields.sql : draft.sql,
    folderId:
      typeof fields.folder === "string"
        ? fields.folder === TOP
          ? null
          : fields.folder
        : draft.folderId,
    profileId:
      typeof fields.profile === "string"
        ? fields.profile === ALL
          ? null
          : fields.profile
        : draft.profileId,
  };
}

const isCurrentDialog = (seq: number) => useSavedQueryDialogStore.getState().request?.seq === seq;

function SavedQueryForm({ request }: { request: SavedQueryDialogRequest }) {
  const [draft, setDraft] = useState<SavedQueryDraft>(request.draft);
  const latestDraft = useRef(request.draft);
  const autoWrite = useRef<Promise<boolean> | null>(null);
  const manualWrite = useRef(false);
  const closeRequested = useRef(false);
  const [closePhase, setClosePhase] = useState<"idle" | "waiting" | "confirm">("idle");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const [nativeEditOpen, setNativeEditOpen] = useState(true);
  const folders = useSavedQueriesStore((s) => s.folders);
  const queries = useSavedQueriesStore((s) => s.queries);
  const options = useMemo(() => folderOptions(folders), [folders]);
  const updateDraft = (next: SavedQueryDraft) => {
    latestDraft.current = next;
    setDraft(next);
  };
  const set = (patch: Partial<SavedQueryDraft>) => {
    setError(null);
    updateDraft({ ...latestDraft.current, ...patch });
  };
  const isNew = draft.id === null;
  const { connection } = request;
  // The connection choice: every connection, or the one it was opened from (or kept to).
  const scopeProfile = draft.profileId ?? connection?.profileId ?? null;
  const scopeName =
    connection && connection.profileId === scopeProfile ? connection.name : "this connection";

  const keywordError = keywordProblem(draft.keyword);
  const keyword = draft.keyword.trim();
  const sharedWith = keyword
    ? queriesFor(queries, draft.profileId ?? connection?.profileId).find(
        (q) => q.id !== draft.id && q.keyword?.toLowerCase() === keyword.toLowerCase(),
      )
    : undefined;
  const canSave =
    draft.name.trim() !== "" && keywordError === null && !saving && closePhase === "idle";

  // "Auto Save Favorite": an existing query saves shortly after each edit (⌘S still closes).
  const autoSave = usePrefs((p) => p.queriesAutoSave) && !isNew;
  const lastSaved = useRef(request.draft);
  const [autoStatus, setAutoStatus] = useState<"saved" | "saving" | null>(null);
  useEffect(() => {
    if (
      !autoSave ||
      saving ||
      error !== null ||
      closePhase !== "idle" ||
      draft.name.trim() === "" ||
      keywordProblem(draft.keyword)
    )
      return;
    if (!autoWrite.current && sameDraft(draft, lastSaved.current)) return;
    let cancelled = false;
    const write = async () => {
      await autoWrite.current;
      if (
        cancelled ||
        manualWrite.current ||
        closeRequested.current ||
        !isCurrentDialog(request.seq)
      )
        return;
      if (sameDraft(draft, lastSaved.current)) return;
      setAutoStatus("saving");
      const pending = (async () => {
        try {
          const saved = await writeDraft(draft);
          lastSaved.current = draft;
          if (isCurrentDialog(request.seq)) {
            const matches = sameDraft(draft, latestDraft.current);
            setAutoStatus(matches ? "saved" : null);
            if (matches) setError(null);
            request.onSaved?.(saved);
          }
          return true;
        } catch (error) {
          if (isCurrentDialog(request.seq)) {
            setAutoStatus(null);
            if (
              closeRequested.current ||
              (!manualWrite.current && sameDraft(draft, latestDraft.current))
            )
              setError(toIpcError(error).message);
          }
          return false;
        }
      })();
      autoWrite.current = pending;
      await pending;
      if (autoWrite.current === pending) autoWrite.current = null;
    };
    const timer = setTimeout(() => void write(), FAVORITE_AUTOSAVE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [autoSave, draft, request, saving, closePhase, error]);

  const savedAutomatically =
    autoSave && autoStatus === "saved" && sameDraft(draft, lastSaved.current);

  // Escape, a click outside or Cancel must not throw away typed SQL: ask while there are edits
  // that no save (manual or automatic) has kept yet.
  const resumeEditing = () => {
    closeRequested.current = false;
    setClosePhase("idle");
    setNativeEditOpen(true);
  };
  const guard = useDirtyDialogGuard({
    dirty: !saving && !sameDraft(draft, lastSaved.current),
    onClose: () => {
      if (!manualWrite.current) closeSavedQueryDialog();
    },
    onKeepEditing: resumeEditing,
    what: isNew ? "this query" : "your edits to this query",
  });
  const { requestClose: askToClose } = guard;
  useEffect(() => {
    // The guard must read the draft against the result of the outstanding write.
    if (closePhase === "confirm") askToClose();
  }, [closePhase, askToClose]);

  const requestClose = () => {
    if (manualWrite.current || closeRequested.current) return;
    closeRequested.current = true;
    const pending = autoWrite.current;
    if (!pending) {
      setClosePhase("confirm");
      return;
    }
    setClosePhase("waiting");
    void pending.then((saved) => {
      if (!isCurrentDialog(request.seq)) return;
      if (saved) setClosePhase("confirm");
      else resumeEditing();
    });
  };

  const saveDraft = async (nextDraft: SavedQueryDraft) => {
    if (
      nextDraft.name.trim() === "" ||
      keywordProblem(nextDraft.keyword) ||
      manualWrite.current ||
      closeRequested.current
    )
      return;
    manualWrite.current = true;
    setSaving(true);
    setError(null);
    setNativeAttempt((attempt) => attempt + 1);
    try {
      await autoWrite.current;
      if (!isCurrentDialog(request.seq)) return;
      const saved = await writeDraft(nextDraft);
      lastSaved.current = { ...nextDraft, id: saved.id };
      if (!isCurrentDialog(request.seq)) return;
      if (sameDraft(nextDraft, latestDraft.current)) {
        closeSavedQueryDialog();
        toast.success(isNew ? `Added “${saved.name}” to Queries` : `Saved “${saved.name}”`);
      } else {
        // A first save creates the ID that subsequent saves of this still-open draft must use.
        if (nextDraft.id === null) updateDraft({ ...latestDraft.current, id: saved.id });
        setAutoStatus(null);
      }
      request.onSaved?.(saved);
    } catch (error) {
      if (isCurrentDialog(request.seq)) setError(toIpcError(error).message);
    } finally {
      manualWrite.current = false;
      if (isCurrentDialog(request.seq)) {
        setSaving(false);
        setNativeEditOpen(true);
        setNativeAttempt((attempt) => attempt + 1);
      }
    }
  };

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    await saveDraft(latestDraft.current);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    // ⌘S saves (TablePlus); ⌘↩ too.
    if (mod && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === "s" || e.key === "Enter")) {
      e.preventDefault();
      e.stopPropagation();
      void save();
    }
  };

  const nativeFields: NativePromptField[] = [
    {
      id: "name",
      label: "Name",
      type: "text",
      value: draft.name,
      placeholder: "Untitled Query",
    },
    {
      id: "keyword",
      label: "Keyword",
      type: "text",
      value: draft.keyword,
      placeholder: "Optional, e.g. recent",
    },
    { id: "sql", label: "SQL", type: "textarea", value: draft.sql, rows: 14 },
    {
      id: "folder",
      label: "Folder",
      type: "select",
      value: draft.folderId ?? TOP,
      options: [
        { value: TOP, label: "None" },
        ...options.map(({ folder, depth }) => ({
          value: folder.id,
          label: `${"  ".repeat(depth)}${folder.name}`,
        })),
      ],
    },
    {
      id: "profile",
      label: "Connection",
      type: "select",
      value: draft.profileId ?? ALL,
      options: [
        { value: ALL, label: "All connections" },
        ...(scopeProfile === null ? [] : [{ value: scopeProfile, label: `Only ${scopeName}` }]),
      ],
    },
  ];
  const nativeSpec: NativePromptSpec = {
    title: isNew ? "Add to Queries" : "Edit Query",
    message: saving
      ? "Saving query…"
      : [
          "Saved queries appear in the sidebar. Type the keyword in the SQL editor to insert the query.",
          keywordError,
          sharedWith
            ? `“${sharedWith.name}” has the same keyword; both queries will be offered.`
            : null,
          autoSave
            ? autoStatus === "saving"
              ? "Saving automatically…"
              : savedAutomatically
                ? "Changes saved automatically."
                : "Changes save automatically."
            : null,
          error,
        ]
          .filter(Boolean)
          .join("\n\n"),
    fields: saving ? [] : nativeFields,
    defaultButtonId: "save",
    shortcuts: [{ combo: "Mod+S", buttonId: "save" }],
    buttons: [
      {
        id: "cancel",
        label: savedAutomatically ? "Close" : "Cancel",
        variant: "outline",
        disabled: saving,
      },
      { id: "save", label: saving ? "Saving…" : "Save", disabled: !canSave },
    ],
    width: 780,
    height: 740,
  };

  return (
    <>
      <NativePromptGate
        requestId={nativeEditOpen ? `saved-query:${request.seq}:${nativeAttempt}` : null}
        spec={nativeSpec}
        onValuesChange={(values) => {
          setError(null);
          updateDraft(draftFromFields(values, latestDraft.current));
        }}
        onResult={(result) => {
          if (result?.buttonId !== "save") {
            if (result) updateDraft(draftFromFields(result.values, latestDraft.current));
            setNativeEditOpen(false);
            requestClose();
            return;
          }
          const nextDraft = draftFromFields(result.values, latestDraft.current);
          updateDraft(nextDraft);
          void saveDraft(nextDraft);
        }}
      >
        <Dialog open onOpenChange={(open) => !open && requestClose()}>
          <DialogContent className="sm:max-w-[34rem]" onKeyDown={onKeyDown} {...guard.contentProps}>
            <DialogHeader>
              <DialogTitle className="text-sm">
                {isNew ? "Add to Queries" : "Edit Query"}
              </DialogTitle>
              <DialogDescription className="text-xs">
                Saved queries are listed in the sidebar's Queries pane. Type the keyword in the SQL
                editor to insert the query.
              </DialogDescription>
            </DialogHeader>
            <form className="flex flex-col gap-3" onSubmit={(e) => void save(e)}>
              <FormField orientation="inline" htmlFor="saved-query-name" label="Name">
                <Input
                  id="saved-query-name"
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  value={draft.name}
                  onChange={(e) => set({ name: e.target.value })}
                  placeholder="Untitled Query"
                  autoComplete="off"
                  className="h-7 rounded-md text-xs md:text-xs"
                />
              </FormField>
              <FormField
                orientation="inline"
                htmlFor="saved-query-keyword"
                label="Keyword"
                error={keywordError}
                hint={
                  sharedWith
                    ? `“${sharedWith.name}” has this keyword too: both are offered.`
                    : "Typing it in the SQL editor offers this query."
                }
              >
                <Input
                  id="saved-query-keyword"
                  value={draft.keyword}
                  onChange={(e) => set({ keyword: e.target.value })}
                  placeholder="Optional, e.g. recent"
                  aria-invalid={keywordError !== null}
                  aria-describedby={
                    keywordError !== null ? "saved-query-keyword-error" : "saved-query-keyword-hint"
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                />
              </FormField>
              <FormField orientation="inline" htmlFor="saved-query-sql" label="SQL">
                <Textarea
                  id="saved-query-sql"
                  value={draft.sql}
                  onChange={(e) => set({ sql: e.target.value })}
                  spellCheck={false}
                  rows={10}
                  className="max-h-[40dvh] min-h-40 resize-y rounded-md font-mono text-xs leading-5 md:text-xs"
                />
              </FormField>
              <div className="grid grid-cols-2 gap-3">
                <FormField orientation="inline" htmlFor="saved-query-folder" label="Folder">
                  <Select
                    value={draft.folderId ?? TOP}
                    onValueChange={(v) => set({ folderId: v === TOP ? null : v })}
                  >
                    <SelectTrigger id="saved-query-folder" size="sm" className="w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent data-scope="dialog">
                      <SelectItem value={TOP} className="text-xs">
                        None
                      </SelectItem>
                      {options.map(({ folder, depth }) => (
                        <SelectItem key={folder.id} value={folder.id} className="text-xs">
                          <span style={{ paddingLeft: depth * 10 }}>{folder.name}</span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField orientation="inline" htmlFor="saved-query-scope" label="Connection">
                  <Select
                    value={draft.profileId ?? ALL}
                    onValueChange={(v) => set({ profileId: v === ALL ? null : v })}
                    disabled={scopeProfile === null}
                  >
                    <SelectTrigger id="saved-query-scope" size="sm" className="w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent data-scope="dialog">
                      <SelectItem value={ALL} className="text-xs">
                        All connections
                      </SelectItem>
                      {scopeProfile !== null && (
                        <SelectItem value={scopeProfile} className="text-xs">
                          Only {scopeName}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </FormField>
              </div>
              {error && <FormError>{error}</FormError>}
              {/* ↩ in a single-line field saves. */}
              <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
            <DialogFooter className="items-center">
              {autoSave && (
                <span className="text-muted-foreground mr-auto text-xs" role="status">
                  {closePhase === "waiting"
                    ? "Waiting for autosave…"
                    : autoStatus === "saving"
                      ? "Saving…"
                      : savedAutomatically
                        ? "Saved automatically"
                        : "Changes save automatically"}
                </span>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={requestClose}
                disabled={saving || closePhase !== "idle"}
              >
                {savedAutomatically ? "Close" : "Cancel"}
              </Button>
              <Button size="sm" onClick={() => void save()} disabled={!canSave}>
                {saving ? "Saving…" : "Save"}
                <KbdHint combo="Mod+S" />
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </NativePromptGate>
      {guard.confirm}
    </>
  );
}

/** The saved query popup (Add to Queries / Edit), opened from the editor, History or Queries. */
export function SavedQueryDialog() {
  const request = useSavedQueryDialogStore((s) => s.request);
  // The form owns its Dialog so the dirty guard sees the draft it would discard.
  return request && <SavedQueryForm key={request.seq} request={request} />;
}
