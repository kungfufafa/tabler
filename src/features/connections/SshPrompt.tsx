import { KeyRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { hasSingleHost, useSingleHost } from "@/features/export/singleHost";
import { ipc, isMock, toIpcError, type SqliteSshEvent, type SshPromptRequest } from "@/lib/ipc";
import { listenEvent, listenWindowEvent, type Unlisten } from "@/lib/ipc/events";
import { REVEAL_LABEL } from "@/lib/platform";
import {
  answerSshPrompt,
  cancelSshPrompts,
  cancelUnshownSshPrompt,
  dropSshPrompt,
  enqueueSshPrompt,
  promptLabel,
  SSH_PROMPT_HOST,
  useSshPromptStore,
  type PendingSshPrompt,
} from "./sshPromptStore";

const server = (r: SshPromptRequest) => `${r.user}@${r.host}${r.port === 22 ? "" : `:${r.port}`}`;
const SEND_ERROR = "Could not send the SSH response. Try again or cancel.";

/** One round of questions: the server's instructions, one field per question. */
function Questions({
  request,
  onAnswer,
}: {
  request: PendingSshPrompt;
  onAnswer: (requestId: string, answers: string[] | null) => void;
}) {
  const uid = useId();
  const [answers, setAnswers] = useState(() => request.prompts.map(() => ""));
  const sending = request.reply?.sending ?? false;
  const failures = request.reply?.failures ?? 0;
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (sending || failures === 0) return;
    const first = form.current?.querySelector<HTMLInputElement>("input");
    const target = first ?? form.current?.querySelector<HTMLButtonElement>('button[type="submit"]');
    target?.focus({ preventScroll: true });
    first?.select();
  }, [sending, failures]);
  const confirm = request.kind === "confirm";
  const verb = confirm ? "Continue" : request.purpose === "test" ? "Test" : "Connect";
  const title = request.name.trim() || "SSH authentication";
  const opening = request.label ? (
    <>
      {" "}
      to open <span className="text-foreground">{request.label}</span>
    </>
  ) : null;
  return (
    <form
      ref={form}
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        if (!sending) onAnswer(request.requestId, answers);
      }}
    >
      <AlertDialogHeader>
        <AlertDialogTitle className="flex items-center gap-2 text-sm">
          <KeyRound aria-hidden className="text-brand-foreground size-4 shrink-0" />
          {title}
        </AlertDialogTitle>
        <AlertDialogDescription className="text-xs">
          {confirm ? (
            request.instructions.trim()
          ) : request.kind === "password" ? (
            <>
              Enter the SSH password of{" "}
              <span className="text-foreground font-mono">{server(request)}</span>
              {opening}. It is not stored.
            </>
          ) : (
            <>
              <span className="text-foreground font-mono">{server(request)}</span> asks for more
              information
              {opening}.
            </>
          )}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {!confirm && request.instructions.trim() !== "" && (
        <p
          data-testid="ssh-prompt-instructions"
          className="bg-surface-2 border-border text-foreground rounded-md border px-3 py-2 text-xs wrap-anywhere whitespace-pre-wrap"
        >
          {request.instructions.trim()}
        </p>
      )}
      <div className="flex flex-col gap-3">
        {request.prompts.map((p, i) => (
          <FormField key={i} label={promptLabel(p.prompt)} htmlFor={`${uid}-${i}`}>
            <Input
              id={`${uid}-${i}`}
              type={p.echo ? "text" : "password"}
              value={answers[i] ?? ""}
              disabled={sending}
              onChange={(e) =>
                setAnswers((prev) => prev.map((a, j) => (j === i ? e.target.value : a)))
              }
              onKeyDown={(e) => {
                if (
                  e.key !== "Enter" ||
                  e.defaultPrevented ||
                  e.nativeEvent.isComposing ||
                  e.metaKey ||
                  e.ctrlKey ||
                  e.altKey ||
                  e.shiftKey
                )
                  return;
                const next = e.currentTarget.form?.querySelectorAll("input")[i + 1];
                if (!next) return;
                e.preventDefault();
                next.focus();
              }}
              autoFocus={i === 0}
              autoComplete={p.echo ? "off" : "one-time-code"}
              spellCheck={false}
              className="font-mono text-sm"
            />
          </FormField>
        ))}
      </div>
      {!sending && failures > 0 && (
        <p role="alert" className="text-error text-xs">
          {SEND_ERROR}
        </p>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel size="sm" type="button" disabled={sending}>
          Cancel
        </AlertDialogCancel>
        <Button type="submit" size="sm" disabled={sending}>
          {verb}
        </Button>
      </AlertDialogFooter>
    </form>
  );
}

/**
 * The SSH server's keyboard-interactive (2FA) questions (verification code, PIN…) during a
 * connect or test. Cancel (or Esc) gives the connect up.
 */
export function SshPrompt({
  request,
  onAnswer,
}: {
  request: PendingSshPrompt | null;
  onAnswer: (requestId: string, answers: string[] | null) => void;
}) {
  // Keep showing the last round while the dialog animates out.
  const [last, setLast] = useState(request);
  if (request && request !== last) setLast(request);
  const shown = request ?? last;
  const sending = request?.reply?.sending ?? false;
  const failures = request?.reply?.failures ?? 0;
  return (
    <NativePromptGate
      requestId={request ? `ssh-prompt:${request.requestId}:${failures}` : null}
      spec={
        request
          ? {
              title: request.name.trim() || "SSH authentication",
              message: [
                request.kind === "confirm"
                  ? request.instructions.trim()
                  : request.kind === "password"
                    ? `Enter the SSH password of ${server(request)}${request.label ? ` to open ${request.label}` : ""}. It is not stored.`
                    : `${server(request)} asks for more information${request.label ? ` to open ${request.label}` : ""}.`,
                failures > 0 ? SEND_ERROR : null,
              ]
                .filter(Boolean)
                .join("\n\n"),
              details:
                request.kind !== "confirm" && request.instructions.trim() !== ""
                  ? [{ label: "Server instructions", text: request.instructions.trim() }]
                  : undefined,
              fields:
                request.kind === "confirm"
                  ? []
                  : request.prompts.map((prompt, index) => ({
                      id: `answer-${index}`,
                      label: promptLabel(prompt.prompt),
                      type: prompt.echo ? ("text" as const) : ("password" as const),
                    })),
              defaultButtonId: "continue",
              enterAdvances: request.prompts.length > 1,
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" as const },
                {
                  id: "continue",
                  label:
                    request.kind === "confirm"
                      ? "Continue"
                      : request.purpose === "test"
                        ? "Test"
                        : "Connect",
                },
              ],
              width: 540,
              height: Math.min(680, Math.max(280, 250 + request.prompts.length * 76)),
            }
          : null
      }
      onResult={(result) => {
        if (!request) return;
        const answers = request.prompts.map((_, index) => {
          const value = result?.values[`answer-${index}`];
          return typeof value === "string" ? value : "";
        });
        onAnswer(request.requestId, result?.buttonId === "continue" ? answers : null);
      }}
    >
      <AlertDialog
        open={request !== null}
        onOpenChange={(open) => {
          if (!open && request && !sending) onAnswer(request.requestId, null);
        }}
      >
        <AlertDialogContent
          className="grid-cols-1 data-[size=default]:sm:max-w-[34rem]"
          onEscapeKeyDown={(event) => {
            if (event.isComposing) event.preventDefault();
          }}
        >
          {shown && <Questions key={shown.requestId} request={shown} onAnswer={onAnswer} />}
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}

/** Shows a file in Finder (no-op in the browser mock). */
async function reveal(path: string): Promise<void> {
  if (isMock) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

/**
 * SQLite over SSH upload results: a quiet note after an upload, a warning with "Upload Anyway"
 * when the file on the server changed meanwhile, the kept copy's location after a failed last
 * upload.
 */
function showSqliteSshStatus(e: SqliteSshEvent): void {
  switch (e.kind) {
    case "uploaded":
      toast.success(`Uploaded changes of “${e.name}”`, { description: e.remote, duration: 2500 });
      break;
    case "conflict":
      toast.warning(`“${e.name}” changed on the SSH server`, {
        description: `${e.message}. Uploading replaces the server's version (${e.remote}).`,
        duration: 20_000,
        action: {
          label: "Upload Anyway",
          onClick: () =>
            void ipc.sqliteSsh.upload(e.connectionId, true).then(
              (done) => {
                if (done.uploaded) toast.success(`Uploaded changes of “${e.name}”`);
              },
              (err: unknown) =>
                toast.error("Could not upload the changes", {
                  description: toIpcError(err).message,
                }),
            ),
        },
      });
      break;
    case "error":
      toast.error(`Could not upload the changes of “${e.name}”`, { description: e.message });
      break;
    case "keptLocal":
      toast.warning(e.message, {
        description: e.localPath ?? e.remote,
        duration: Infinity,
        ...(e.localPath
          ? { action: { label: REVEAL_LABEL, onClick: () => void reveal(e.localPath!) } }
          : {}),
      });
      break;
  }
}

/**
 * Listens for `ssh:prompt` and shows the questions one at a time. Mount once near the app root;
 * extra instances stay inert. The backend sends a question to the window that started the connect
 * (or the focused one) and upload results to the window that owns the connection, so they are
 * heard on this window only; "done" goes to every window (only the one showing it has it).
 */
export function SshPromptHost() {
  const owner = useSingleHost(SSH_PROMPT_HOST);
  const request = useSshPromptStore((s) => s.queue[0] ?? null);
  useEffect(() => {
    if (!owner) return;
    let gone = false;
    const unlisten: Unlisten[] = [];
    const track = (registration: Promise<Unlisten>) => {
      void registration
        .then((stop) => {
          if (gone) stop();
          else unlisten.push(stop);
        })
        .catch((error: unknown) => {
          if (!gone) console.warn("[ssh] could not subscribe to SSH events", error);
        });
    };
    track(
      listenWindowEvent("ssh:prompt", (round) => {
        if (!gone) enqueueSshPrompt(round);
        else if (!hasSingleHost(SSH_PROMPT_HOST)) cancelUnshownSshPrompt(round.requestId);
      }),
    );
    track(
      listenEvent("ssh:prompt-done", (done) => {
        if (!gone) dropSshPrompt(done.requestId);
      }),
    );
    track(
      listenWindowEvent("sqlite-ssh:status", (status) => {
        if (!gone) showSqliteSshStatus(status);
      }),
    );
    return () => {
      gone = true;
      unlisten.forEach((f) => f());
    };
  }, [owner]);
  useEffect(
    () => () => {
      // Nobody is left to answer: give the waiting connects up instead of leaving them hanging.
      queueMicrotask(() => {
        if (!hasSingleHost(SSH_PROMPT_HOST)) cancelSshPrompts();
      });
    },
    [],
  );
  if (!owner) return null;
  return <SshPrompt request={request} onAnswer={answerSshPrompt} />;
}
