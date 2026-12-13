import { useRef, useState } from "react";
import { FormField } from "@/components/FormField";
import { KbdHint } from "@/components/KbdHint";
import { SectionLabel } from "@/components/SectionLabel";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptFieldValue, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/features/settings/controls";
import { comboFromEvent } from "@/lib/keys/combo";
import { baseTokens, type ThemeBase } from "./builtinThemes";
import { cleanThemeName, MAX_THEME_NAME } from "./customTheme";
import { ColorField } from "./fields";
import { ThemePreview } from "./previews";
import type { ThemeDraft } from "./themeActions";
import { THEME_TOKENS, TOKEN_GROUPS, type ThemeToken } from "./tokens";
import { isThemeColor } from "./color";
import { useThemeColorDrafts } from "./themeColorDrafts";

const BASE_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies readonly { value: ThemeBase; label: string }[];

/**
 * The theme editor (New Theme…, Edit…): a name, whether the theme is light or dark, and every
 * colour token as a colour field with a hex input. A small sample window follows the edits live.
 * Save hands back the draft; closing without it changes nothing.
 */
export function ThemeEditorDialog({
  initial,
  title,
  onSave,
  onClose,
  restoreFocus,
}: {
  initial: ThemeDraft;
  title: string;
  onSave: (draft: ThemeDraft) => string | null;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [base, setBase] = useState<ThemeBase>(initial.base);
  const [tokens, setTokenState] = useState(initial.tokens);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The color input can commit in the same event that reaches the dialog's Save shortcut.
  const currentTokens = useRef(initial.tokens);
  const setTokens = (next: ThemeDraft["tokens"]) => {
    currentTokens.current = next;
    setTokenState(next);
  };
  const nativeSaved = useRef(false);
  const cleanName = cleanThemeName(name);
  const colorDrafts = useThemeColorDrafts();
  // Changing the base fills the tokens the theme does not set from the new base.
  const baseColors = baseTokens(base);
  const colorOf = (token: ThemeToken) => tokens[token] ?? baseColors[token];
  const commitDraft = (draft: ThemeDraft) => {
    const error = onSave(draft);
    setSaveError(error);
    return error === null;
  };
  const save = () => {
    if (!cleanName || !colorDrafts.validate()) return;
    if (commitDraft({ name: cleanName, base, tokens: currentTokens.current })) onClose();
  };
  const saveLabel = saveError ? "Try Again" : "Save Theme";
  const nativeSpec: NativePromptSpec = {
    title,
    message:
      saveError ??
      "Choose a name and base theme, then edit colors. The preview updates as you work.",
    // A preview can return from the owner after the user has edited these fields again.
    fields: [
      {
        id: "name",
        label: "Name",
        type: "text",
        value: name,
        preserveEditedValue: true,
        required: true,
        maxLength: MAX_THEME_NAME,
        placeholder: "Theme name",
      },
      {
        id: "base",
        label: "Based on",
        type: "select",
        value: base,
        preserveEditedValue: true,
        options: BASE_OPTIONS.map((option) => ({ ...option })),
      },
      {
        id: "preview",
        label: "Theme preview",
        type: "themePreview",
        // Echo the displayed base in the child's values, even while a newer base is on its way.
        value: base,
        themePreview: { base, tokens },
      },
      ...THEME_TOKENS.map((token) => ({
        id: `color:${token.name}`,
        label: `${token.group} · ${token.label}`,
        type: "themeColor" as const,
        value: colorOf(token.name),
        preserveEditedValue: true,
      })),
    ],
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      // The owner checks the latest name before closing this child.
      { id: "save", label: saveLabel, disabled: !cleanName, stayOpen: true },
    ],
    defaultButtonId: "save",
    shortcuts: [{ combo: "Mod+Enter", buttonId: "save" }],
    width: 900,
    height: 820,
    minWidth: 680,
    minHeight: 520,
    resizable: true,
  };
  const nativeTokens = (
    values: Record<string, NativePromptFieldValue>,
    previous: ThemeDraft["tokens"],
  ) => {
    const displayedBase =
      values.preview === "light" || values.preview === "dark" ? values.preview : base;
    const defaults = baseTokens(displayedBase);
    let next = previous;
    for (const token of THEME_TOKENS) {
      const value = values[`color:${token.name}`];
      if (!isThemeColor(value) || value === (previous[token.name] ?? defaults[token.name]))
        continue;
      if (next === previous) next = { ...previous };
      next[token.name] = value;
    }
    return next;
  };
  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (typeof values.name === "string") setName(values.name);
    if (values.base === "light" || values.base === "dark") setBase(values.base);
    setTokens(nativeTokens(values, currentTokens.current));
  };
  const handleNativeSave = (
    values: Record<string, NativePromptFieldValue>,
    complete: () => void,
  ) => {
    const nextName = cleanThemeName(values.name);
    if (!nextName || nativeSaved.current) return;
    const nextBase: ThemeBase = values.base === "dark" ? "dark" : "light";
    const nextTokens = nativeTokens(values, currentTokens.current);
    if (!commitDraft({ name: nextName, base: nextBase, tokens: nextTokens })) return;
    nativeSaved.current = true;
    complete();
  };
  return (
    <NativePromptGate
      requestId="theme-editor"
      spec={nativeSpec}
      onValuesChange={handleNativeValuesChange}
      onAction={(buttonId, values, complete) => {
        if (buttonId === "save") handleNativeSave(values, complete);
      }}
      onResult={() => {
        onClose();
        restoreFocus();
      }}
    >
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent
          className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocus();
          }}
          onEscapeKeyDown={colorDrafts.resetOnEscape}
          onKeyDown={(e) => {
            if (
              !e.defaultPrevented &&
              !e.nativeEvent.isComposing &&
              comboFromEvent(e.nativeEvent) === "Mod+Enter"
            ) {
              e.preventDefault();
              if (!e.repeat) save();
            }
            // This dialog opens over the Settings dialog, whose ⌘1–⌘9 / ⌘F keys must not fire here.
            e.stopPropagation();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">{title}</DialogTitle>
            <DialogDescription className="text-xs">
              Colors are hex values, <code className="font-mono">#rrggbb</code> or{" "}
              <code className="font-mono">#rrggbbaa</code> for tints. The sample below follows your
              changes.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-start gap-3">
            <FormField label="Name" htmlFor="theme-name" className="flex-1">
              <Input
                id="theme-name"
                value={name}
                maxLength={MAX_THEME_NAME}
                autoFocus
                spellCheck={false}
                aria-invalid={cleanName ? undefined : true}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.defaultPrevented && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!e.repeat) save();
                  }
                }}
                className="h-7 rounded-md px-2 text-xs md:text-xs"
              />
            </FormField>
            <div className="flex flex-col gap-1">
              <span id="theme-base-label" className="text-muted-foreground text-xs font-medium">
                Based on
              </span>
              <Segmented id="theme-base" value={base} options={BASE_OPTIONS} onChange={setBase} />
            </div>
          </div>
          <ThemePreview base={base} tokens={tokens} />
          <div className="min-h-0 flex-1 overflow-y-auto pr-1">
            {TOKEN_GROUPS.map((group) => (
              <section key={group} className="mb-3">
                <SectionLabel className="mb-1">{group}</SectionLabel>
                <div className="grid grid-cols-2 gap-x-6">
                  {THEME_TOKENS.filter((t) => t.group === group).map((t) => (
                    <ColorField
                      key={t.name}
                      id={`theme-color-${t.name}`}
                      label={t.label}
                      value={colorOf(t.name)}
                      onChange={(hex) => setTokens({ ...currentTokens.current, [t.name]: hex })}
                      onThemeDraftChange={colorDrafts.onDraftChange}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
          {saveError && (
            <p role="alert" className="text-error text-xs">
              {saveError}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={save}
              onPointerDown={colorDrafts.keepInvalidFieldFocused}
              disabled={!cleanName}
            >
              {saveLabel}
              <KbdHint combo="Mod+Enter" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
