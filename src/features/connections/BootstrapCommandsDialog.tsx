import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { FormField } from "@/components/FormField";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { FieldTabs } from "@/features/dialogs/FieldTabs";
import type { NativePromptFieldValue, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  bootstrapCommandExample,
  coreDialect,
  DESCRIPTORS,
  type CoreDriver,
} from "@/features/drivers/catalog";
import { languageExtension } from "@/features/editor/cmExtensions";
import { sqlEditorTheme } from "@/features/editor/cmTheme";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import type { Driver } from "@/lib/ipc";
import { useUiText } from "@/lib/i18n/messages";
import { isWindows } from "@/lib/platform";

const SCRIPT_EXAMPLE: Record<CoreDriver, string> = {
  postgres: "cloud-sql-proxy my-project:region:db --port 5433 &>/tmp/proxy.log &\nsleep 2",
  mysql: "cloud-sql-proxy my-project:region:db --port 3307 &>/tmp/proxy.log &\nsleep 2",
  sqlite: 'rsync -a server:/var/lib/app/app.sqlite "$TABLER_SQLITE_PATH"',
};

type BootstrapDraft = { sql: string; script: string };

/** CodeMirror and textareas normalize line breaks before any edit. */
function commandChanged(current: string, original: string): boolean {
  return (
    current !== original && current.replace(/\r\n?/g, "\n") !== original.replace(/\r\n?/g, "\n")
  );
}

function readNativeDraft(
  values: Record<string, NativePromptFieldValue> | undefined,
  fallback: BootstrapDraft,
  supportsStartup: boolean,
  supportsScript: boolean,
): BootstrapDraft {
  return {
    sql: supportsStartup && typeof values?.sql === "string" ? values.sql : fallback.sql,
    script: supportsScript && typeof values?.script === "string" ? values.script : fallback.script,
  };
}

/**
 * Edits the driver's post-login commands and pre-connect shell script when supported.
 * Save keeps the draft in the connection form.
 */
export function BootstrapCommandsDialog({
  open,
  value,
  script = "",
  driver,
  onOpenChange,
  onCloseAutoFocus,
  onDirtyChange,
  windowCloseRequest,
  onSave,
}: {
  open: boolean;
  value: string;
  /** The shell script run before connecting. */
  script?: string;
  /** The driver determines which commands and scripts can be configured. */
  driver: Driver;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onDirtyChange?: (dirty: boolean) => void;
  windowCloseRequest?: RefObject<(() => void) | null>;
  onSave: (sql: string, script: string) => void;
}) {
  const text = useUiText();
  const scriptHelp = [
    text(
      "The shell script runs before every connect and test (60 s limit). A failure stops the connection and shows its output.",
    ),
    isWindows
      ? text(
          "Windows uses cmd.exe by default. Keep cmd.exe scripts on one line. Set SHELL to the full path of another shell executable to use it. Use %TABLER_HOST% in cmd.exe, $env:TABLER_HOST in PowerShell or $TABLER_HOST in a POSIX shell.",
        )
      : text("The script runs in your login shell. Use $TABLER_HOST to read the connection host."),
    text(
      "Connection variables include TABLER_CONNECTION, TABLER_HOST, TABLER_PORT, TABLER_DATABASE and TABLER_SQLITE_PATH.",
    ),
  ].join(" ");
  const viewRef = useRef<EditorView | null>(null);
  const scriptRef = useRef<HTMLTextAreaElement | null>(null);
  const inlineDialog = useRef<HTMLDivElement | null>(null);
  const initial = useRef<BootstrapDraft>({ sql: value, script });
  initial.current = { sql: value, script };
  const { startup, language, label, bootstrapScript: supportsScript } = DESCRIPTORS[driver];
  const supportsStartup = startup !== "none";
  const dialect = startup === "sql" ? coreDialect(driver) : null;
  const commandLanguage = language === "cql" ? "CQL" : "SQL";
  const commandLabel =
    startup === "commands"
      ? text("Commands")
      : text("{language} commands", { language: commandLanguage });
  const commandHelp =
    startup === "commands"
      ? text(
          "{driver} runs these commands after login on every connection, including reconnects. Separate commands with newlines or semicolons.",
          { driver: label },
        )
      : text(
          "{language} runs right after login on every connection, including reconnects. Separate statements with semicolons.",
          { language: commandLanguage },
        );
  const commandExample = bootstrapCommandExample(driver);
  const editorLabel = dialect ? text("Bootstrap commands") : commandLabel;
  const editorPresentation = useRef({ commandExample, editorLabel });
  editorPresentation.current = { commandExample, editorLabel };
  const labelAccess = useRef(new Compartment());
  const scriptExample =
    isWindows || !dialect ? "echo Starting connection" : SCRIPT_EXAMPLE[dialect];
  const [dirty, setDirty] = useState(false);
  const nativeDraft = useRef<BootstrapDraft>({ sql: value, script });
  const [confirmDraft, setConfirmDraft] = useState<BootstrapDraft | null>(null);
  const [resume, setResume] = useState<{ attempt: number; draft: BootstrapDraft } | null>(null);
  useEffect(() => {
    nativeDraft.current = { sql: value, script };
    setConfirmDraft(null);
    setResume(null);
    setDirty(false);
  }, [driver, open, value, script]);
  const draftChanged = useCallback(
    (draft: BootstrapDraft) => {
      const baseline = initial.current;
      return (
        (supportsStartup && commandChanged(draft.sql, baseline.sql)) ||
        (supportsScript && commandChanged(draft.script, baseline.script))
      );
    },
    [supportsScript, supportsStartup],
  );
  const checkDirty = useCallback(() => {
    const baseline = initial.current;
    setDirty(
      draftChanged({
        sql: viewRef.current?.state.doc.toString() ?? baseline.sql,
        script: scriptRef.current?.value ?? baseline.script,
      }),
    );
  }, [draftChanged]);
  const hasEdits = open && (dirty || confirmDraft !== null);
  const {
    requestClose,
    onOpenChange: guardedOpenChange,
    contentProps,
    confirm,
  } = useDirtyDialogGuard({
    dirty: hasEdits,
    onClose: () => onOpenChange(false),
    onKeepEditing: () => {
      if (!confirmDraft) return;
      // A terminal reply already closed the native child. Retry with its exact draft.
      setResume((previous) => ({ attempt: (previous?.attempt ?? 0) + 1, draft: confirmDraft }));
      setConfirmDraft(null);
    },
    what: text("the edited commands"),
  });
  useEffect(() => {
    if (open && confirmDraft) requestClose();
  }, [open, confirmDraft, requestClose]);
  useLayoutEffect(() => {
    onDirtyChange?.(hasEdits);
    return () => onDirtyChange?.(false);
  }, [hasEdits, onDirtyChange]);
  useLayoutEffect(() => {
    if (!open || !windowCloseRequest) return;
    windowCloseRequest.current = () => {
      // A native child already owns the input. Only the inline editor needs to handle owner close.
      if (inlineDialog.current) requestClose();
    };
    return () => {
      windowCloseRequest.current = null;
    };
  }, [open, requestClose, windowCloseRequest]);

  const saveValues = useCallback(
    (sql: string, shellScript: string) => {
      onSave(
        supportsStartup && commandChanged(sql, value) ? sql : value,
        supportsScript && commandChanged(shellScript, script) ? shellScript : script,
      );
      onOpenChange(false);
    },
    [onSave, onOpenChange, script, supportsScript, supportsStartup, value],
  );
  const save = useCallback(() => {
    const baseline = initial.current;
    saveValues(
      viewRef.current?.state.doc.toString() ?? baseline.sql,
      scriptRef.current?.value ?? baseline.script,
    );
  }, [saveValues]);
  const saveRef = useRef(save);
  saveRef.current = save;

  const mount = useCallback(
    (el: HTMLDivElement | null) => {
      viewRef.current?.destroy();
      viewRef.current = null;
      if (!el) return;
      const baseline = initial.current;
      const seed = resume?.draft ?? baseline;
      setDirty(draftChanged(seed));
      const view = new EditorView({
        parent: el,
        state: EditorState.create({
          doc: seed.sql,
          extensions: [
            lineNumbers(),
            history(),
            keymap.of([
              ...["Mod-Enter", "Mod-s"].map((key) => ({
                key,
                run: () => {
                  saveRef.current();
                  return true;
                },
              })),
              ...defaultKeymap,
              ...historyKeymap,
            ]),
            dialect ? languageExtension({ dialect }) : [],
            sqlEditorTheme,
            EditorView.lineWrapping,
            EditorView.updateListener.of((update) => {
              if (update.docChanged) checkDirty();
            }),
            placeholder(editorPresentation.current.commandExample),
            labelAccess.current.of(
              EditorView.contentAttributes.of({
                "aria-label": editorPresentation.current.editorLabel,
              }),
            ),
          ],
        }),
      });
      viewRef.current = view;
      view.focus();
    },
    [checkDirty, dialect, draftChanged, resume],
  );
  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: labelAccess.current.reconfigure(
        EditorView.contentAttributes.of({ "aria-label": editorLabel }),
      ),
    });
  }, [editorLabel]);

  const fields: NonNullable<NativePromptSpec["fields"]> = [];
  if (supportsStartup) {
    fields.push({
      id: "sql",
      label: commandLabel,
      type: dialect ? "sql" : "textarea",
      dialect: dialect ?? undefined,
      value: resume?.draft.sql ?? value,
      placeholder: commandExample,
      rows: 10,
    });
  }
  if (supportsScript) {
    fields.push({
      id: "script",
      label: text("Shell script"),
      type: "textarea",
      value: resume?.draft.script ?? script,
      placeholder: scriptExample,
      rows: 5,
    });
  }
  const nativeSpec: NativePromptSpec = {
    title: text("Bootstrap commands"),
    message: [supportsStartup ? commandHelp : "", supportsScript ? scriptHelp : ""]
      .filter(Boolean)
      .join("\n\n"),
    fields,
    fieldTabs: fields.length > 1,
    defaultButtonId: "save",
    shortcuts: [
      { combo: "Mod+Enter", buttonId: "save" },
      { combo: "Mod+S", buttonId: "save" },
    ],
    buttons: [
      { id: "cancel", label: text("Cancel"), variant: "outline" },
      { id: "save", label: text("Save") },
    ],
    width: 820,
    height: fields.length === 2 ? 560 : 480,
    minWidth: 640,
    minHeight: 360,
    resizable: true,
  };

  return (
    <>
      <NativePromptGate
        requestId={open ? `bootstrap-commands:${driver}:${resume?.attempt ?? 0}` : null}
        spec={nativeSpec}
        onValuesChange={(values) => {
          nativeDraft.current = readNativeDraft(
            values,
            nativeDraft.current,
            supportsStartup,
            supportsScript,
          );
          setDirty(draftChanged(nativeDraft.current));
        }}
        onError={() => {
          const draft = nativeDraft.current;
          // Keep the same request ID so this opening stays on the inline fallback.
          setResume((previous) => ({ attempt: previous?.attempt ?? 0, draft }));
          setDirty(draftChanged(draft));
        }}
        onResult={(result) => {
          const finalDraft = readNativeDraft(
            result?.values,
            nativeDraft.current,
            supportsStartup,
            supportsScript,
          );
          nativeDraft.current = finalDraft;
          if (result?.buttonId === "save") saveValues(finalDraft.sql, finalDraft.script);
          else if (draftChanged(finalDraft)) setConfirmDraft(finalDraft);
          else onOpenChange(false);
        }}
      >
        <Dialog open={open} onOpenChange={guardedOpenChange}>
          <DialogContent
            ref={inlineDialog}
            className="flex flex-col sm:max-w-[34rem]"
            {...contentProps}
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <DialogHeader>
              <DialogTitle className="text-sm">{text("Bootstrap commands")}</DialogTitle>
              <DialogDescription className="text-xs">
                {supportsStartup ? commandHelp : text("The shell script runs before connecting.")}
              </DialogDescription>
            </DialogHeader>
            <FieldTabs
              enabled={supportsStartup && supportsScript}
              tabs={[
                ...(supportsStartup ? [{ id: "sql", label: commandLabel }] : []),
                ...(supportsScript ? [{ id: "script", label: text("Shell script") }] : []),
              ]}
            >
              {supportsStartup && (
                <div
                  key={driver}
                  ref={mount}
                  data-testid="bootstrap-editor"
                  className="border-border h-44 overflow-hidden rounded-md border text-sm"
                />
              )}
              {supportsScript && (
                <FormField
                  label={text("Shell script, run before connecting")}
                  htmlFor="bootstrap-script"
                  hint={scriptHelp}
                >
                  <Textarea
                    id="bootstrap-script"
                    aria-describedby="bootstrap-script-hint"
                    ref={scriptRef}
                    defaultValue={resume?.draft.script ?? script}
                    placeholder={scriptExample}
                    rows={4}
                    spellCheck={false}
                    autoComplete="off"
                    className="min-h-0 resize-none rounded-md font-mono text-xs md:text-xs"
                    onChange={checkDirty}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && (e.key === "s" || e.key === "Enter")) {
                        e.preventDefault();
                        save();
                      }
                    }}
                  />
                </FormField>
              )}
            </FieldTabs>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={requestClose}>
                {text("Cancel")}
              </Button>
              <Button type="button" size="sm" onClick={save}>
                {text("Save")}
                <KbdHint combo="Mod+Enter" />
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </NativePromptGate>
      {confirm}
    </>
  );
}
