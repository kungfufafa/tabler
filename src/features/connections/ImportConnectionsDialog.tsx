import { useQueryClient } from "@tanstack/react-query";
import { Info, KeyRound, Lock, ShieldCheck, SquareTerminal, TriangleAlert } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import type { NativePromptFieldValue, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import { DESCRIPTORS, kindOf } from "@/features/drivers/catalog";
import { effectiveLevel, safeModeText } from "@/features/safety/levels";
import {
  ipc,
  toIpcError,
  type ConnectionProfile,
  type ConnectionsFilePreview,
  type ConnectionsFileSource,
  type SkippedConnection,
} from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { DriverBadge, GroupBreadcrumb, TagPill } from "./badges";
import { groupKeys } from "./groups";
import { connectionDetail } from "./schema";
import { profileKeys } from "./useConnections";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function importedStartup(profile: ConnectionProfile) {
  const commands = profile.options.startupSql?.trim();
  if (!commands) return null;
  const { startup, language } = DESCRIPTORS[profile.driver];
  if (startup === "none")
    return {
      commands,
      active: false,
      label: "Stored startup commands",
      message: "Stored startup commands are inactive for this driver",
    };
  if (startup === "commands")
    return {
      commands,
      active: true,
      label: "Startup commands",
      message: "Runs startup commands on connect",
    };
  const syntax = language === "cql" ? "CQL" : "SQL";
  return {
    commands,
    active: true,
    label: `Startup ${syntax}`,
    message: `Runs startup ${syntax} on connect`,
  };
}

/**
 * Shows imported execution settings and lets users review the full startup commands.
 */
function ImportedBehaviour({ profile }: { profile: ConnectionProfile }) {
  const { options } = profile;
  const startup = importedStartup(profile);
  const StartupIcon = startup?.active ? TriangleAlert : Info;
  return (
    <>
      <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span className="inline-flex items-center gap-1">
          <ShieldCheck className="size-3" aria-hidden />
          {safeModeText(effectiveLevel(options.safeMode))}
        </span>
        {options.readOnly && (
          <span className="inline-flex items-center gap-1">
            <Lock className="size-3" aria-hidden />
            Read-only
          </span>
        )}
        {startup && (
          <span
            className={cn(
              "inline-flex items-center gap-1 font-medium",
              startup.active && "text-warning",
            )}
          >
            <StartupIcon className="size-3" aria-hidden />
            {startup.message}
          </span>
        )}
      </div>
      {startup && (
        <pre
          aria-label={`${startup.label} of ${profile.name}`}
          className={cn(
            "mt-1 max-h-24 overflow-auto rounded-md border px-1.5 py-1 font-mono text-xs whitespace-pre-wrap",
            startup.active ? "border-warning/40 bg-warning/10" : "border-border bg-surface-2",
          )}
        >
          {startup.commands}
        </pre>
      )}
    </>
  );
}
/**
 * A connection that gets its password from a shell command ("Command Line (IAM
 * authentication)"): the command runs on every connect, so it is shown in full and comes in only
 * when the user ticks "Keep this password command" (off by default; without it the password is
 * asked on every connect).
 */
function ImportedPasswordCommand({
  profile,
  keep,
  onKeepChange,
}: {
  profile: ConnectionProfile;
  keep: boolean;
  onKeepChange: (keep: boolean) => void;
}) {
  const command = profile.options.passwordCommand?.trim() ?? "";
  if (!command) return null;
  return (
    <div
      role="group"
      aria-label={`Password command of ${profile.name}`}
      className="border-warning/40 bg-warning/10 mt-1 rounded-md border px-1.5 py-1 text-xs"
    >
      <div className="text-warning flex items-center gap-1 font-medium">
        <SquareTerminal className="size-3 shrink-0" aria-hidden />
        Runs this shell command to get its password
      </div>
      <pre className="mt-0.5 max-h-24 overflow-auto font-mono whitespace-pre-wrap">{command}</pre>
      <label className="flex h-7 items-center gap-2">
        <Checkbox checked={keep} onCheckedChange={(v) => onKeepChange(v === true)} />
        Keep this password command
      </label>
      {!keep && (
        <div className="text-muted-foreground pl-6 leading-4">
          Without it, the password is asked on every connect.
        </div>
      )}
    </div>
  );
}

/**
 * The file's connections this version cannot read: a newer Tabler wrote them (a database it does
 * not support yet, or a setting it does not know), or, in a TablePlus export, a database Tabler
 * does not support. Listed so none goes missing unnoticed; they are not imported.
 */
function SkippedConnections({
  skipped,
  source,
}: {
  skipped: SkippedConnection[];
  source: ConnectionsFileSource;
}) {
  const n = skipped.length;
  const heading =
    source === "tableplus"
      ? `${n === 1 ? "1 connection" : `${n} connections`} cannot be imported`
      : `${n === 1 ? "1 connection needs" : `${n} connections need`} a newer version of Tabler and will not be imported`;
  return (
    <div
      role="group"
      aria-label="Connections that cannot be imported"
      className="border-warning/40 bg-warning/10 rounded-md border px-2.5 py-2 text-xs"
    >
      <div className="text-warning flex items-center gap-1 font-medium">
        <TriangleAlert className="size-3 shrink-0" aria-hidden />
        {heading}
      </div>
      <ul className="mt-1 flex max-h-28 flex-col gap-0.5 overflow-y-auto">
        {skipped.map((s, i) => (
          <li key={i}>
            {s.name.trim() ? (
              <span className="font-medium">{s.name.trim()}</span>
            ) : (
              <span className="text-null italic">Unnamed connection</span>
            )}{" "}
            <span className="text-muted-foreground">{s.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

type Phase =
  | { kind: "loading" }
  | { kind: "password"; error: string | null; source: ConnectionsFileSource }
  | { kind: "preview"; preview: ConnectionsFilePreview; filePassword: string | null }
  | { kind: "failed"; message: string };

type ImportOpening = { busy: boolean };

/**
 * "Import Connections…": reads the picked file, asks for its password when it is encrypted, then
 * lists its connections (all ticked; names already in use are pointed out; each one's group path,
 * safe-mode level, Read-only, startup SQL and password command shown) and imports the ticked ones
 * as new connections. Their passwords go to the Keychain; a password command only when its "Keep
 * this password command" box is ticked; their groups (nested, with their icons) merge into the
 * saved groups by path. Connections the file holds that this version cannot read are listed
 * apart and left out.
 */
export function ImportConnectionsDialog({
  path,
  onClose,
  onImported,
}: {
  path: string | null;
  onClose: () => void;
  onImported?: (profiles: ConnectionProfile[]) => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const [opening, setOpening] = useState({ path, version: 0 });
  const active = useRef<ImportOpening | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  /** Connections (ids as in the file) whose password command the user chose to keep. */
  const [keepCommands, setKeepCommands] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  if (path !== opening.path) {
    setOpening({ path, version: opening.version + 1 });
    if (path) {
      setPhase({ kind: "loading" });
      setPassword("");
      setBusy(false);
    }
  }

  const showPreview = (preview: ConnectionsFilePreview, unlockedWith: string | null) => {
    setSelected(new Set(preview.connections.map((c) => c.profile.id)));
    setKeepCommands(new Set());
    setPassword("");
    setPhase({ kind: "preview", preview, filePassword: preview.encrypted ? unlockedWith : null });
  };

  useLayoutEffect(() => {
    if (!path) return;
    const session = { busy: false };
    active.current = session;
    ipc.profiles.inspectConnectionsFile(path, null).then(
      (preview) => {
        if (active.current !== session) return;
        if (preview.needsPassword)
          setPhase({ kind: "password", error: null, source: preview.source });
        else showPreview(preview, null);
      },
      (err: unknown) => {
        if (active.current === session)
          setPhase({ kind: "failed", message: toIpcError(err).message });
      },
    );
    return () => {
      active.current = null;
    };
  }, [path]);

  const dismiss = () => {
    active.current = null;
    onClose();
  };

  const beginAction = () => {
    const session = active.current;
    if (!session || session.busy) return null;
    session.busy = true;
    setBusy(true);
    return session;
  };

  const finishAction = (session: ImportOpening) => {
    if (active.current !== session) return;
    session.busy = false;
    setBusy(false);
  };

  const unlock = async (candidate = password) => {
    if (!path || phase.kind !== "password") return;
    const session = beginAction();
    if (!session) return;
    const { source } = phase;
    try {
      const preview = await ipc.profiles.inspectConnectionsFile(path, candidate);
      if (active.current !== session) return;
      if (preview.needsPassword)
        setPhase({ kind: "password", error: "Enter the file password", source: preview.source });
      else showPreview(preview, candidate);
    } catch (err) {
      if (active.current === session)
        setPhase({ kind: "password", error: toIpcError(err).message, source });
    } finally {
      finishAction(session);
    }
  };

  const runImport = async (
    selection: ReadonlySet<string> = selected,
    keepSelection: ReadonlySet<string> = keepCommands,
  ) => {
    if (!path || phase.kind !== "preview") return;
    const ids = phase.preview.connections
      .map((c) => c.profile.id)
      .filter((pid) => selection.has(pid));
    if (ids.length === 0) return;
    const session = beginAction();
    if (!session) return;
    const keep = ids.filter((pid) => keepSelection.has(pid));
    try {
      const imported = await ipc.profiles.importConnections(path, phase.filePassword, ids, keep);
      void qc.invalidateQueries({ queryKey: profileKeys.all });
      void qc.invalidateQueries({ queryKey: groupKeys.all });
      toast.success(`Imported ${plural(imported.length, "connection")}`, {
        description: fileName(path),
      });
      if (active.current === session) {
        onImported?.(imported);
        if (active.current === session) onClose();
      }
    } catch (err) {
      toast.error("Could not import the connections", { description: toIpcError(err).message });
    } finally {
      finishAction(session);
    }
  };

  const items = phase.kind === "preview" ? phase.preview.connections : [];
  const commandOptions = items
    .filter(({ profile }) => profile.options.passwordCommand?.trim())
    .map(({ profile }) => ({ value: profile.id, label: profile.name || "Unnamed connection" }));
  const passwordNotice = items.some((item) => item.hasPassword || item.hasSshSecrets)
    ? " Included passwords go to the system keychain."
    : "";
  const fileSource =
    phase.kind === "preview"
      ? phase.preview.source
      : phase.kind === "password"
        ? phase.source
        : null;
  const skipped = phase.kind === "preview" ? phase.preview.skipped : [];
  const allChecked = items.length > 0 && items.every((c) => selected.has(c.profile.id));
  const someChecked = items.some((c) => selected.has(c.profile.id));
  const toggleIn =
    (set: typeof setSelected) =>
    (pid: string, on: boolean): void =>
      set((s) => {
        const next = new Set(s);
        if (on) next.add(pid);
        else next.delete(pid);
        return next;
      });
  const toggle = toggleIn(setSelected);
  const toggleKeep = toggleIn(setKeepCommands);

  const nativeSpec: NativePromptSpec | null = path
    ? {
        title: "Import Connections",
        message:
          phase.kind === "loading"
            ? "Reading the connection file."
            : phase.kind === "failed"
              ? "Tabler could not read this file."
              : phase.kind === "password"
                ? phase.source === "tableplus"
                  ? "This TablePlus export is encrypted. Enter its password to preview connections."
                  : "This file is encrypted. Enter its password to preview connections."
                : busy
                  ? "Importing selected connections…"
                  : `${plural(items.length, "connection")} in ${fileSource === "tableplus" ? "a TablePlus export" : "the file"}. Choose which to import.${passwordNotice}`,
        details:
          phase.kind === "failed"
            ? [{ label: "Read error", text: phase.message, copy: true }]
            : phase.kind === "password" && phase.error
              ? [{ label: "Password error", text: phase.error }]
              : phase.kind === "preview"
                ? [
                    ...items.map((item) => {
                      const profile = item.profile;
                      const options = profile.options;
                      const startup = importedStartup(profile);
                      const behavior = [
                        safeModeText(effectiveLevel(options.safeMode)),
                        options.readOnly ? "Read-only" : null,
                        startup ? `${startup.message}:\n${startup.commands}` : null,
                        options.passwordCommand?.trim()
                          ? `Password command, only kept when its option is checked:\n${options.passwordCommand.trim()}`
                          : null,
                      ].filter((line): line is string => line !== null);
                      const notes = item.notes.map((note) => `Note: ${note}`);
                      const warnings = [
                        item.duplicateName
                          ? "A connection with this name already exists; this one will be added next to it."
                          : null,
                        ...behavior,
                        ...notes,
                      ].filter((line): line is string => line !== null);
                      return {
                        label: profile.name || "Unnamed connection",
                        text: [connectionDetail(profile), ...warnings].join("\n\n"),
                        copy: true,
                      };
                    }),
                    ...skipped.map((item) => ({
                      label: item.name || "Connection not supported",
                      text: item.reason,
                      copy: true,
                    })),
                    ...(phase.preview.groups.length > 0
                      ? [
                          {
                            label: "Groups",
                            text: phase.preview.groups.join("\n"),
                          },
                        ]
                      : []),
                  ]
                : undefined,
        searchDetailsPlaceholder:
          phase.kind === "preview" ? "Filter connection details" : undefined,
        fields:
          phase.kind === "password"
            ? [
                {
                  id: "password",
                  label: "File password",
                  type: "password",
                  value: password,
                  required: true,
                },
              ]
            : phase.kind === "preview"
              ? [
                  {
                    id: "selected",
                    label: "Connections to import",
                    type: "multiSelect",
                    value: JSON.stringify(
                      items.map((item) => item.profile.id).filter((id) => selected.has(id)),
                    ),
                    options: items.map((item) => ({
                      value: item.profile.id,
                      label: `${item.profile.name || "Unnamed connection"}${item.duplicateName ? " · existing name" : ""}`,
                    })),
                  },
                  ...(commandOptions.length > 0
                    ? [
                        {
                          id: "keepCommands",
                          label: "Keep password commands",
                          type: "multiSelect" as const,
                          value: JSON.stringify(
                            commandOptions
                              .map(({ value }) => value)
                              .filter((id) => keepCommands.has(id)),
                          ),
                          options: commandOptions,
                        },
                      ]
                    : []),
                ]
              : undefined,
        closeDisabled: busy,
        buttons:
          phase.kind === "loading"
            ? [{ id: "cancel", label: "Cancel", variant: "outline" }]
            : phase.kind === "failed"
              ? [{ id: "cancel", label: "Close" }]
              : phase.kind === "password"
                ? [
                    {
                      id: "continue",
                      label: busy ? "Reading…" : "Continue",
                      disabled: busy,
                      stayOpen: true,
                    },
                    { id: "cancel", label: "Cancel", variant: "outline" },
                  ]
                : [
                    {
                      id: "import",
                      label: busy ? "Importing…" : "Import",
                      disabled: busy || selected.size === 0,
                      stayOpen: true,
                    },
                    { id: "cancel", label: "Cancel", variant: "outline" },
                  ],
        defaultButtonId:
          phase.kind === "password" ? "continue" : phase.kind === "preview" ? "import" : "cancel",
        enterAdvances: phase.kind === "password",
        width: 760,
        height: 660,
        minWidth: 520,
        minHeight: 400,
        resizable: true,
      }
    : null;

  const handleNativeValuesChange = (values: Record<string, NativePromptFieldValue>) => {
    if (phase.kind === "password" && typeof values.password === "string")
      setPassword(values.password);
    if (phase.kind !== "preview") return;
    const allowed = new Set(items.map((item) => item.profile.id));
    const parse = (value: NativePromptFieldValue | undefined) => {
      if (typeof value !== "string") return new Set<string>();
      try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed)
          ? new Set(parsed.filter((id): id is string => typeof id === "string" && allowed.has(id)))
          : new Set<string>();
      } catch {
        return new Set<string>();
      }
    };
    if (typeof values.selected === "string") setSelected(parse(values.selected));
    if (typeof values.keepCommands === "string") setKeepCommands(parse(values.keepCommands));
  };

  const handleNativeAction = (buttonId: string, values: Record<string, NativePromptFieldValue>) => {
    if (buttonId === "continue") {
      void unlock(typeof values.password === "string" ? values.password : "");
      return;
    }
    if (buttonId !== "import" || phase.kind !== "preview") return;
    const allowed = new Set(items.map((item) => item.profile.id));
    const readIds = (value: NativePromptFieldValue | undefined) => {
      if (typeof value !== "string") return new Set<string>();
      try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed)
          ? new Set(parsed.filter((id): id is string => typeof id === "string" && allowed.has(id)))
          : new Set<string>();
      } catch {
        return new Set<string>();
      }
    };
    void runImport(readIds(values.selected), readIds(values.keepCommands));
  };

  return (
    <NativePromptGate
      requestId={path ? `import-connections:${opening.version}` : null}
      spec={nativeSpec}
      onValuesChange={handleNativeValuesChange}
      onAction={handleNativeAction}
      onResult={(result) => {
        if (result === null || result.buttonId === "cancel") dismiss();
      }}
    >
      <Dialog open={path !== null} onOpenChange={(open) => !open && dismiss()}>
        <DialogContent
          className={cn(
            "flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]",
            // The list of connections gets the room; the password and error steps stay compact.
            phase.kind === "preview" && items.length > 0 && "h-[min(34rem,calc(100dvh-4rem))]",
          )}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">Import Connections</DialogTitle>
            <DialogDescription className="truncate text-xs" title={path ?? undefined}>
              {path ? fileName(path) : null}
              {fileSource === "tableplus" && " · TablePlus export"}
            </DialogDescription>
          </DialogHeader>

          {phase.kind === "loading" && (
            <div className="py-6">
              <QuietStatus>Reading the file</QuietStatus>
            </div>
          )}

          {phase.kind === "failed" && <FormError className="py-2">{phase.message}</FormError>}

          {phase.kind === "password" && (
            <form
              id={`${id}-unlock`}
              className="flex flex-col gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                void unlock();
              }}
            >
              <label htmlFor={`${id}-password`} className="text-xs">
                {phase.source === "tableplus"
                  ? "This TablePlus export is encrypted. Enter the password you set when exporting it from TablePlus."
                  : "This file is encrypted. Enter its password."}
              </label>
              <Input
                id={`${id}-password`}
                type="password"
                aria-label="File password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={phase.error ? true : undefined}
                aria-describedby={phase.error ? `${id}-password-error` : undefined}
                autoComplete="off"
                className="font-mono text-sm"
                autoFocus
              />
              {phase.error && (
                <p
                  id={`${id}-password-error`}
                  role="alert"
                  className="text-error text-xs leading-4"
                >
                  {phase.error}
                </p>
              )}
            </form>
          )}

          {phase.kind === "preview" &&
            (items.length === 0 ? (
              skipped.length === 0 && (
                <p className="text-muted-foreground py-4 text-xs">No connections in the file</p>
              )
            ) : (
              <div className="flex min-h-0 flex-1 flex-col gap-2">
                <label className="text-muted-foreground flex h-7 items-center gap-2.5 border border-transparent px-2.5 text-xs tabular-nums">
                  <Checkbox
                    aria-label="Select all"
                    checked={allChecked ? true : someChecked ? "indeterminate" : false}
                    onCheckedChange={(v) =>
                      setSelected(v === true ? new Set(items.map((c) => c.profile.id)) : new Set())
                    }
                  />
                  {plural(selected.size, "connection")} selected
                </label>
                <ul
                  aria-label="Connections in the file"
                  className="border-border min-h-0 flex-1 overflow-y-auto rounded-md border"
                >
                  {items.map((c) => (
                    <li
                      key={c.profile.id}
                      className="border-border flex items-center gap-2.5 border-b px-2.5 py-2 last:border-b-0"
                    >
                      <Checkbox
                        aria-label={`Import ${c.profile.name}`}
                        checked={selected.has(c.profile.id)}
                        onCheckedChange={(v) => toggle(c.profile.id, v === true)}
                      />
                      <DriverBadge kind={kindOf(c.profile)} color={c.profile.color} />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-sm font-medium">{c.profile.name}</span>
                          {c.profile.options.tag && <TagPill tag={c.profile.options.tag} />}
                          {(c.hasPassword || c.hasSshSecrets) && (
                            <KeyRound
                              className="text-muted-foreground size-3 shrink-0"
                              aria-label="Includes passwords"
                              role="img"
                            />
                          )}
                        </div>
                        <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                          {c.profile.group && (
                            <GroupBreadcrumb
                              path={c.profile.group}
                              className="max-w-[55%] shrink-0"
                            />
                          )}
                          <span className="truncate font-mono">{connectionDetail(c.profile)}</span>
                        </div>
                        <ImportedBehaviour profile={c.profile} />
                        <ImportedPasswordCommand
                          profile={c.profile}
                          keep={keepCommands.has(c.profile.id)}
                          onKeepChange={(on) => toggleKeep(c.profile.id, on)}
                        />
                        {c.notes.length > 0 && (
                          <ul
                            aria-label={`Notes on ${c.profile.name}`}
                            className="text-muted-foreground mt-0.5 flex flex-col gap-0.5 text-xs"
                          >
                            {c.notes.map((note, i) => (
                              <li key={i} className="flex items-start gap-1">
                                <Info className="mt-0.5 size-3 shrink-0" aria-hidden />
                                {note}
                              </li>
                            ))}
                          </ul>
                        )}
                        {c.duplicateName && (
                          <div className="text-warning mt-0.5 text-xs">
                            A connection named “{c.profile.name}” already exists; this one is added
                            next to it.
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          {skipped.length > 0 && (
            <SkippedConnections skipped={skipped} source={fileSource ?? "tabler"} />
          )}

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={dismiss}>
              Cancel
            </Button>
            {phase.kind === "password" ? (
              <Button type="submit" size="sm" form={`${id}-unlock`} disabled={busy}>
                Continue
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => void runImport()}
                disabled={busy || phase.kind !== "preview" || selected.size === 0}
              >
                Import
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
