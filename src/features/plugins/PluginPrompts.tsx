import { useEffect, useState } from "react";
import {
  ClipboardCopy,
  FileText,
  Globe,
  PencilLine,
  ShieldAlert,
  SquareTerminal,
  TableProperties,
} from "lucide-react";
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
import { answerPluginPrompt, usePluginsStore, type PluginPrompt } from "./store";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";
import { useUiText } from "@/lib/i18n/messages";

function permissionIntro(author: string | undefined, text: ReturnType<typeof useUiText>) {
  return (
    (author ? text("By {author}. ", { author }) : "") +
    text("Third-party plugins are not reviewed by Tabler. While enabled, this plugin can:") +
    " " +
    text("Scripts run in a sandbox without network access.")
  );
}

/** What a third-party plugin can do once enabled (the permission prompt lists it). */
const PLUGIN_CAPABILITIES = [
  {
    icon: TableProperties,
    text: "Read the clicked item, the selected rows and the SQL editor's text when you run it",
  },
  {
    icon: SquareTerminal,
    text: "Run SQL on the connection (Safe Mode still asks; read-only connections refuse changes)",
  },
  { icon: PencilLine, text: "Insert text into the SQL editor" },
  { icon: ClipboardCopy, text: "Write to the clipboard" },
  { icon: FileText, text: "Read a file you pick (in a file dialog; text files up to 5 MB)" },
  {
    icon: Globe,
    text: "Open web links in your browser (it asks the first time). A link's address can carry data, such as rows or SQL, to any website",
  },
] as const;

function Body({ prompt }: { prompt: PluginPrompt }) {
  const text = useUiText();
  switch (prompt.kind) {
    case "alert":
      return (
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm">{prompt.title || prompt.plugin}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2 text-xs">
              {prompt.message && (
                <p className="max-h-[50dvh] overflow-y-auto text-xs break-words whitespace-pre-wrap">
                  {prompt.message}
                </p>
              )}
              <p className="text-muted-foreground">
                {text("From the plugin “{name}”", { name: prompt.plugin })}
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
      );
    case "permission":
      return (
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-sm">
            <ShieldAlert aria-hidden className="text-warning size-4 shrink-0" />{" "}
            {text("Enable “{name}”?", { name: prompt.plugin.name })}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2 text-xs">
              <p>{permissionIntro(prompt.plugin.author ?? undefined, text)}</p>
              <ul className="flex flex-col gap-1">
                {PLUGIN_CAPABILITIES.map(({ icon: Icon, text: capability }) => (
                  <li key={capability} className="flex items-start gap-2">
                    <Icon className="mt-px size-3.5 shrink-0" aria-hidden />
                    <span>{text(capability)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
      );
    case "openUrl":
      return (
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm">{text("Open this link?")}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2 text-xs">
              <p>{text("The plugin “{name}” wants to open:", { name: prompt.plugin })}</p>
              <p className="bg-muted text-foreground rounded px-2 py-1 font-mono break-all">
                {prompt.url}
              </p>
              <p className="text-muted-foreground">
                {text(
                  "A link's address can carry data from your database. Tabler will not ask again for this plugin.",
                )}
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
      );
  }
}

const CONFIRM: Record<PluginPrompt["kind"], string> = {
  alert: "OK",
  permission: "Enable",
  openUrl: "Open Link",
};

/** The plugins' dialogs, one at a time: `context.alert`, permission prompts, opening links. */
export function PluginPrompts() {
  const text = useUiText();
  const prompt = usePluginsStore((s) => s.prompts[0]?.prompt ?? null);
  const [failedId, setFailedId] = useState<number | null>(null);
  const native = supportsNativePromptWindows() && failedId !== prompt?.id;

  useEffect(() => {
    if (!prompt || !native) return;
    let active = true;
    const controller = new AbortController();
    const message =
      prompt.kind === "alert"
        ? `${prompt.message ?? ""}\n\n${text("From the plugin “{name}”", { name: prompt.plugin })}.`
        : prompt.kind === "permission"
          ? `${permissionIntro(prompt.plugin.author ?? undefined, text)}\n\n${PLUGIN_CAPABILITIES.map((capability) => `• ${text(capability.text)}`).join("\n")}`
          : `${text("The plugin “{name}” wants to open:", { name: prompt.plugin })}\n\n${prompt.url}\n\n${text("A link's address can carry data from your database. Tabler will not ask again for this plugin.")}`;
    const buttons =
      prompt.kind === "alert"
        ? [{ id: "ok", label: "OK" }]
        : prompt.kind === "permission"
          ? [
              { id: "cancel", label: text("Cancel"), variant: "outline" as const },
              { id: "enable", label: text("Enable") },
            ]
          : [
              { id: "cancel", label: text("Cancel"), variant: "outline" as const },
              { id: "open", label: text("Open Link") },
            ];
    const confirmId =
      prompt.kind === "alert" ? "ok" : prompt.kind === "permission" ? "enable" : "open";
    void openNativePrompt(
      {
        title:
          prompt.kind === "alert"
            ? prompt.title || prompt.plugin
            : prompt.kind === "permission"
              ? text("Enable “{name}”?", { name: prompt.plugin.name })
              : text("Open this link?"),
        message,
        width: prompt.kind === "permission" ? 650 : 590,
        height: prompt.kind === "permission" ? 460 : 340,
        defaultButtonId: prompt.kind === "alert" ? "ok" : "cancel",
        buttons,
      },
      controller.signal,
    )
      .then((result) => {
        const choice = result?.buttonId;
        if (active)
          answerPluginPrompt(prompt.id, prompt.kind === "alert" ? true : choice === confirmId);
      })
      .catch((error: unknown) => {
        console.warn("[plugin-prompt] native window unavailable", error);
        if (active) setFailedId(prompt.id);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [prompt, native, text]);

  if (native) return null;
  if (!prompt) return null;
  return (
    <AlertDialog
      key={prompt.id}
      open
      onOpenChange={(o) => !o && answerPluginPrompt(prompt.id, prompt.kind === "alert")}
    >
      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
        <Body prompt={prompt} />
        <AlertDialogFooter>
          {prompt.kind !== "alert" && (
            <AlertDialogCancel size="sm" onClick={() => answerPluginPrompt(prompt.id, false)}>
              {text("Cancel")}
            </AlertDialogCancel>
          )}
          <AlertDialogAction size="sm" onClick={() => answerPluginPrompt(prompt.id, true)}>
            {text(CONFIRM[prompt.kind])}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
