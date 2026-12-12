import { QuietStatus } from "@/components/QuietLoading";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
import { KbdHint } from "@/components/KbdHint";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import {
  AlertDialog,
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
import { Input } from "@/components/ui/input";
import { coreDialect } from "@/features/drivers/catalog";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { useDatabases } from "@/features/sidebar/useSchemaTree";
import { SqlBlock } from "@/features/structure/SqlBlock";
import { ipc, type Driver } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import {
  collationsFor,
  createDatabaseOp,
  currentDatabaseRefusal,
  defaultCollationOf,
  effectiveTemplate,
  emptyCreateForm,
  nameError,
  type CreateDatabaseForm,
} from "./databaseForm";
import { adminKeys } from "./keys";
import { ErrorLine, NativeSelect } from "./parts";
import { errorInfo, runAdminDdl, type AdminErrorInfo } from "./run";

/** "+" / New Database… of the ⌘K database list: name, encoding, collation (and PG template). */
export function CreateDatabaseDialog({
  connectionId,
  driver,
  getSignal,
  onClose,
}: {
  connectionId: string;
  driver: Driver;
  getSignal: () => AbortSignal | undefined;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const options = useQuery({
    queryKey: adminKeys.databaseOptions(connectionId),
    queryFn: () => ipc.admin.databaseOptions(connectionId),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const databases = useDatabases(connectionId);
  const [form, setForm] = useState<CreateDatabaseForm>(() => emptyCreateForm(options.data));
  const [submitted, setSubmitted] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminErrorInfo | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);

  // Options arriving after the first render preselect the default encoding.
  const encoding = form.encoding || options.data?.defaultEncoding || "";
  const current = { ...form, encoding };
  const collations = useMemo(() => collationsFor(options.data, encoding), [options.data, encoding]);
  const existing = useMemo(() => (databases.data ?? []).map((d) => d.name), [databases.data]);
  const problem = nameError(form.name, existing, "database");
  const collationProblem = (candidate: CreateDatabaseForm) =>
    candidate.collation !== "" &&
    !collationsFor(options.data, candidate.encoding).some(
      ({ name }) => name === candidate.collation,
    )
      ? "Choose a collation for this encoding"
      : null;
  const op = createDatabaseOp(driver, options.data, current);
  const template = effectiveTemplate(driver, options.data, current);
  const autoTemplate0 = driver === "postgres" && form.template === null && template !== "";
  const defaultCollation =
    driver === "mysql"
      ? defaultCollationOf(options.data, encoding)
      : options.data?.defaultCollation;

  const previewProblem = problem ?? collationProblem(current);
  const preview = useQuery({
    queryKey: ["adminPreviewDdl", connectionId, op],
    queryFn: () => ipc.admin.previewDdl(connectionId, op),
    enabled: showSql && previewProblem === null,
    staleTime: Infinity,
    retry: false,
  });
  const previewReady = preview.isSuccess && !preview.isFetching && !preview.isPlaceholderData;
  const waitingForPreview = showSql && previewProblem === null && !previewReady;

  const update = (patch: Partial<CreateDatabaseForm>) => setForm((f) => ({ ...f, ...patch }));
  const setEncoding = (next: string) => {
    // A collation of another character set no longer applies.
    const keep = collationsFor(options.data, next).some((c) => c.name === form.collation);
    update({ encoding: next, collation: keep ? form.collation : "" });
  };

  const create = async (nextForm = current, requiresPreview = showSql) => {
    const signal = getSignal();
    if (!signal || signal.aborted) return;
    setSubmitted(true);
    const nextEncoding = nextForm.encoding || options.data?.defaultEncoding || "";
    const normalized = { ...nextForm, encoding: nextEncoding };
    const nextNameProblem = nameError(normalized.name, existing, "database");
    const nextProblem = nextNameProblem ?? collationProblem(normalized);
    if (nextProblem || busy) {
      if (nextProblem) setPromptError(nextProblem);
      setPromptRetry((value) => value + 1);
      return;
    }
    const nextOp = createDatabaseOp(driver, options.data, normalized);
    if (requiresPreview) {
      const matchesPreview = hashKey([op]) === hashKey([nextOp]);
      if (!showSql || !matchesPreview || !previewReady) {
        setPromptError(null);
        if (showSql && matchesPreview && preview.isError && !preview.isFetching)
          void preview.refetch();
        setPromptRetry((value) => value + 1);
        return;
      }
    }
    setBusy(true);
    setError(null);
    setPromptError(null);
    const outcome = await runAdminDdl(qc, connectionId, nextOp, signal);
    if (outcome.status !== "done") {
      if (signal.aborted) return;
      setBusy(false);
      if (outcome.status === "failed") setError(outcome.error);
      setPromptRetry((value) => value + 1);
      return;
    }
    toast.success(`Created database ${nextOp.name}`, {
      action: {
        label: "Open",
        onClick: () => void switchDatabase(qc, connectionId, nextOp.name),
      },
    });
    onClose();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void create();
    }
  };

  const loading = options.isPending;
  return (
    <NativePromptGate
      requestId={`create-database:${connectionId}:${promptRetry}`}
      spec={{
        title: "New Database",
        message: [
          "Created on the server of this connection.",
          options.isError ? errorInfo(options.error).message : null,
          promptError ?? error?.message,
          showSql && preview.isError ? errorInfo(preview.error).message : null,
          showSql && preview.isFetching ? "Preparing SQL preview…" : null,
        ]
          .filter(Boolean)
          .join("\n\n"),
        details:
          showSql && previewProblem === null && previewReady && preview.data
            ? [{ label: "SQL preview", text: preview.data.join(";\n") }]
            : undefined,
        fields: [
          {
            id: "name",
            label: "Name",
            type: "text",
            value: form.name,
            placeholder: "new_database",
            required: true,
          },
          {
            id: "encoding",
            label: driver === "mysql" ? "Character set" : "Encoding",
            type: "select",
            value: encoding,
            options: (options.data?.encodings ?? []).map((item) => ({
              value: item.name,
              label: item.description ? `${item.name} — ${item.description}` : item.name,
            })),
          },
          {
            id: "collation",
            label: "Collation",
            type: "select",
            value: form.collation,
            options: [
              {
                value: "",
                label: defaultCollation ? `Default (${defaultCollation})` : "Default",
              },
              ...(options.data?.collations ?? []).map((item) => ({
                value: item.name,
                label: item.encoding ? `${item.name} (${item.encoding})` : item.name,
              })),
            ],
          },
          ...(driver === "postgres"
            ? [
                {
                  id: "template",
                  label: "Template",
                  type: "select" as const,
                  value: form.template ?? "__automatic__",
                  options: [
                    {
                      value: "__automatic__",
                      label: template ? `Default (automatic: ${template})` : "Default (template1)",
                    },
                    ...(options.data?.templates ?? []).map((item) => ({
                      value: item,
                      label: item,
                    })),
                  ],
                },
              ]
            : []),
          {
            id: "previewSql",
            label: "Preview SQL",
            type: "checkbox",
            value: showSql,
          },
        ],
        defaultButtonId: "create",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "create", label: "Create", disabled: loading },
        ],
        width: 620,
        height: driver === "postgres" ? 520 : 450,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "create") {
          onClose();
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : "";
        const nextEncoding =
          typeof result.values.encoding === "string" ? result.values.encoding : encoding;
        const nextCollation =
          typeof result.values.collation === "string" ? result.values.collation : "";
        const nextTemplateValue =
          typeof result.values.template === "string" ? result.values.template : "__automatic__";
        const nextForm: CreateDatabaseForm = {
          name: nextName,
          encoding: nextEncoding,
          collation: nextCollation,
          template:
            driver === "postgres" && nextTemplateValue !== "__automatic__"
              ? nextTemplateValue
              : null,
        };
        setForm(nextForm);
        const nextShowSql = result.values.previewSql === true;
        setShowSql(nextShowSql);
        void create(nextForm, nextShowSql);
      }}
    >
      <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
        <DialogContent className="sm:max-w-[34rem]" onKeyDown={onKeyDown}>
          <form
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void create();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">New Database</DialogTitle>
              <DialogDescription className="text-xs">
                Created on the server of this connection.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
              <FormField
                label="Name"
                htmlFor={`${id}-name`}
                error={submitted && problem ? problem : null}
              >
                <Input
                  id={`${id}-name`}
                  autoFocus
                  value={form.name}
                  onChange={(e) => update({ name: e.target.value })}
                  placeholder="new_database"
                  aria-invalid={submitted && problem !== null}
                  aria-describedby={submitted && problem ? `${id}-name-error` : undefined}
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  spellCheck={false}
                  autoComplete="off"
                />
              </FormField>
              <div className="grid grid-cols-2 gap-3">
                <FormField
                  label={driver === "mysql" ? "Character set" : "Encoding"}
                  htmlFor={`${id}-enc`}
                >
                  <NativeSelect
                    id={`${id}-enc`}
                    value={encoding}
                    disabled={loading}
                    onChange={(e) => setEncoding(e.target.value)}
                  >
                    {loading && <option value="" />}
                    {options.data?.encodings.map((e) => (
                      <option key={e.name} value={e.name}>
                        {e.description ? `${e.name} — ${e.description}` : e.name}
                      </option>
                    ))}
                  </NativeSelect>
                </FormField>
                <FormField label="Collation" htmlFor={`${id}-coll`}>
                  <NativeSelect
                    id={`${id}-coll`}
                    value={form.collation}
                    disabled={loading}
                    onChange={(e) => update({ collation: e.target.value })}
                  >
                    <option value="">
                      {defaultCollation ? `Default (${defaultCollation})` : "Default"}
                    </option>
                    {collations.map((c) => (
                      <option key={`${c.name}\u0000${c.encoding ?? ""}`} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </NativeSelect>
                </FormField>
              </div>
              {driver === "postgres" && (
                <FormField
                  label="Template"
                  htmlFor={`${id}-tpl`}
                  hint={
                    autoTemplate0
                      ? "template0: template1 only allows its own encoding and collation."
                      : undefined
                  }
                >
                  <NativeSelect
                    id={`${id}-tpl`}
                    value={template}
                    disabled={loading}
                    onChange={(e) => update({ template: e.target.value })}
                  >
                    <option value="">Default (template1)</option>
                    {options.data?.templates.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </NativeSelect>
                </FormField>
              )}
              {options.isError && <ErrorLine error={errorInfo(options.error)} />}
              <div className="flex items-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-expanded={showSql}
                  onClick={() => setShowSql((v) => !v)}
                >
                  <ChevronRight
                    aria-hidden
                    className={cn(
                      "transition-transform duration-150 motion-reduce:transition-none",
                      showSql && "rotate-90",
                    )}
                  />
                  Preview SQL
                </Button>
              </div>
              {showSql && (
                <div className="border-border bg-surface-2 max-h-40 min-h-10 overflow-auto rounded-md border px-3 py-2">
                  {previewProblem ? (
                    <p className="text-muted-foreground text-xs">{previewProblem}</p>
                  ) : preview.isError ? (
                    <div className="flex flex-col items-start gap-2">
                      <ErrorLine error={errorInfo(preview.error)} />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={preview.isFetching}
                        onClick={() => void preview.refetch()}
                      >
                        Retry Preview
                      </Button>
                    </div>
                  ) : previewReady && preview.data ? (
                    <SqlBlock sql={preview.data.join(";\n")} dialect={coreDialect(driver)} />
                  ) : (
                    <QuietStatus>Preparing SQL preview</QuietStatus>
                  )}
                </div>
              )}
              <ErrorLine error={error} />
            </div>
            <DialogFooter className="items-center">
              <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || waitingForPreview}>
                Create
                <KbdHint combo="Mod+Enter" />
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** ⌘K ▸ right-click ▸ Rename… (PostgreSQL). */
export function RenameDatabaseDialog({
  connectionId,
  database,
  currentDatabase,
  getSignal,
  onClose,
}: {
  connectionId: string;
  database: string;
  currentDatabase: string | null;
  getSignal: () => AbortSignal | undefined;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const databases = useDatabases(connectionId);
  const [name, setName] = useState(database);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminErrorInfo | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const isCurrent = database === currentDatabase;
  const existing = (databases.data ?? []).map((d) => d.name).filter((n) => n !== database);
  const problem =
    name.trim() === database ? "Enter a new name" : nameError(name, existing, "database");

  const submit = async (nextName = name) => {
    const signal = getSignal();
    if (!signal || signal.aborted) return;
    const nextProblem =
      nextName.trim() === database ? "Enter a new name" : nameError(nextName, existing, "database");
    if (nextProblem || busy || isCurrent) {
      if (nextProblem) setPromptError(nextProblem);
      setPromptRetry((value) => value + 1);
      return;
    }
    setBusy(true);
    setError(null);
    setPromptError(null);
    const newName = nextName.trim();
    const outcome = await runAdminDdl(
      qc,
      connectionId,
      { op: "renameDatabase", name: database, newName },
      signal,
    );
    if (outcome.status !== "done") {
      if (signal.aborted) return;
      setBusy(false);
      if (outcome.status === "failed") setError(outcome.error);
      setPromptRetry((value) => value + 1);
      return;
    }
    toast.success(`Renamed database ${database} to ${newName}`);
    onClose();
  };

  return (
    <NativePromptGate
      requestId={`rename-database:${connectionId}:${database}:${promptRetry}`}
      spec={{
        title: "Rename Database",
        message:
          (isCurrent ? currentDatabaseRefusal(database, "rename") : null) ??
          promptError ??
          error?.message ??
          "Enter the new database name.",
        fields: [
          {
            id: "name",
            label: "New name",
            type: "text",
            value: name,
            required: true,
          },
        ],
        defaultButtonId: "rename",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "rename", label: "Rename", disabled: isCurrent },
        ],
        width: 480,
        height: 260,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "rename") {
          onClose();
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : "";
        setName(nextName);
        setPromptError(null);
        void submit(nextName);
      }}
    >
      <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">Rename Database</DialogTitle>
              <DialogDescription className="font-mono text-xs">{database}</DialogDescription>
            </DialogHeader>
            {isCurrent ? (
              <ErrorLine error={currentDatabaseRefusal(database, "rename")} />
            ) : (
              <FormField label="New name" htmlFor={`${id}-name`}>
                <Input
                  id={`${id}-name`}
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onFocus={(e) => e.currentTarget.select()}
                  className="font-mono text-sm"
                  spellCheck={false}
                  autoComplete="off"
                />
              </FormField>
            )}
            <ErrorLine error={error} />
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || isCurrent || problem !== null}>
                Rename
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** ⌘K ▸ right-click ▸ Drop… / "−": confirmed by typing the database name. */
export function DropDatabaseDialog({
  connectionId,
  database,
  currentDatabase,
  getSignal,
  onClose,
}: {
  connectionId: string;
  /** Without one, the dialog lists the databases to pick from. */
  database: string | null;
  currentDatabase: string | null;
  getSignal: () => AbortSignal | undefined;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const databases = useDatabases(connectionId);
  const choices = (databases.data ?? []).map((d) => d.name).filter((n) => n !== currentDatabase);
  const [picked, setPicked] = useState<string>(database ?? "");
  const target = database ?? picked;
  const [typed, setTyped] = useState("");
  const [submitting, setSubmitting] = useState<"inline" | "native" | null>(null);
  const [error, setError] = useState<AdminErrorInfo | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const confirmRef = useRef<HTMLInputElement>(null);
  const busy = submitting !== null;
  const isCurrent = target !== "" && target === currentDatabase;
  const confirmed = target !== "" && typed === target && !isCurrent;

  const run = async (nextTarget = target, confirmation = typed, fromNative = false) => {
    const signal = getSignal();
    if (busy || !signal || signal.aborted) return;
    if (nextTarget === "" || confirmation !== nextTarget || nextTarget === currentDatabase) {
      if (fromNative) setPromptRetry((value) => value + 1);
      return;
    }
    setSubmitting(fromNative ? "native" : "inline");
    setError(null);
    const outcome = await runAdminDdl(
      qc,
      connectionId,
      { op: "dropDatabase", name: nextTarget },
      signal,
    );
    if (outcome.status !== "done") {
      if (signal.aborted) return;
      setSubmitting(null);
      if (outcome.status === "failed") setError(outcome.error);
      if (fromNative) {
        setPicked(nextTarget);
        setTyped(confirmation);
        setPromptRetry((value) => value + 1);
      }
      return;
    }
    toast.success(`Dropped database ${nextTarget}`);
    onClose();
  };

  // The native prompt closes on submit. Do not send updates while the server is answering.
  if (submitting === "native") return null;

  return (
    <NativePromptGate
      requestId={`drop-database:${connectionId}:${database ?? "choose"}:${promptRetry}`}
      spec={{
        title: target ? `Drop database “${target}”?` : "Drop database?",
        message: [
          "The database and everything in it are permanently deleted. This cannot be undone.",
          isCurrent ? currentDatabaseRefusal(target, "drop") : null,
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        fields: [
          ...(database === null
            ? [
                {
                  id: "database",
                  label: "Database",
                  type: "select" as const,
                  value: picked,
                  required: true,
                  options: choices.map((name) => ({ value: name, label: name })),
                },
              ]
            : []),
          {
            id: "confirm",
            label: `Type ${target || "the database name"} to confirm`,
            type: "text" as const,
            value: typed,
            placeholder: target || "Database name",
            required: true,
            ...(database === null ? { confirmWithFieldId: "database" } : { confirmValue: target }),
          },
        ],
        defaultButtonId: "drop",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          {
            id: "drop",
            label: "Drop",
            variant: "destructive",
            disabled: isCurrent,
          },
        ],
        width: 570,
        height: 340,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "drop") {
          onClose();
          return;
        }
        const nextTarget =
          database ?? (typeof result.values.database === "string" ? result.values.database : "");
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(nextTarget, confirmation, true);
      }}
    >
      <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-[34rem]"
          onOpenAutoFocus={(e) => {
            // Start in the confirmation field (AlertDialog focuses Cancel by default).
            if (database === null) return;
            e.preventDefault();
            confirmRef.current?.focus();
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run();
            }}
            className="grid gap-4"
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                {target ? `Drop database “${target}”?` : "Drop database?"}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                The database and everything in it are permanently deleted. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {database === null && (
              <FormField label="Database" htmlFor={`${id}-db`}>
                <NativeSelect
                  id={`${id}-db`}
                  value={picked}
                  onChange={(e) => {
                    setPicked(e.target.value);
                    setTyped("");
                  }}
                >
                  <option value="" disabled>
                    Choose a database
                  </option>
                  {choices.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </NativeSelect>
              </FormField>
            )}
            {isCurrent ? (
              <ErrorLine error={currentDatabaseRefusal(target, "drop")} />
            ) : (
              <FormField
                label={`Type ${target || "the name"} to confirm`}
                htmlFor={`${id}-confirm`}
              >
                <Input
                  id={`${id}-confirm`}
                  ref={confirmRef}
                  value={typed}
                  disabled={target === ""}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder={target}
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  spellCheck={false}
                  autoComplete="off"
                />
              </FormField>
            )}
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button type="submit" variant="destructive" size="sm" disabled={!confirmed || busy}>
                Drop
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
