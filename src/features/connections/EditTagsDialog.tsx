import { Plus, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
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
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptField, NativePromptFieldValue } from "@/features/dialogs/nativePrompt";
import { radioGroupKeyDown } from "@/lib/radioKeys";
import { ACCENT_PRESETS } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { cssColor, HEX_COLOR } from "./colors";
import { CONNECTION_TAGS, TAG_NAME_MAX } from "./schema";
import {
  loadCustomTags,
  TAG_COLOR,
  TAG_LABEL,
  tagsError,
  useCustomTagsStore,
  useSaveCustomTags,
} from "./tags";
import { useProfiles } from "./useConnections";

interface TagRow {
  key: string;
  /** The saved name (null for a tag added in this dialog), to carry renames over to profiles. */
  original: string | null;
  name: string;
  color: string;
  remove?: boolean;
}

const LOAD_ERROR = "Could not load saved tags.";

function withNativeValues(
  rows: readonly TagRow[],
  values: Record<string, NativePromptFieldValue>,
): TagRow[] {
  return rows.map((row) => {
    const nameValue = values[`name:${row.key}`];
    const paletteValue = values[`palette:${row.key}`];
    const colorValue = values[`color:${row.key}`];
    const name = typeof nameValue === "string" ? nameValue : row.name;
    const currentPalette = ACCENT_PRESETS.some((color) => color === row.color)
      ? row.color
      : "custom";
    const selectedPalette = typeof paletteValue === "string" ? paletteValue : currentPalette;
    const currentHex = HEX_COLOR.test(row.color) ? row.color : "#888888";
    const color =
      selectedPalette !== currentPalette
        ? selectedPalette === "custom"
          ? currentHex
          : selectedPalette
        : typeof colorValue === "string" && colorValue !== currentHex
          ? colorValue
          : row.color;
    const remove = values[`remove:${row.key}`] === true;
    return name === row.name && color === row.color && remove === Boolean(row.remove)
      ? row
      : { ...row, name, color, remove };
  });
}

/** A colour circle; `selected` gets the ring. */
function Swatch({
  color,
  selected,
  label,
  onClick,
  disabled = false,
  tabIndex,
}: {
  color: string;
  selected: boolean;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  tabIndex?: number;
}) {
  if (!onClick)
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className="ring-offset-background size-3.5 shrink-0 rounded-full ring-offset-1"
        style={{ background: cssColor(color) }}
      />
    );
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      disabled={disabled}
      tabIndex={tabIndex}
      onClick={onClick}
      onKeyDown={radioGroupKeyDown}
      className={cn(
        "ring-offset-background size-3.5 shrink-0 rounded-full ring-offset-1 outline-none",
        "focus-visible:ring-ring focus-visible:ring-2 disabled:cursor-default",
        selected ? "ring-foreground/60 ring-2" : "hover:ring-foreground/25 hover:ring-2",
      )}
      style={{ background: cssColor(color) }}
    />
  );
}

/**
 * Tag ▸ "Edit Tags…": the five built-in tags (fixed) and the custom tags (b494), each with a name
 * and a colour (an accent preset or any colour). Renaming a tag renames it in the connections
 * that use it; a deleted tag stays on its connections, in gray.
 */
export function EditTagsDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  current = null,
  onRenamed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** The tag of the connection being edited (its uses are counted like the saved ones). */
  current?: string | null;
  onRenamed?: (renames: ReadonlyMap<string, string>) => void;
}) {
  const uid = useId();
  const profiles = useProfiles();
  const save = useSaveCustomTags();
  const resetSave = save.reset;
  const [rows, setRows] = useState<TagRow[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "failed" | "ready">("loading");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveError, setSaveError] = useState("");
  const openingSnapshot = useRef<unknown>(null);
  const activeOpening = useRef<symbol | null>(null);
  const savingFor = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    activeOpening.current = Symbol();
    return () => {
      activeOpening.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    setLoadState("loading");
    if (!open) return;
    let active = true;
    const hydrate = () => {
      if (!active) return;
      const { loaded, tags, snapshot } = useCustomTagsStore.getState();
      if (!loaded) {
        setLoadState("failed");
        return;
      }
      openingSnapshot.current = snapshot;
      setRows(tags.map((tag, i) => ({ key: `t${i}`, original: tag.name, ...tag })));
      setLoadState("ready");
    };
    resetSave();
    setSaveError("");
    if (useCustomTagsStore.getState().loaded) hydrate();
    else void loadCustomTags().then(hydrate);
    return () => {
      active = false;
    };
  }, [loadAttempt, open, resetSave]);

  const ready = loadState === "ready";
  const saving = save.isPending;
  const visibleRows = ready ? rows : [];
  const retryLoad = () => setLoadAttempt((attempt) => attempt + 1);

  const uses = useMemo(() => {
    const out = new Map<string, number>();
    for (const p of profiles.data ?? []) {
      const tag = p.options.tag?.toLowerCase();
      if (tag) out.set(tag, (out.get(tag) ?? 0) + 1);
    }
    return out;
  }, [profiles.data]);

  const remainingRows = rows.filter((row) => !row.remove);
  const error = tagsError(remainingRows);
  const currentKey = current?.toLowerCase();
  const undefinedTag =
    ready &&
    currentKey !== undefined &&
    !rows.some((row) => row.name.trim().toLowerCase() === currentKey) &&
    !CONNECTION_TAGS.some((tag) => tag === currentKey);
  const update = (key: string, patch: Partial<TagRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const add = () => {
    const taken = new Set(rows.map((r) => r.color));
    const color = ACCENT_PRESETS.find((c) => !taken.has(c)) ?? "gray";
    const key = `n${Date.now()}`;
    setRows((rs) => [...rs, { key, original: null, name: "", color }]);
    requestAnimationFrame(() => document.getElementById(`${uid}-${key}`)?.focus());
  };

  const saveRows = async (nextRows: readonly TagRow[], complete?: () => void) => {
    const opening = activeOpening.current;
    if (!ready || opening === null || savingFor.current === opening) return;
    const kept = nextRows.filter((row) => !row.remove);
    const nextError = tagsError(kept);
    if (nextError) {
      setSaveError(nextError);
      return;
    }
    const renames = new Map<string, string>();
    for (const r of kept)
      if (r.original !== null && r.original !== r.name.trim())
        renames.set(r.original, r.name.trim());
    setSaveError("");
    savingFor.current = opening;
    try {
      await save.mutateAsync({
        expected: openingSnapshot.current,
        tags: kept.map((r) => ({ name: r.name.trim(), color: r.color })),
        renames,
      });
    } catch (err) {
      if (activeOpening.current !== opening) return;
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Could not save the tags", { description: message });
      setSaveError(message);
      return;
    } finally {
      if (savingFor.current === opening) savingFor.current = null;
    }
    if (renames.size > 0) onRenamed?.(renames);
    if (activeOpening.current !== opening) return;
    if (complete) complete();
    else onOpenChange(false);
  };
  const submit = () => void saveRows(rows);

  const nativeFields: NativePromptField[] = visibleRows.flatMap((row, index) => {
    const palette = ACCENT_PRESETS.some((color) => color === row.color) ? row.color : "custom";
    const count = row.original ? (uses.get(row.original.toLowerCase()) ?? 0) : 0;
    return [
      {
        id: `name:${row.key}`,
        label: `Tag ${index + 1} name${count > 0 ? ` · ${count} connection${count === 1 ? "" : "s"} use it` : ""}`,
        type: "text",
        value: row.name,
        preserveEditedValue: true,
        maxLength: TAG_NAME_MAX,
        placeholder: "Tag name",
      },
      {
        id: `palette:${row.key}`,
        label: "Color preset",
        type: "select",
        value: palette,
        options: [
          ...ACCENT_PRESETS.map((color) => ({ value: color, label: color })),
          { value: "custom", label: "Custom color…" },
        ],
      },
      ...(palette === "custom"
        ? [
            {
              id: `color:${row.key}`,
              label: "Custom color",
              type: "color" as const,
              value: HEX_COLOR.test(row.color) ? row.color : "#888888",
            },
          ]
        : []),
      {
        id: `remove:${row.key}`,
        label:
          count > 0
            ? `Delete this tag; ${count} connection${count === 1 ? " keeps" : "s keep"} it in gray`
            : "Delete this tag",
        type: "checkbox",
        value: Boolean(row.remove),
      },
    ];
  });
  const nativeSpec = {
    title: "Edit Tags",
    message: [
      "Tags mark a connection's environment in the list and status bar. Renaming a tag updates the connections that use it.",
      loadState === "failed"
        ? LOAD_ERROR
        : !ready
          ? "Loading saved tags…"
          : rows.length === 0
            ? "Add a tag to begin."
            : "Deleted tags remain on existing connections in gray.",
      saving ? "Saving tags…" : saveError,
    ]
      .filter(Boolean)
      .join("\n\n"),
    details: [
      {
        label: "Built-in tags",
        text: CONNECTION_TAGS.map((tag) => `${TAG_LABEL[tag]} · ${TAG_COLOR[tag]}`).join("\n"),
      },
      ...(undefinedTag
        ? [{ label: "Current connection", text: `Its tag “${current}” is not defined here.` }]
        : []),
    ],
    fields: nativeFields,
    fieldsDisabled: saving,
    defaultButtonId: ready ? "save" : loadState === "failed" ? "retry" : "cancel",
    buttons: [
      { id: "cancel", label: saving ? "Close" : "Cancel", variant: "outline" as const },
      ...(loadState === "failed" ? [{ id: "retry", label: "Retry", stayOpen: true }] : []),
      {
        id: "add",
        label: "Add Tag",
        variant: "outline" as const,
        stayOpen: true,
        disabled: !ready || saving,
      },
      {
        id: "save",
        label: saving ? "Saving…" : "Save",
        disabled: !ready || error !== null || saving,
        stayOpen: true,
      },
    ],
    width: 720,
    height: Math.min(820, Math.max(360, 260 + rows.length * 150)),
  };

  return (
    <NativePromptGate
      requestId={open ? "edit-tags" : null}
      spec={nativeSpec}
      onValuesChange={(values) => {
        if (ready && savingFor.current !== activeOpening.current)
          setRows((currentRows) => withNativeValues(currentRows, values));
      }}
      onAction={(buttonId, values, complete) => {
        if (buttonId === "retry" && loadState === "failed") retryLoad();
        if (!ready || savingFor.current === activeOpening.current) return;
        if (buttonId === "save") {
          const nextRows = withNativeValues(rows, values);
          setRows(nextRows);
          void saveRows(nextRows, complete);
          return;
        }
        if (buttonId !== "add") return;
        setSaveError("");
        setRows((currentRows) => [
          ...currentRows,
          {
            key: `n${crypto.randomUUID()}`,
            original: null,
            name: "",
            color:
              ACCENT_PRESETS.find((color) => !currentRows.some((row) => row.color === color)) ??
              "gray",
          },
        ]);
      }}
      onResult={() => onOpenChange(false)}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[34rem]"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">Edit Tags</DialogTitle>
            <DialogDescription className="text-xs">
              Tags mark a connection&rsquo;s environment in the list and the status bar. Renaming a
              tag renames it on its connections.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <ul aria-label="Tags" className="flex min-h-0 flex-col gap-1 overflow-y-auto">
              {CONNECTION_TAGS.map((t) => (
                <li key={t} className="flex h-7 items-center gap-2.5 px-1">
                  <Swatch color={TAG_COLOR[t]} selected={false} label={TAG_COLOR[t]} />
                  <span className="text-xs">{TAG_LABEL[t]}</span>
                  <span className="text-muted-foreground ml-auto text-xs">Built-in</span>
                </li>
              ))}
              {visibleRows.map((r) => {
                const count = r.original ? (uses.get(r.original.toLowerCase()) ?? 0) : 0;
                const hex = HEX_COLOR.test(r.color);
                const tabStop =
                  ACCENT_PRESETS.find((color) => color === r.color) ?? ACCENT_PRESETS[0];
                return (
                  <li
                    key={r.key}
                    className="flex h-7 items-center gap-2.5 px-1"
                    data-testid="custom-tag"
                  >
                    <Input
                      id={`${uid}-${r.key}`}
                      value={r.name}
                      maxLength={TAG_NAME_MAX}
                      disabled={saving}
                      onChange={(e) => update(r.key, { name: e.target.value })}
                      placeholder="Tag name"
                      aria-label="Tag name"
                      className="h-7 min-w-0 flex-1 rounded-md text-xs md:text-xs"
                    />
                    <div className="flex shrink-0 items-center gap-1">
                      <div
                        role="radiogroup"
                        aria-label={`Color of ${r.name || "the new tag"}`}
                        className="flex items-center gap-1"
                      >
                        {ACCENT_PRESETS.map((c) => (
                          <Swatch
                            key={c}
                            color={c}
                            label={c}
                            selected={r.color === c}
                            tabIndex={tabStop === c ? 0 : -1}
                            disabled={saving}
                            onClick={() => update(r.key, { color: c })}
                          />
                        ))}
                      </div>
                      <input
                        type="color"
                        aria-label="Other color"
                        title="Other color"
                        disabled={saving}
                        value={hex ? r.color : "#888888"}
                        onChange={(e) => update(r.key, { color: e.target.value })}
                        className={cn(
                          "size-4.5 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0",
                          hex && "ring-foreground/60 ring-2",
                        )}
                      />
                    </div>
                    <span
                      className="text-muted-foreground w-14 shrink-0 text-right text-xs tabular-nums"
                      title={`${count} connection${count === 1 ? "" : "s"} use this tag`}
                    >
                      {count > 0 ? `${count} used` : ""}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0"
                      aria-label={`Delete ${r.name || "tag"}`}
                      disabled={saving}
                      title={
                        count > 0 ? "Delete (its connections keep the tag, in gray)" : "Delete"
                      }
                      onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </li>
                );
              })}
            </ul>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!ready || saving}
                onClick={add}
              >
                <Plus aria-hidden /> Add Tag
              </Button>
              {loadState === "loading" && (
                <p role="status" className="text-muted-foreground text-xs">
                  Loading saved tags…
                </p>
              )}
              {loadState === "failed" && (
                <>
                  <FormError>{LOAD_ERROR}</FormError>
                  <Button type="button" variant="outline" size="sm" onClick={retryLoad}>
                    Retry
                  </Button>
                </>
              )}
              {ready && error && rows.length > 0 && <FormError>{error}</FormError>}
              {undefinedTag && (
                <p className="text-muted-foreground min-w-0 truncate text-xs">
                  This connection&rsquo;s tag &ldquo;{current}&rdquo; is not defined here
                </p>
              )}
            </div>
            {saving ? (
              <p role="status" className="text-muted-foreground text-xs">
                Saving tags…
              </p>
            ) : ready && saveError ? (
              <FormError>{saveError}</FormError>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                {saving ? "Close" : "Cancel"}
              </Button>
              <Button type="submit" size="sm" disabled={!ready || error !== null || saving}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
