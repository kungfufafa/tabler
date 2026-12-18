import { QuietStatus } from "@/components/QuietLoading";
import { SectionLabel } from "@/components/SectionLabel";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { FolderOpen, Puzzle, RotateCw, Trash2, Upload } from "lucide-react";
import { useMemo, useRef, useState } from "react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { useUiText } from "@/lib/i18n/messages";
import { usePrefs } from "@/stores/prefs";
import { BUILTIN_FEATURES, BUILTIN_PLUGINS } from "./builtin";
import { isPluginEnabled } from "./pluginPrefs";
import { pluginEntries } from "./registry";
import {
  closePluginManager,
  installPluginFromFolder,
  refreshPlugins,
  removePlugin,
  revealPluginsFolder,
  setPluginEnabled,
  usePluginsStore,
} from "./store";
import type { PluginEntry } from "./types";

const CONTEXT_LABELS: Record<string, string> = {
  grid: "Grid",
  sidebar: "Sidebar",
  editor: "SQL editor",
  global: "Menu",
};

/** The key a command shows: the keymap's binding for a built-in action (SQL Format), else its own. */
function commandKey(plugin: PluginEntry, index: number): string | null {
  const builtin = plugin.builtin
    ? BUILTIN_PLUGINS.find((p) => p.identifier === plugin.identifier)?.commands[index]
    : undefined;
  if (builtin?.action) return shortcutFor(builtin.action) ?? null;
  return plugin.commands[index]?.key ?? null;
}

function PluginRow({
  plugin,
  enabled,
  selected,
  onSelect,
}: {
  plugin: PluginEntry;
  enabled: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const text = useUiText();
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-md px-2.5 py-2 transition-colors",
        selected ? "bg-brand-soft" : "hover:bg-row-hover",
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className="focus-visible:ring-ring/50 flex min-w-0 flex-1 cursor-default items-start gap-2.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <Puzzle
          aria-hidden
          className={cn(
            "mt-px size-3.5 shrink-0",
            enabled ? "text-brand-foreground" : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-xs">
            <span className="truncate font-medium">{plugin.name}</span>
            <span className="text-muted-foreground shrink-0 tabular-nums">{plugin.version}</span>
            {plugin.author && (
              <span className="text-muted-foreground truncate">· {plugin.author}</span>
            )}
            {plugin.builtin && (
              <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 text-[10px] leading-none font-medium">
                {text("Built-in")}
              </span>
            )}
          </span>
          {plugin.description && (
            <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-xs">
              {plugin.builtin ? text(plugin.description) : plugin.description}
            </span>
          )}
          <span className="mt-1 flex flex-wrap gap-1">
            {plugin.commands.map((c, i) => {
              const key = commandKey(plugin, i);
              return (
                <span
                  key={`${c.name}-${i}`}
                  className="border-border text-muted-foreground inline-flex h-4 items-center gap-1 rounded-sm border px-1 text-[10px] leading-none font-medium"
                  title={text("Offered in: {contexts}", {
                    contexts: c.contexts.map((x) => text(CONTEXT_LABELS[x] ?? x)).join(", "),
                  })}
                >
                  <span className="text-foreground">{c.name}</span>
                  {key && <span>{formatCombo(key)}</span>}
                </span>
              );
            })}
          </span>
        </span>
      </button>
      <Switch
        size="sm"
        checked={enabled}
        aria-label={text(enabled ? "Disable {name}" : "Enable {name}", { name: plugin.name })}
        onClick={(e) => e.stopPropagation()}
        onCheckedChange={(on) => void setPluginEnabled(plugin, on)}
        className="mt-0.5"
      />
    </div>
  );
}

/** Tools ▸ Manage Plugins… (⌘L): the built-in and installed plugins, install / remove / reload. */
export function PluginManager() {
  const text = useUiText();
  const open = usePluginsStore((s) => s.managerOpen);
  const list = usePluginsStore((s) => s.list);
  const loading = usePluginsStore((s) => s.loading);
  const error = usePluginsStore((s) => s.error);
  const states = usePrefs((p) => p.pluginStates);
  const plugins = useMemo(() => pluginEntries(list), [list]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<PluginEntry | null>(null);
  const removeFocus = useRef<(() => void) | null>(null);
  const selected = plugins.find((p) => p.identifier === selectedId) ?? null;
  const builtin = plugins.filter((p) => p.builtin);
  const installed = plugins.filter((p) => !p.builtin);

  const restoreRemoveFocus = () => {
    const restore = removeFocus.current;
    removeFocus.current = null;
    if (usePluginsStore.getState().managerOpen) restore?.();
  };

  const row = (p: PluginEntry) => (
    <PluginRow
      key={p.identifier}
      plugin={p}
      enabled={isPluginEnabled(states, p.identifier, p.builtin)}
      selected={p.identifier === selectedId}
      onSelect={() => setSelectedId(p.identifier)}
    />
  );

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && closePluginManager()}>
        <DialogContent
          className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]"
          onEscapeKeyDown={(event) => {
            if (event.repeat || event.isComposing) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">{text("Plugins")}</DialogTitle>
            <DialogDescription className="text-xs">
              {text(
                "Plugins add commands to the Plugins menu, the grid and sidebar menus and the command palette. Third-party plugins are not reviewed by Tabler: enable only the ones you trust.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
            <SectionLabel className="mb-1 px-1">{text("Built-in")}</SectionLabel>
            {builtin.map(row)}
            <SectionLabel className="mt-3 mb-1 flex items-center gap-1.5 px-1">
              {text("Installed")}
              {loading && <QuietStatus />}
            </SectionLabel>
            {installed.map(row)}
            {installed.length === 0 && !loading && (
              <p className="text-muted-foreground px-2.5 py-2 text-xs">
                {text(
                  "No plugins installed. Use Install from Folder… with a folder holding a manifest.json and its scripts.",
                )}
              </p>
            )}
            {error && <p className="text-error px-2.5 py-1 text-xs">{error}</p>}
            {(list?.invalid ?? []).map((bad) => (
              <div key={bad.folder} className="px-2.5 py-1.5 text-xs">
                <div className="text-muted-foreground truncate font-mono">{bad.folder}</div>
                <div className="text-error">{bad.error}</div>
              </div>
            ))}
            <SectionLabel className="mt-3 mb-1 px-1">{text("Built into Tabler")}</SectionLabel>
            {BUILTIN_FEATURES.map((f) => (
              <div key={f.name} className="px-2.5 py-1.5 text-xs">
                <span className="font-medium">{f.name}</span>
                <span className="text-muted-foreground"> — {text(f.description)} </span>
                <span className="text-muted-foreground">({text(f.where)})</span>
              </div>
            ))}
          </div>
          {list && (
            <p className="text-muted-foreground truncate font-mono text-xs" title={list.dir}>
              {list.dir}
            </p>
          )}
          <DialogFooter className="items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="outline" onClick={() => void installPluginFromFolder()}>
                <Upload /> {text("Install from Folder…")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!selected || selected.builtin}
                onClick={(event) => {
                  if (!selected) return;
                  const button = event.currentTarget;
                  removeFocus.current = capturePickerFocus(
                    button,
                    button.closest('[role="dialog"]'),
                  );
                  setRemoving(selected);
                }}
              >
                <Trash2 /> {text("Remove")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void refreshPlugins()}>
                <RotateCw /> {text("Reload")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void revealPluginsFolder()}>
                <FolderOpen /> {text("Open Plugins Folder")}
              </Button>
            </div>
            <Button size="sm" onClick={closePluginManager}>
              {text("Done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <NativePromptGate
        requestId={removing?.identifier ?? null}
        spec={
          removing
            ? {
                title: text("Remove “{name}”?", { name: removing.name }),
                message: text(
                  "Its folder is deleted from the Plugins folder and its commands leave the menus.",
                ),
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: text("Cancel"), variant: "outline" },
                  { id: "remove", label: text("Remove"), variant: "destructive" },
                ],
              }
            : null
        }
        onResult={(result) => {
          const plugin = removing;
          setRemoving(null);
          if (result?.buttonId !== "remove" || !plugin) {
            restoreRemoveFocus();
            return;
          }
          removeFocus.current = null;
          setSelectedId(null);
          void removePlugin(plugin);
        }}
      >
        <AlertDialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
          <AlertDialogContent
            className="data-[size=default]:sm:max-w-md"
            onEscapeKeyDown={(event) => {
              if (event.repeat || event.isComposing) event.preventDefault();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              restoreRemoveFocus();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                {text("Remove “{name}”?", { name: removing?.name ?? "" })}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                {text(
                  "Its folder is deleted from the Plugins folder and its commands leave the menus.",
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">{text("Cancel")}</AlertDialogCancel>
              <AlertDialogAction
                size="sm"
                variant="destructive"
                onClick={() => {
                  const plugin = removing;
                  setRemoving(null);
                  removeFocus.current = null;
                  setSelectedId(null);
                  if (plugin) void removePlugin(plugin);
                }}
              >
                {text("Remove")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </>
  );
}
