import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
import { TypedConfirmField } from "@/components/TypedConfirmField";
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
import { useSchemas } from "@/features/sidebar/useSchemaTree";
import { ipc } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { nameError } from "./databaseForm";
import { adminKeys } from "./keys";
import { ErrorLine, NativeSelect } from "./parts";
import { runAdminDdl, type AdminErrorInfo } from "./run";

/** New Schema… (PostgreSQL): name and an optional owner (`AUTHORIZATION`). */
export function CreateSchemaDialog({
  connectionId,
  currentUser,
  onClose,
}: {
  connectionId: string;
  currentUser: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const schemas = useSchemas(connectionId);
  // Owner suggestions; a user without access to the role list simply gets none.
  const roles = useQuery({
    queryKey: adminKeys.userList(connectionId, true),
    queryFn: () => ipc.admin.users(connectionId, true),
    staleTime: 60_000,
    retry: false,
  });
  const [name, setName] = useState("");
  const [owner, setOwner] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminErrorInfo | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const problem = nameError(
    name,
    (schemas.data ?? []).map((s) => s.name),
    "schema",
  );

  const submit = async (nextName = name, nextOwner = owner) => {
    setSubmitted(true);
    const nextProblem = nameError(
      nextName,
      (schemas.data ?? []).map((schema) => schema.name),
      "schema",
    );
    if (nextProblem || busy) {
      if (nextProblem) setPromptError(nextProblem);
      setPromptRetry((value) => value + 1);
      return;
    }
    setBusy(true);
    setError(null);
    setPromptError(null);
    const schema = nextName.trim();
    const outcome = await runAdminDdl(qc, connectionId, {
      op: "createSchema",
      name: schema,
      owner: nextOwner.trim() === "" ? null : nextOwner.trim(),
    });
    setBusy(false);
    if (outcome.status === "cancelled") {
      setPromptRetry((value) => value + 1);
      return;
    }
    if (outcome.status === "failed") {
      setError(outcome.error);
      setPromptRetry((value) => value + 1);
      return;
    }
    toast.success(`Created schema ${schema}`, {
      action: {
        label: "Show",
        onClick: () => useConnectionsStore.getState().setCurrentSchema(connectionId, schema),
      },
    });
    onClose();
  };

  return (
    <NativePromptGate
      requestId={`create-schema:${connectionId}:${promptRetry}`}
      spec={{
        title: "New Schema",
        message:
          promptError ?? error?.message ?? "Created in the database this connection is using.",
        fields: [
          {
            id: "name",
            label: "Name",
            type: "text",
            value: name,
            placeholder: "new_schema",
            required: true,
          },
          {
            id: "owner",
            label: "Owner (optional)",
            type: "text",
            value: owner,
            placeholder: currentUser ? `e.g. ${currentUser}` : "Optional",
          },
        ],
        defaultButtonId: "create",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "create", label: "Create" },
        ],
        width: 500,
        height: 300,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "create") {
          onClose();
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : "";
        const nextOwner = typeof result.values.owner === "string" ? result.values.owner : "";
        setName(nextName);
        setOwner(nextOwner);
        setPromptError(null);
        void submit(nextName, nextOwner);
      }}
    >
      <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
        <DialogContent className="sm:max-w-[34rem]">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">New Schema</DialogTitle>
              <DialogDescription className="text-xs">
                Created in the database this connection is using.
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
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="new_schema"
                  aria-invalid={submitted && problem !== null}
                  aria-describedby={submitted && problem ? `${id}-name-error` : undefined}
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  spellCheck={false}
                  autoComplete="off"
                />
              </FormField>
              <FormField label="Owner" htmlFor={`${id}-owner`}>
                <Input
                  id={`${id}-owner`}
                  value={owner}
                  list={`${id}-roles`}
                  onChange={(e) => setOwner(e.target.value)}
                  placeholder={currentUser ? `Optional, e.g. ${currentUser}` : "Optional"}
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  spellCheck={false}
                  autoComplete="off"
                />
                <datalist id={`${id}-roles`}>
                  {(roles.data ?? []).map((r) => (
                    <option key={r.name} value={r.name} />
                  ))}
                </datalist>
              </FormField>
              <ErrorLine error={error} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                Create
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Drop Schema… (PostgreSQL), with CASCADE. Without a schema, the dialog asks which. */
export function DropSchemaDialog({
  connectionId,
  schema,
  onClose,
}: {
  connectionId: string;
  schema: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = useId();
  const schemas = useSchemas(connectionId);
  const [picked, setPicked] = useState(schema ?? "");
  const [cascade, setCascade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminErrorInfo | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const target = schema ?? picked;
  const [typed, setTyped] = useState("");
  const confirmRef = useRef<HTMLInputElement>(null);
  const confirmed = target !== "" && typed === target;

  const run = async (nextTarget = target, confirmation = typed, nextCascade = cascade) => {
    if (nextTarget === "" || confirmation !== nextTarget || busy) return;
    setBusy(true);
    setError(null);
    const outcome = await runAdminDdl(qc, connectionId, {
      op: "dropSchema",
      name: nextTarget,
      cascade: nextCascade,
    });
    setBusy(false);
    if (outcome.status === "cancelled") {
      setPromptRetry((value) => value + 1);
      return;
    }
    if (outcome.status === "failed") return setError(outcome.error);
    toast.success(`Dropped schema ${nextTarget}`);
    onClose();
  };

  return (
    <NativePromptGate
      requestId={`drop-schema:${connectionId}:${schema ?? "choose"}:${promptRetry}`}
      spec={{
        title: target ? `Drop schema “${target}”?` : "Drop schema?",
        message: [
          "Only an empty schema can be dropped without CASCADE. With CASCADE, the schema and its dependent objects are permanently deleted. This cannot be undone.",
          error?.message,
        ]
          .filter(Boolean)
          .join("\n\n"),
        fields: [
          ...(schema === null
            ? [
                {
                  id: "schema",
                  label: "Schema",
                  type: "select" as const,
                  value: picked,
                  required: true,
                  options: (schemas.data ?? []).map((item) => ({
                    value: item.name,
                    label: item.name,
                  })),
                },
              ]
            : []),
          {
            id: "confirm",
            label: `Type ${target || "the schema name"} to confirm`,
            type: "text" as const,
            placeholder: target || "Schema name",
            required: true,
            ...(schema === null ? { confirmWithFieldId: "schema" } : { confirmValue: target }),
          },
          {
            id: "cascade",
            label: "CASCADE (also drop every object in the schema)",
            type: "checkbox" as const,
            value: cascade,
          },
        ],
        defaultButtonId: "drop",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "drop", label: "Drop", variant: "destructive" },
        ],
        width: 560,
        height: 410,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "drop") {
          onClose();
          return;
        }
        const nextTarget =
          schema ?? (typeof result.values.schema === "string" ? result.values.schema : "");
        const confirmation = typeof result.values.confirm === "string" ? result.values.confirm : "";
        void run(nextTarget, confirmation, result.values.cascade === true);
      }}
    >
      <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-md"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            if (schema !== null) confirmRef.current?.focus();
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
                {target ? `Drop schema “${target}”?` : "Drop schema?"}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                {cascade
                  ? "CASCADE: the schema and every object in it (tables, views, functions…) are permanently deleted."
                  : "Only an empty schema can be dropped without CASCADE."}{" "}
                This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {schema === null && (
              <FormField label="Schema" htmlFor={`${id}-schema`}>
                <NativeSelect
                  id={`${id}-schema`}
                  value={picked}
                  onChange={(e) => {
                    setPicked(e.target.value);
                    setTyped("");
                  }}
                >
                  <option value="" disabled>
                    Choose a schema
                  </option>
                  {(schemas.data ?? []).map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </NativeSelect>
              </FormField>
            )}
            <label className="flex h-7 items-center gap-2 text-xs">
              <Checkbox checked={cascade} onCheckedChange={(v) => setCascade(v === true)} />
              CASCADE (also drop every object in the schema)
            </label>
            <TypedConfirmField
              id={`${id}-confirm`}
              ref={confirmRef}
              expected={target || "the schema name"}
              value={typed}
              onChange={setTyped}
            />
            <ErrorLine error={error} />
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                Cancel
              </AlertDialogCancel>
              <Button
                type="submit"
                variant="destructive"
                size="sm"
                className={cascade ? "ring-destructive/40 ring-2" : undefined}
                disabled={busy || !confirmed}
              >
                {cascade ? "Drop Cascade" : "Drop"}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
