import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { create } from "zustand";
import { ipc, type ConnectionTag } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
import { ACCENT_PRESETS, type AccentPreset } from "@/lib/theme";
import { HEX_COLOR, TAG_COLOR, TAG_LABEL } from "./colors";
import { CONNECTION_TAGS, TAG_NAME_MAX, type BuiltinTag } from "./schema";
import { profileKeys } from "./useConnections";

/**
 * Connection tags: TablePlus's five built-in environment tags plus custom tags (b494) with a
 * name and a colour. A profile stores its tag's name (`options.tag`); the custom tags themselves
 * (name + colour) are saved in the settings key `connectionTags`. A profile whose custom tag was
 * deleted keeps the name, shown in gray.
 */

export interface CustomTag {
  name: string;
  /** An accent preset name or a `#rrggbb` colour. */
  color: string;
}

export { TAG_COLOR, TAG_LABEL };
export const TAGS_SETTING = "connectionTags";

/** The colour of a tag nobody defines (a deleted custom tag, one from an imported file). */
export const UNKNOWN_TAG_COLOR: AccentPreset = "gray";

export function isBuiltinTag(tag: string): tag is BuiltinTag {
  return (CONNECTION_TAGS as readonly string[]).includes(tag);
}

/** A colour a custom tag may have. */
export function isTagColor(color: unknown): color is string {
  return (
    typeof color === "string" &&
    (HEX_COLOR.test(color) || (ACCENT_PRESETS as readonly string[]).includes(color))
  );
}

/** Valid, unique (case-insensitive) custom tags that are not built-in names, in their order. */
export function sanitizeTags(raw: unknown): CustomTag[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomTag[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const { name, color } = item as Record<string, unknown>;
    if (typeof name !== "string") continue;
    const n = name.trim();
    const key = n.toLowerCase();
    if (!n || n.length > TAG_NAME_MAX || isBuiltinTag(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ name: n, color: isTagColor(color) ? color : UNKNOWN_TAG_COLOR });
  }
  return out;
}

/** What the Edit Tags dialog may save: an error message, or null. */
export function tagsError(tags: readonly CustomTag[]): string | null {
  const seen = new Set<string>();
  for (const t of tags) {
    const n = t.name.trim();
    if (!n) return "Every tag needs a name";
    if (n.length > TAG_NAME_MAX) return `Use at most ${TAG_NAME_MAX} characters for a tag name`;
    const key = n.toLowerCase();
    if (isBuiltinTag(key)) return `“${n}” is a built-in tag`;
    if (seen.has(key)) return `There are two tags named “${n}”`;
    seen.add(key);
  }
  return null;
}

/**
 * The custom tags, loaded once from the settings (Edit Tags… updates them). A store rather than a
 * query, so the tag pills work anywhere (and the lookups outside React see the same list).
 */
export const useCustomTagsStore = create<{
  tags: readonly CustomTag[];
  loaded: boolean;
  /** The stored value before normalizing legacy tags for display. */
  snapshot: unknown;
}>()(() => ({ tags: [], loaded: false, snapshot: null }));

let loading: Promise<CustomTag[]> | null = null;
let loadGeneration = 0;

function reloadCustomTags(): Promise<CustomTag[]> {
  const generation = ++loadGeneration;
  const currentTags = () => [...useCustomTagsStore.getState().tags];
  loading = ipc.settings
    .get()
    .then((all) => {
      if (generation !== loadGeneration) return loading ?? currentTags();
      const snapshot = all[TAGS_SETTING] ?? null;
      const tags = sanitizeTags(snapshot);
      useCustomTagsStore.setState({ tags, loaded: true, snapshot });
      return tags;
    })
    .catch(() => {
      if (generation !== loadGeneration) return loading ?? currentTags();
      useCustomTagsStore.setState({ loaded: false });
      return currentTags();
    })
    .finally(() => {
      if (generation === loadGeneration) loading = null;
    });
  return loading;
}

export async function loadCustomTags(): Promise<CustomTag[]> {
  if (loading) return loading;
  const { tags, loaded } = useCustomTagsStore.getState();
  return loaded ? [...tags] : reloadCustomTags();
}

/** Subscribe before reading so a newly opened WebView also sees saves made during startup. */
export function installCustomTagsSync(): () => void {
  let disposed = false;
  const subscribed = listenEvent("connection-tags:changed", () => {
    if (!disposed) void reloadCustomTags();
  });
  void subscribed
    .then(() => {
      if (!disposed) void reloadCustomTags();
    })
    .catch((error: unknown) => console.warn("[connection-tags] could not follow changes", error));
  return () => {
    disposed = true;
    void subscribed.then((off) => off()).catch(() => undefined);
  };
}

/** Test helper: forget the loaded tags. */
export function resetCustomTags(tags: readonly CustomTag[] = [], loaded = false): void {
  loadGeneration++;
  loading = null;
  useCustomTagsStore.setState({ tags, loaded, snapshot: loaded ? tags : null });
}

/** The custom tags (loads them on first use). */
export function useCustomTags(): readonly CustomTag[] {
  const tags = useCustomTagsStore((s) => s.tags);
  const loaded = useCustomTagsStore((s) => s.loaded);
  useEffect(() => {
    if (!loaded) void loadCustomTags();
  }, [loaded]);
  return tags;
}

/** The custom tag named `tag` (case-insensitive). */
export function customTag(
  tag: string,
  tags: readonly CustomTag[] = useCustomTagsStore.getState().tags,
): CustomTag | undefined {
  const key = tag.toLowerCase();
  return tags.find((t) => t.name.toLowerCase() === key);
}

/** Display name: "Production" for a built-in, the name for a custom tag. */
export function tagLabel(tag: ConnectionTag): string {
  return isBuiltinTag(tag) ? TAG_LABEL[tag] : tag;
}

const TAG_SHORT: Record<BuiltinTag, string | null> = {
  local: null,
  testing: "TEST",
  development: "DEV",
  staging: "STG",
  production: "PROD",
};

/**
 * The few letters a workspace icon shows for a tag ("PROD", a custom tag's first four), or null
 * for `local` and no tag: a badge only where the environment matters.
 */
export function tagShortLabel(tag: ConnectionTag | null | undefined): string | null {
  if (!tag) return null;
  if (isBuiltinTag(tag)) return TAG_SHORT[tag];
  return tag.slice(0, 4).toUpperCase();
}

/** The tag's colour: a preset name or a hex colour. */
export function tagColorOf(
  tag: ConnectionTag,
  tags: readonly CustomTag[] = useCustomTagsStore.getState().tags,
): string {
  if (isBuiltinTag(tag)) return TAG_COLOR[tag];
  return customTag(tag, tags)?.color ?? UNKNOWN_TAG_COLOR;
}

/** Sort order of tags: the built-ins in TablePlus's order, then custom tags by name, then none. */
export function compareTags(
  a: ConnectionTag | null,
  b: ConnectionTag | null,
  tags: readonly CustomTag[] = useCustomTagsStore.getState().tags,
): number {
  const rank = (t: ConnectionTag | null) =>
    t === null
      ? CONNECTION_TAGS.length + 2
      : isBuiltinTag(t)
        ? CONNECTION_TAGS.indexOf(t)
        : customTag(t, tags)
          ? CONNECTION_TAGS.length
          : CONNECTION_TAGS.length + 1;
  return (
    rank(a) - rank(b) ||
    (a !== null && b !== null && !isBuiltinTag(a) && !isBuiltinTag(b)
      ? a.localeCompare(b, undefined, { sensitivity: "base" })
      : 0)
  );
}

/**
 * Saves the custom tags. `renames` (old name → new name) are carried over to the profiles that
 * use them, so renaming a tag keeps its connections tagged.
 */
export function useSaveCustomTags() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      expected,
      tags,
      renames,
    }: {
      expected: unknown;
      tags: CustomTag[];
      renames: ReadonlyMap<string, string>;
    }) => {
      const error = tagsError(tags);
      if (error) throw new Error(error);
      const clean = tags.map((t) => ({ name: t.name.trim(), color: t.color }));
      if (!(await ipc.settings.saveConnectionTags(expected, clean, [...renames]))) {
        throw new Error(
          "Connection tags changed in another window. Reopen Edit Tags to review the saved tags.",
        );
      }
      await reloadCustomTags();
      if (renames.size > 0) await qc.invalidateQueries({ queryKey: profileKeys.all });
    },
  });
}
