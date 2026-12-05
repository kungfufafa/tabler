import { useState } from "react";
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
import { baseTokens, type ThemeBase } from "./builtinThemes";
import { cleanThemeName, MAX_THEME_NAME } from "./customTheme";
import { ColorField } from "./fields";
import { ThemePreview } from "./previews";
import type { ThemeDraft } from "./themeActions";
import { THEME_TOKENS, TOKEN_GROUPS, type ThemeToken } from "./tokens";
import { isThemeColor } from "./color";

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
}: {
  initial: ThemeDraft;
  title: string;
  onSave: (draft: ThemeDraft) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [base, setBase] = useState<ThemeBase>(initial.base);
  const [tokens, setTokens] = useState(initial.tokens);
  const cleanName = cleanThemeName(name);
  // Changing the base fills the tokens the theme does not set from the new base.
  const baseColors = baseTokens(base);
  const colorOf = (token: ThemeToken) => tokens[token] ?? baseColors[token];
  const save = () => {
    if (cleanName) onSave({ name: cleanName, base, tokens });
  };
  const nativeSpec: NativePromptSpec = {
    title,
    message: "Choose a name and base theme, then edit colors. The preview updates as you work.",
    fields: [
      {
        id: "name",
        label: "Name",
        type: "text",
        value: name,
        required: true,
        maxLength: MAX_THEME_NAME,
        placeholder: "Theme name",
      },
      {
        id: "base",
        label: "Based on",
        type: "select",
        value: base,
        options: BASE_OPTIONS.map((option) => ({ ...option })),
      },
      {
        id: "preview",
        label: "Theme preview",
        type: "themePreview",
        themePreview: { base, tokens },
      },
      ...THEME_TOKENS.map((token) => ({
        id: `color:${token.name}`,
        label: `${token.group} · ${token.label}`,
        type: "themeColor" as const,
        value: colorOf(token.name),
      })),
    ],
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      { id: "save", label: "Save Theme", disabled: !cleanName },
    ],
    defaultButtonId: "save",
    shortcuts: [{ combo: "Mod+Enter", buttonId: "save" }],
    width: 900,
    height: 820,
    minWidth: 680,
    minHeight: 520,
    resizable: true,
  };
  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (typeof values.name === "string") setName(values.name);
    if (values.base === "light" || values.base === "dark") setBase(values.base);
    setTokens((previous) => {
      let next = previous;
      for (const token of THEME_TOKENS) {
        const value = values[`color:${token.name}`];
        const current = previous[token.name] ?? baseTokens(base)[token.name];
        if (typeof value !== "string" || value === current || !isThemeColor(value)) continue;
        if (next === previous) next = { ...previous };
        next[token.name] = value;
      }
      return next;
    });
  };
  const handleNativeResult = (
    buttonId: string | null,
    values?: Record<string, NativePromptFieldValue>,
  ) => {
    if (buttonId !== "save" || !values) {
      onClose();
      return;
    }
    const nextName = cleanThemeName(values.name);
    if (!nextName) return;
    const nextBase: ThemeBase = values.base === "dark" ? "dark" : "light";
    const defaults = baseTokens(nextBase);
    const nextTokens: ThemeDraft["tokens"] = { ...tokens };
    for (const token of THEME_TOKENS) {
      const value = values[`color:${token.name}`];
      if (typeof value !== "string" || !isThemeColor(value)) continue;
      if (Object.hasOwn(tokens, token.name) || value !== defaults[token.name])
        nextTokens[token.name as ThemeToken] = value;
    }
    onSave({ name: nextName, base: nextBase, tokens: nextTokens });
  };
  return (
    <NativePromptGate
      requestId="theme-editor"
      spec={nativeSpec}
      onValuesChange={handleNativeValuesChange}
      onResult={(result) => handleNativeResult(result?.buttonId ?? null, result?.values)}
    >
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent
          className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(56rem,calc(100%-2rem))]"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              save();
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
                  if (e.key === "Enter") {
                    e.preventDefault();
                    save();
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
                      onChange={(hex) => setTokens((prev) => ({ ...prev, [t.name]: hex }))}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" onClick={save} disabled={!cleanName}>
              Save Theme
              <KbdHint combo="Mod+Enter" />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
