import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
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
import { useAction } from "@/features/palette/actions";
import { ipc, toIpcError } from "@/lib/ipc";
import { useActiveConnection, useConnectionsStore } from "@/stores/connections";
import {
  applyEncoding,
  encodingKey,
  isUtf8Encoding,
  NON_UTF8_NOTE,
  openEncodingDialog,
  useEncodingDialog,
  WAIT_FOR_DATABASE_SWITCH,
} from "./encoding";
import { ENCODING_CHOICES } from "./schema";
import { useConnectionSessionChanges } from "./sessionChange";
import { useProfiles } from "./useConnections";

/**
 * Connection ▸ View Using Encoding… (§11.7, b170): reads the open connection's data with another
 * encoding (MySQL `SET NAMES`, PostgreSQL `client_encoding`), e.g. latin1 to fix text that shows
 * as mojibake. The backend reopens the session with it; the open tabs reload. The saved
 * connection keeps its own encoding (Advanced ▸ Encoding), which a reconnect goes back to.
 * Tabler reads and writes text as UTF-8 only: with another encoding the session is read-only (the
 * backend refuses writes and the connection's `readOnly` guard blocks them up front), which the
 * dialog says before and after applying it.
 */

function EncodingDialog({ session }: { session: number }) {
  const uid = useId();
  const qc = useQueryClient();
  const connectionId = useEncodingDialog((s) => s.connectionId);
  const change = useConnectionSessionChanges((s) =>
    connectionId === null ? undefined : s.pending.get(connectionId),
  );
  const busy = change !== undefined;
  const status = change === "database" ? WAIT_FOR_DATABASE_SWITCH : "Applying encoding…";
  const conn = useConnectionsStore((s) => (connectionId ? s.byId[connectionId] : undefined));
  const profiles = useProfiles();
  const driver = conn?.info.driver;
  const server = driver === "mysql" || driver === "postgres" ? driver : null;
  const current = useQuery({
    queryKey: encodingKey(connectionId ?? ""),
    queryFn: () => ipc.connections.getEncoding(connectionId!),
    enabled: connectionId !== null && server !== null,
    staleTime: 0,
  });
  const [draft, setDraft] = useState<{ value: string; nativeDefault?: string } | null>(null);
  const value = draft?.value ?? current.data ?? "";
  // Echoing the draft back changes the native field's default and can replace a newer keystroke.
  const nativeDefault = draft?.nativeDefault ?? value;
  const isCurrent = () => {
    const current = useEncodingDialog.getState();
    return (
      connectionId !== null && current.connectionId === connectionId && current.session === session
    );
  };
  const setValue = (value: string, nativeDefault?: string) => {
    if (isCurrent()) setDraft({ value, nativeDefault });
  };
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const profile = profiles.data?.find((p) => p.id === conn?.info.profileId);
  const own = profile?.options.encoding || (server === "mysql" ? "utf8mb4" : "UTF8");
  const choices = useMemo(() => (server ? ENCODING_CHOICES[server] : []), [server]);
  const close = () => {
    if (isCurrent()) useEncodingDialog.setState({ connectionId: null });
  };
  const valid = /^[A-Za-z0-9_-]{1,40}$/.test(value.trim());
  const apply = async (encoding: string | null) => {
    if (!connectionId || !isCurrent()) return;
    const ok = await applyEncoding(qc, connectionId, encoding);
    if (ok) {
      const reads = encoding ?? own;
      const name = conn?.info.name ?? "The connection";
      toast.success(
        isUtf8Encoding(reads)
          ? `${name} now reads ${reads}`
          : `${name} now reads ${reads} and is read-only`,
      );
      close();
    } else {
      void qc.invalidateQueries({ queryKey: encodingKey(connectionId) });
      if (isCurrent()) setPromptRetry((retry) => retry + 1);
    }
  };

  return (
    <NativePromptGate
      requestId={connectionId ? `encoding:${session}:${promptRetry}` : null}
      spec={
        connectionId
          ? {
              title: "View Using Encoding",
              message: [
                server
                  ? `Reads the data of ${conn?.info.name ?? "the connection"} with another encoding; the open tabs reload. Reconnecting goes back to ${own}.`
                  : "SQLite text is always UTF-8: there is no connection encoding.",
                server && current.data ? `Current: ${current.data}` : null,
                busy ? status : null,
                server && value.trim() !== "" && !isUtf8Encoding(value) ? NON_UTF8_NOTE : null,
                current.isError ? toIpcError(current.error).message : null,
                promptError,
              ]
                .filter(Boolean)
                .join("\n\n"),
              details: server
                ? [{ label: "Suggested encodings", text: choices.join("\n") }]
                : undefined,
              fields: server
                ? [
                    {
                      id: "encoding",
                      label: "Encoding",
                      type: "text",
                      value: nativeDefault,
                      preserveEditedValue: true,
                      placeholder: own,
                      required: true,
                    },
                  ]
                : undefined,
              defaultButtonId: server ? "apply" : "close",
              buttons: server
                ? [
                    { id: "reset", label: `Reset to ${own}`, variant: "outline", disabled: busy },
                    { id: "cancel", label: "Cancel", variant: "outline" },
                    { id: "apply", label: "Apply", disabled: busy || current.isPending },
                  ]
                : [{ id: "close", label: "Close" }],
              width: 560,
              height: 330,
            }
          : null
      }
      onValuesChange={({ encoding }) => {
        if (typeof encoding === "string") setValue(encoding, nativeDefault);
      }}
      onResult={(result) => {
        if (!isCurrent()) return;
        if (result?.buttonId === "reset") {
          if (typeof result.values.encoding === "string") setValue(result.values.encoding);
          void apply(null);
          return;
        }
        if (result?.buttonId !== "apply") {
          close();
          return;
        }
        const next = typeof result.values.encoding === "string" ? result.values.encoding : "";
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(next.trim())) {
          setValue(next);
          setPromptError("Use 1–40 letters, numbers, underscores, or hyphens for the encoding.");
          setPromptRetry((retry) => retry + 1);
          return;
        }
        setValue(next);
        setPromptError(null);
        void apply(next.trim());
      }}
    >
      <Dialog open={connectionId !== null} onOpenChange={(o) => !o && close()}>
        <DialogContent className="sm:max-w-[34rem]">
          <DialogHeader>
            <DialogTitle className="text-sm">View Using Encoding</DialogTitle>
            <DialogDescription className="text-xs">
              {server
                ? `Reads the data of ${conn?.info.name ?? "the connection"} with another encoding; the open tabs reload. Reconnecting goes back to ${own}.`
                : "SQLite text is always UTF-8: there is no connection encoding."}
            </DialogDescription>
          </DialogHeader>
          {server && (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (valid && !busy) void apply(value.trim());
              }}
            >
              <FormField
                orientation="inline"
                label="Encoding"
                htmlFor={`${uid}-enc`}
                hint={
                  <>
                    <p>
                      Now: <span className="font-mono">{current.data ?? "…"}</span>
                      {current.isError ? ` (${toIpcError(current.error).message})` : ""}
                    </p>
                    {busy && <p role="status">{status}</p>}
                    {valid && !isUtf8Encoding(value) && (
                      <p role="note" className="text-warning">
                        {NON_UTF8_NOTE}
                      </p>
                    )}
                  </>
                }
              >
                <Input
                  id={`${uid}-enc`}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  list={`${uid}-choices`}
                  aria-describedby={`${uid}-enc-hint`}
                  className="h-7 w-56 rounded-md font-mono text-xs md:text-xs"
                  autoComplete="off"
                  autoFocus
                  aria-invalid={value !== "" && !valid ? true : undefined}
                />
                <datalist id={`${uid}-choices`}>
                  {choices.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </FormField>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="sm:mr-auto"
                  disabled={busy}
                  onClick={() => void apply(null)}
                  title="Use the connection's own encoding"
                >
                  Reset to {own}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={!valid || busy}>
                  Apply
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Registers Connection ▸ View Using Encoding… while a MySQL / PostgreSQL connection is active. */
function useEncodingAction() {
  const active = useActiveConnection();
  const id = active?.info.connectionId ?? null;
  const server = active?.info.driver === "mysql" || active?.info.driver === "postgres";
  const open = useCallback(() => {
    if (id) openEncodingDialog(id);
  }, [id]);
  useAction("connection.encoding", id && server ? open : null);
}

/** View Using Encoding…, mounted once by the app shell. */
export function ConnectionExtrasHost() {
  useEncodingAction();
  const session = useEncodingDialog((state) => state.session);
  return <EncodingDialog key={session} session={session} />;
}
