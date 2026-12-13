import { useEffect, useId, useRef, useState } from "react";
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
import { SECRET_STORE } from "@/lib/platform";
import { loadUrlSchemes, parseConnectionUrl, type ParsedConnectionUrl } from "./url";

/**
 * "New connection from URL…": one field for a `postgres://` / `mysql://` / `mariadb://` /
 * `sqlite://` URL. A valid URL hands its parsed values (password included) to `onParsed`, which
 * opens the connection form prefilled (or fills in the open form that asked for it); anything
 * else shows why, inline.
 */
export function ConnectionUrlDialog({
  open,
  onOpenChange,
  onParsed,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onParsed: (parsed: ParsedConnectionUrl) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const nativeAccepted = useRef<ParsedConnectionUrl | null>(null);
  // Set when the form takes over: closing must not move focus back to the launcher.
  const handedOver = useRef(false);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    setText("");
    setError(null);
    nativeAccepted.current = null;
    handedOver.current = false;
    // The drivers beyond the core ones read their own URLs: load them while the URL is pasted.
    void loadUrlSchemes();
  }, [open]);

  const parse = (nextText: string): ParsedConnectionUrl | null => {
    try {
      return parseConnectionUrl(nextText);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const handOver = (parsed: ParsedConnectionUrl) => {
    handedOver.current = true;
    onOpenChange(false);
    onParsed(parsed);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parse(text);
    if (parsed) handOver(parsed);
  };

  return (
    <NativePromptGate
      requestId={open ? "connection-url" : null}
      spec={
        open
          ? {
              title: "New Connection from URL",
              message: `Paste a postgres://, mysql://, mariadb:// or sqlite:// URL. You can review it before saving; passwords are stored in the ${SECRET_STORE}.${error ? `\n\n${error}` : ""}`,
              details: [
                {
                  label: "SSH URL example",
                  text: "postgresql+ssh://sshuser@sshhost/user@host/db",
                },
              ],
              fields: [
                {
                  id: "url",
                  label: "Connection URL",
                  type: "text",
                  value: text,
                  placeholder: "postgresql://user:password@127.0.0.1:5432/database",
                  required: true,
                },
              ],
              defaultButtonId: "continue",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "continue", label: "Continue", stayOpen: true },
              ],
              width: 580,
              height: 310,
            }
          : null
      }
      onValuesChange={() => setError(null)}
      onAction={(buttonId, values, complete) => {
        if (buttonId !== "continue" || nativeAccepted.current) return;
        const parsed = parse(typeof values.url === "string" ? values.url : "");
        if (!parsed) return;
        nativeAccepted.current = parsed;
        complete();
      }}
      onResult={(result) => {
        const accepted = nativeAccepted.current;
        nativeAccepted.current = null;
        // The owner regains focus before the connection form takes over.
        if (result?.buttonId === "continue" && accepted) handOver(accepted);
        else onOpenChange(false);
      }}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="sm:max-w-md"
          onCloseAutoFocus={(e) => {
            if (handedOver.current) e.preventDefault();
            else onCloseAutoFocus?.(e);
          }}
        >
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="text-sm">New Connection from URL</DialogTitle>
              <DialogDescription className="text-xs">
                Paste a postgres://, mysql://, mariadb:// or sqlite:// URL. You can review it before
                saving; passwords are stored in the {SECRET_STORE}.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1">
              <Input
                aria-label="Connection URL"
                aria-invalid={error !== null}
                aria-describedby={error ? `${id}-error` : undefined}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setError(null);
                }}
                placeholder="postgresql://user:password@127.0.0.1:5432/database"
                className="font-mono text-sm"
                autoComplete="off"
                spellCheck={false}
                autoFocus
              />
              {error && (
                <p id={`${id}-error`} role="alert" className="text-error text-xs leading-4">
                  {error}
                </p>
              )}
              <details className="text-muted-foreground text-xs">
                <summary className="w-fit cursor-default select-none">Over SSH</summary>
                <p className="mt-1 font-mono break-all select-text">
                  postgresql+ssh://sshuser@sshhost/user@host/db
                </p>
              </details>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={text.trim() === ""}>
                Continue
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
