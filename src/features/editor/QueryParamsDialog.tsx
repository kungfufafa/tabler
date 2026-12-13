import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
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
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { useTabsStore } from "@/stores/tabs";
import { focusEditor } from "./editorStates";
import { useParamsPromptStore, type ParamsRequest } from "./paramsPrompt";
import { activeEditorKey } from "./split";

function restoreParamsFocus(request: ParamsRequest): void {
  if (useParamsPromptStore.getState().request || useTabsStore.getState().activeId !== request.tabId)
    return;
  const target = request.returnFocus;
  const focused = document.activeElement;
  if (focused && focused !== document.body && focused !== target) return;
  if (target?.isConnected) target.focus({ preventScroll: true });
  if (document.activeElement === document.body) focusEditor(activeEditorKey(request.tabId));
}

function ParamsForm({ request }: { request: ParamsRequest }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(request.fields.map((f) => [f.key, request.initial[f.key] ?? ""])),
  );
  const apply = () => request.resolve(values);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.key !== "Enter") return;
    const hasSubmitModifier = e.metaKey || e.ctrlKey;
    if (!e.repeat && !hasSubmitModifier && !e.altKey && !e.shiftKey) return;
    // Modified Enter can otherwise submit a form with one input through the browser default.
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && hasSubmitModifier && !e.altKey && !e.shiftKey) apply();
  };
  const onFieldKeyDown = (e: KeyboardEvent<HTMLInputElement>, index: number) => {
    if (
      e.defaultPrevented ||
      e.nativeEvent.isComposing ||
      e.key !== "Enter" ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.shiftKey
    )
      return;
    e.preventDefault();
    if (e.repeat) return;
    // ↩ moves on to the next value; on the last one it runs.
    const next = e.currentTarget.form?.querySelectorAll("input")[index + 1];
    if (next) next.focus();
    else apply();
  };

  return (
    <DialogContent
      className="sm:max-w-[34rem]"
      onKeyDown={onKeyDown}
      onEscapeKeyDown={(event) => {
        if (event.isComposing || event.repeat) event.preventDefault();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        restoreParamsFocus(request);
      }}
    >
      <DialogHeader>
        <DialogTitle className="text-sm">Query Parameters</DialogTitle>
        <DialogDescription className="text-xs">
          Values go into the SQL exactly as typed: quote text yourself (
          <span className="font-mono">'abc'</span>).
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex max-h-[50dvh] flex-col gap-3 overflow-auto"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        {request.fields.map((f, i) => {
          const id = `query-param-${i}`;
          return (
            <FormField
              key={f.key}
              orientation="inline"
              htmlFor={id}
              label={
                <span className="block truncate font-mono" title={f.label}>
                  {f.label}
                </span>
              }
            >
              <Input
                id={id}
                autoFocus={i === 0}
                value={values[f.key] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                onKeyDown={(e) => onFieldKeyDown(e, i)}
                spellCheck={false}
                autoComplete="off"
                className="h-7 rounded-md font-mono text-xs md:text-xs"
              />
            </FormField>
          );
        })}
      </form>
      <DialogFooter>
        <Button size="sm" variant="outline" onClick={() => request.resolve(null)}>
          Cancel
        </Button>
        <Button size="sm" onClick={apply}>
          {request.action}
          <KbdHint combo="Mod+Enter" />
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

/**
 * The query parameters prompt: one input per distinct variable of the SQL about to run, prefilled
 * with what the tab used last. ⌘↩ (or ↩ in the last field) runs; Esc cancels the run.
 */
export function QueryParamsDialog({ tabId }: { tabId: string }) {
  const request = useParamsPromptStore((s) => (s.request?.tabId === tabId ? s.request : null));
  const hostedTab = useRef<string | null>(null);
  useLayoutEffect(() => {
    hostedTab.current = tabId;
    return () => {
      hostedTab.current = null;
      const pending = useParamsPromptStore.getState().request;
      if (pending?.tabId !== tabId) return;
      // Preserve the prompt through an effect replay. A real unmount abandons this exact run.
      queueMicrotask(() => {
        if (hostedTab.current !== tabId && useParamsPromptStore.getState().request === pending)
          pending.resolve(null);
      });
    };
  }, [tabId]);
  return (
    <NativePromptGate
      requestId={request ? `query-params:${request.tabId}:${request.id}` : null}
      spec={
        request
          ? {
              title: "Query Parameters",
              message: "Values go into the SQL exactly as typed: quote text yourself ('abc').",
              fields: request.fields.map((field, index) => ({
                id: `param-${index}`,
                label: field.label,
                type: "text" as const,
                value: request.initial[field.key] ?? "",
              })),
              defaultButtonId: "run",
              enterAdvances: true,
              shortcuts: [{ combo: "Mod+Enter", buttonId: "run" }],
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "run", label: request.action },
              ],
              width: 580,
              height: Math.min(720, Math.max(280, 240 + request.fields.length * 62)),
            }
          : null
      }
      onResult={(result) => {
        if (!request) return;
        if (result?.buttonId !== "run") {
          request.resolve(null);
        } else {
          request.resolve(
            Object.fromEntries(
              request.fields.map((field, index) => {
                const value = result.values[`param-${index}`];
                return [field.key, typeof value === "string" ? value : ""];
              }),
            ),
          );
        }
        // Give the owner and any confirmation following Run time to settle focus.
        window.setTimeout(() => restoreParamsFocus(request), 0);
      }}
    >
      <Dialog open={request !== null} onOpenChange={(open) => !open && request?.resolve(null)}>
        {/* A new request (another run) starts from its own values. */}
        {request && <ParamsForm key={request.id} request={request} />}
      </Dialog>
    </NativePromptGate>
  );
}
