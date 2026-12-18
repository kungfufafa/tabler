import { FingerprintPattern, LockKeyhole, ShieldAlert } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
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
import { Input } from "@/components/ui/input";
import { TagPill } from "@/features/connections/badges";
import { captureEditorFocus } from "@/features/editor/captureEditorFocus";
import { hasSingleHost, useSingleHost } from "@/features/export/singleHost";
import { authenticateOwner } from "@/features/lock/biometric";
import { useLockStore } from "@/features/lock/store";
import { ipc, toIpcError } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { cn } from "@/lib/utils";
import { usePrefs } from "@/stores/prefs";
import {
  openNativePrompt,
  supportsNativePromptWindows,
  type NativePromptFieldValue,
  type NativePromptSession,
  type NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { safeModeText } from "./levels";
import {
  abandonSafetyPrompts,
  answerSafetyPrompt,
  SAFETY_HOST,
  useSafetyPromptStore,
  type PasswordPrompt,
  type PromptTarget,
  type SafetyPrompt,
} from "./store";

/** Statements listed in a prompt; the rest are counted ("+N more"). */
export const MAX_LISTED_STATEMENTS = 50;
/** Longer statements are cut in the list (the full text is still what gets sent). */
const MAX_STATEMENT_CHARS = 2000;

function shorten(sql: string): string {
  const text = sql.trim();
  return text.length > MAX_STATEMENT_CHARS ? `${text.slice(0, MAX_STATEMENT_CHARS)}…` : text;
}

/** Connection name, environment tag and the safe-mode level asking. */
function ConnectionLine({ target }: { target: PromptTarget }) {
  return (
    <div
      data-slot="safety-connection"
      className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1.5 text-xs"
    >
      <span className="text-foreground min-w-0 truncate font-medium">
        <span data-slot="safety-name">{target.name}</span>
        {target.database && (
          <span data-slot="safety-database" className="text-muted-foreground font-normal">
            {" : "}
            {target.database}
          </span>
        )}
      </span>
      {target.tag && <TagPill tag={target.tag} />}
      <span aria-hidden>·</span>
      <span>{safeModeText(target.level)}</span>
    </div>
  );
}

function StatementList({ statements }: { statements: string[] }) {
  if (statements.length === 0) return null;
  const shown = statements.slice(0, MAX_LISTED_STATEMENTS);
  const more = statements.length - shown.length;
  return (
    <div
      role="list"
      aria-label="Queries"
      tabIndex={-1}
      className="border-border bg-surface-2 max-h-56 min-w-0 overflow-auto rounded-md border font-mono text-[11.5px] leading-4"
    >
      {shown.map((sql, i) => (
        <div
          // Statements are a fixed snapshot: their position is their identity.
          key={i}
          role="listitem"
          className="border-border text-foreground cursor-text border-b px-2 py-1.5 break-all whitespace-pre-wrap select-text last:border-b-0"
        >
          {shorten(sql)}
        </div>
      ))}
      {more > 0 && (
        <div role="listitem" className="text-muted-foreground px-2 py-1.5 font-sans">
          +{more} more
        </div>
      )}
    </div>
  );
}

function Header({ prompt }: { prompt: SafetyPrompt }) {
  const Icon = prompt.kind === "password" ? LockKeyhole : ShieldAlert;
  return (
    <AlertDialogHeader className="min-w-0 gap-1.5">
      <AlertDialogTitle className="flex min-w-0 items-start gap-2 text-left text-sm">
        <Icon
          aria-hidden
          className={cn(
            "mt-0.5 size-4 shrink-0",
            prompt.kind === "password" ? "text-brand-foreground" : "text-warning",
          )}
        />
        <span className="min-w-0 break-words">{prompt.title}</span>
      </AlertDialogTitle>
      <AlertDialogDescription asChild>
        <div className="flex min-w-0 flex-col gap-1 text-left text-xs">
          <ConnectionLine target={prompt.target} />
          {prompt.description && <p className="whitespace-pre-line">{prompt.description}</p>}
        </div>
      </AlertDialogDescription>
    </AlertDialogHeader>
  );
}

function AlertBody({ prompt }: { prompt: SafetyPrompt }) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  // Focus lands on the confirming button, so ↩ sends (also when the next queued prompt shows).
  useEffect(() => confirmRef.current?.focus(), []);
  return (
    <>
      <Header prompt={prompt} />
      <StatementList statements={prompt.statements} />
      <AlertDialogFooter>
        <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
        <AlertDialogAction
          ref={confirmRef}
          data-safety-autofocus
          size="sm"
          onClick={() => answerSafetyPrompt(prompt.id, true)}
        >
          {prompt.confirmLabel}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  );
}

/** What the system Touch ID dialog says: "Tabler is trying to <reason>." */
function touchIdReason(prompt: PasswordPrompt): string {
  return `unlock Safe Mode for “${prompt.target.name}”`;
}

function PasswordBody({ prompt }: { prompt: PasswordPrompt }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const latestValue = useRef("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const current = () => useSafetyPromptStore.getState().queue[0]?.id === prompt.id;
  const byName = prompt.secret === "name";
  // The app passcode (a token connection): checked by the backend like the password.
  const noun = byName ? "connection name" : prompt.secret === "passcode" ? "passcode" : "password";
  useEffect(() => inputRef.current?.focus(), []);

  // Settings ▸ Security ▸ Unlock Safe Mode with Touch ID: offered once on its own, then on the
  // button; the typed password keeps working.
  const touchIdPref = usePrefs((p) => isMac && p.safeModeTouchId);
  const [touchId, setTouchId] = useState<"idle" | "asking" | "unavailable">("idle");
  const askTouchId = async () => {
    setTouchId("asking");
    const result = await authenticateOwner(touchIdReason(prompt));
    if (result === "ok") {
      answerSafetyPrompt(prompt.id, true);
      return;
    }
    setTouchId(result === "unavailable" ? "unavailable" : "idle");
    if (result === "unavailable") setError(`Touch ID is not available. Type the ${noun}.`);
    inputRef.current?.focus();
  };
  const askRef = useRef(askTouchId);
  askRef.current = askTouchId;
  useEffect(() => {
    if (touchIdPref) void askRef.current();
    // Once per prompt (the body is keyed by the prompt).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const retry = (message: string) => {
    setError(message);
    setChecking(false);
    // Keep the typed text selected: typing replaces it.
    const rejected = latestValue.current;
    queueMicrotask(() => {
      if (current() && latestValue.current === rejected) inputRef.current?.select();
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (checking) return;
    if (byName) {
      if (value.trim() !== "" && value.trim() === prompt.target.name.trim()) {
        answerSafetyPrompt(prompt.id, true);
      } else {
        retry("That is not the name of this connection.");
      }
      return;
    }
    setChecking(true);
    setError(null);
    const submitted = value;
    let failure: string | null = null;
    try {
      const ok = await ipc.safety.verifyPassword(prompt.target.profileId, submitted);
      if (!ok) failure = `Wrong ${noun}. Try again.`;
    } catch (err) {
      failure = `Could not check the ${noun}: ${toIpcError(err).message}`;
    }
    if (!current()) return;
    if (latestValue.current !== submitted) setChecking(false);
    else if (failure) retry(failure);
    else answerSafetyPrompt(prompt.id, true);
  };

  const label = byName ? "Connection name" : noun === "passcode" ? "Passcode" : "Password";
  return (
    <form className="contents" onSubmit={(e) => void submit(e)}>
      <Header prompt={prompt} />
      <StatementList statements={prompt.statements} />
      <div className="flex flex-col gap-1">
        <Input
          ref={inputRef}
          data-safety-autofocus
          type={byName ? "text" : "password"}
          aria-label={label}
          placeholder={byName ? prompt.target.name : label}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          aria-invalid={error !== null}
          aria-describedby={error ? `safety-error-${prompt.id}` : undefined}
          onChange={(e) => {
            latestValue.current = e.target.value;
            setValue(latestValue.current);
            setError(null);
          }}
          className="text-sm"
        />
        {error && (
          <p
            id={`safety-error-${prompt.id}`}
            role="alert"
            className="text-error selectable text-xs leading-4 break-words"
          >
            {error}
          </p>
        )}
      </div>
      <AlertDialogFooter>
        {touchIdPref && touchId !== "unavailable" && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={touchId === "asking"}
            onClick={() => void askTouchId()}
            className="sm:mr-auto"
          >
            <FingerprintPattern aria-hidden />
            Use Touch ID
          </Button>
        )}
        <AlertDialogCancel size="sm" type="button">
          Cancel
        </AlertDialogCancel>
        <Button type="submit" size="sm" disabled={checking || value === ""}>
          {prompt.confirmLabel}
        </Button>
      </AlertDialogFooter>
    </form>
  );
}

/**
 * The safe-mode dialog: Alert Mode's "Do you want to send these queries to the server?" (Send /
 * Commit / Continue, ↩ confirms, ⎋ cancels) or Safe Mode's password prompt, with the connection,
 * its tag and level, and the statements about to be sent.
 */
export function SafetyDialog({ prompt }: { prompt: SafetyPrompt | null }) {
  // Keep showing the last prompt while the dialog animates out.
  const [last, setLast] = useState(prompt);
  if (prompt && prompt !== last) setLast(prompt);
  const shown = prompt ?? last;
  const contentRef = useRef<HTMLDivElement>(null);
  const touchIdPref = usePrefs((p) => isMac && p.safeModeTouchId);
  const [nativeFailedFor, setNativeFailedFor] = useState<number | null>(null);
  const native = supportsNativePromptWindows() && nativeFailedFor !== prompt?.id;
  const editorFocus = useRef<{ restore: () => boolean; lockCount: number; usedInline: boolean }>(
    null,
  );

  useLayoutEffect(() => {
    const capture = () => {
      const focused = document.activeElement;
      const { lockCount } = useLockStore.getState();
      const previous = editorFocus.current;
      // A quick reopen can happen while the previous inline dialog still owns focus.
      if (
        previous?.usedInline &&
        previous.lockCount === lockCount &&
        (focused === document.body || contentRef.current?.contains(focused))
      )
        return;
      const restore = captureEditorFocus();
      editorFocus.current = restore ? { restore, lockCount, usedInline: false } : null;
    };
    if (useSafetyPromptStore.getState().queue.length) capture();
    return useSafetyPromptStore.subscribe(({ queue }, previous) => {
      // Capture before either transport can take focus, once for the whole queue.
      if (queue.length && !previous.queue.length) capture();
    });
  }, []);

  const restoreInlineFocus = useCallback(() => {
    const focus = editorFocus.current;
    if (!focus?.usedInline || useSafetyPromptStore.getState().queue.length) return;
    editorFocus.current = null;
    const lock = useLockStore.getState();
    if (lock.status === "unlocked" && lock.lockCount === focus.lockCount) focus.restore();
  }, []);

  useEffect(() => {
    if (!prompt) return;
    if (!native) {
      if (editorFocus.current) editorFocus.current.usedInline = true;
      return;
    }
    let active = true;
    const controller = new AbortController();
    const request = prompt;
    const passwordPrompt = request.kind === "password";
    const byName = passwordPrompt && request.secret === "name";
    const noun = byName
      ? "connection name"
      : passwordPrompt && request.secret === "passcode"
        ? "passcode"
        : "password";
    const label = byName ? "Connection name" : noun === "passcode" ? "Passcode" : "Password";
    let touchIdUnavailable = false;
    let checking = false;
    let ownerApproved = false;
    let latestSecret = "";
    let errorMessage: string | null = null;
    let session: NativePromptSession | undefined;
    const current = () => active && useSafetyPromptStore.getState().queue[0]?.id === request.id;
    const finish = (approved: boolean) => {
      if (!current()) return;
      active = false;
      answerSafetyPrompt(request.id, approved);
      controller.abort();
    };

    const connection = [
      `${request.target.name}${request.target.database ? ` : ${request.target.database}` : ""}`,
      request.target.tag,
      safeModeText(request.target.level),
    ]
      .filter(Boolean)
      .join(" · ");
    const listed = request.statements.slice(0, MAX_LISTED_STATEMENTS).map(shorten).join("\n\n");
    const more =
      request.statements.length - Math.min(request.statements.length, MAX_LISTED_STATEMENTS);
    const makeSpec = (): NativePromptSpec => ({
      title: request.title,
      message: [
        connection,
        request.description,
        listed ? `Queries:\n${listed}${more > 0 ? `\n\n+${more} more` : ""}` : null,
        errorMessage,
      ]
        .filter(Boolean)
        .join("\n\n"),
      width: 700,
      height: Math.min(720, 390 + Math.min(request.statements.length, MAX_LISTED_STATEMENTS) * 25),
      defaultButtonId: "confirm",
      fields: passwordPrompt
        ? [
            {
              id: "secret",
              label,
              type: byName ? "text" : "password",
              placeholder: byName ? request.target.name : undefined,
              required: true,
            },
          ]
        : undefined,
      buttons: [
        { id: "cancel", label: "Cancel", variant: "outline" as const },
        ...(passwordPrompt && touchIdPref && !touchIdUnavailable
          ? [
              {
                id: "touch-id",
                label: "Use Touch ID",
                variant: "outline" as const,
                disabled: checking,
                stayOpen: true,
              },
            ]
          : []),
        // Keep Cancel available until the owner has checked the credential.
        {
          id: "confirm",
          label: request.confirmLabel,
          stayOpen: passwordPrompt,
          disabled: checking,
        },
      ],
    });

    const verify = async (buttonId: string, values: Record<string, NativePromptFieldValue>) => {
      if (!current() || !passwordPrompt || checking) return;
      const touchId = buttonId === "touch-id" && touchIdPref && !touchIdUnavailable;
      if (!touchId && buttonId !== "confirm") return;
      const submitted = typeof values.secret === "string" ? values.secret : "";
      if (!touchId) latestSecret = submitted;
      checking = true;
      errorMessage = null;
      session?.update(makeSpec());
      let approved = false;
      try {
        if (touchId) {
          const auth = await authenticateOwner(touchIdReason(request));
          approved = auth === "ok";
          if (auth === "unavailable") {
            touchIdUnavailable = true;
            errorMessage = `Touch ID is not available. Type the ${noun}.`;
          }
        } else {
          if (byName) {
            approved = submitted.trim() !== "" && submitted.trim() === request.target.name.trim();
            if (!approved) errorMessage = "That is not the name of this connection.";
          } else {
            approved = await ipc.safety.verifyPassword(request.target.profileId, submitted);
            if (!approved) errorMessage = `Wrong ${noun}. Try again.`;
          }
        }
      } catch (error) {
        errorMessage = `Could not check the ${noun}: ${toIpcError(error).message}`;
      }
      if (!current()) return;
      if (!touchId && latestSecret !== submitted) {
        approved = false;
        errorMessage = null;
      }
      if (approved) {
        if (!session?.complete) {
          finish(false);
          return;
        }
        // Close as an answered prompt so the transport can restore the owner's focus first.
        ownerApproved = true;
        session.complete({ buttonId: "confirm", values: {} });
        return;
      }
      checking = false;
      session?.update(makeSpec());
    };

    void openNativePrompt(makeSpec(), controller.signal, {
      onSession: (next) => (session = next),
      onValuesChange: ({ secret }) => {
        if (!current() || typeof secret !== "string" || latestSecret === secret) return;
        latestSecret = secret;
        if (errorMessage && !checking) {
          errorMessage = null;
          session?.update(makeSpec());
        }
      },
      onAction: (buttonId, values) => void verify(buttonId, values),
    })
      .then((result) => {
        if (!current()) return;
        finish(result?.buttonId === "confirm" && (!passwordPrompt || ownerApproved));
        // A previous inline prompt may have handed focus over to this native prompt.
        restoreInlineFocus();
      })
      .catch((error: unknown) => {
        console.warn("[safety] native prompt window unavailable", error);
        if (!current()) return;
        active = false;
        setNativeFailedFor(request.id);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [prompt, native, restoreInlineFocus, touchIdPref]);

  // Only a fresh, plain ↩ confirms: not the auto-repeat of the ↩ / ⌘↩ that ran the query and
  // opened this dialog, which would otherwise "click" the focused Send button.
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Enter") return;
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // ↩ sends from anywhere in the alert (the statement list, the dialog itself); a focused
    // button keeps its own ↩ (Cancel cancels).
    if (prompt?.kind !== "alert" || e.key !== "Enter" || e.nativeEvent.isComposing) return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    answerSafetyPrompt(prompt.id, true);
  };

  if (native) return null;
  return (
    <AlertDialog
      open={prompt !== null}
      onOpenChange={(open) => {
        if (!open && prompt) answerSafetyPrompt(prompt.id, false);
      }}
    >
      <AlertDialogContent
        ref={contentRef}
        data-slot="safety-dialog"
        onEscapeKeyDown={(e) => {
          if (e.repeat || e.isComposing) e.preventDefault();
        }}
        onKeyDownCapture={onKeyDownCapture}
        onKeyDown={onKeyDown}
        // Radix focuses Cancel; TablePlus's ↩ sends, so focus the confirming button (or the field).
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          contentRef.current?.querySelector<HTMLElement>("[data-safety-autofocus]")?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          restoreInlineFocus();
        }}
        className="grid-cols-1 data-[size=default]:sm:max-w-[34rem]"
      >
        {shown &&
          (shown.kind === "password" ? (
            <PasswordBody key={shown.id} prompt={shown} />
          ) : (
            <AlertBody key={shown.id} prompt={shown} />
          ))}
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Renders the pending safe-mode prompt (requested by `guardExecution` and level changes). Mounted
 * once from AppShell; extra instances stay inert.
 */
export function SafetyHost() {
  const owner = useSingleHost(SAFETY_HOST);
  const prompt = useSafetyPromptStore((s) => s.queue[0] ?? null);
  useEffect(
    () => () => {
      // A host mounted in the same commit takes the queue over; otherwise nobody can answer the
      // pending prompts, so they are declined (nothing is sent).
      queueMicrotask(() => {
        if (!hasSingleHost(SAFETY_HOST)) abandonSafetyPrompts();
      });
    },
    [],
  );
  if (!owner) return null;
  return <SafetyDialog prompt={prompt} />;
}
