import { Minus, Plus } from "lucide-react";
import { useId, useState } from "react";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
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
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type {
  NativePromptField,
  NativePromptFieldValue,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/features/admin/parts";
import { cn } from "@/lib/utils";
import {
  closeGroupDialog,
  createGroup,
  editGroup,
  GROUP_KINDS,
  NAME_OPS,
  regexError,
  useGroupDialogStore,
  type GroupDialogRequest,
  type GroupKind,
  type GroupRule,
  type NameOp,
} from "./groups";

type Field = GroupRule["field"];

/** A rule being edited (every field kept, so switching Name ↔ Kind does not lose the value). */
interface RuleDraft {
  id: string;
  field: Field;
  op: NameOp;
  value: string;
  kind: GroupKind;
}

function newRule(): RuleDraft {
  return { id: crypto.randomUUID(), field: "name", op: "prefix", value: "", kind: "table" };
}

function toDraft(rule: GroupRule): RuleDraft {
  switch (rule.field) {
    case "name":
      return { ...newRule(), op: rule.op, value: rule.value };
    case "kind":
      return { ...newRule(), field: "kind", kind: rule.value };
    case "schema":
      return { ...newRule(), field: "schema", value: rule.value };
  }
}

function toRule(d: RuleDraft): GroupRule {
  switch (d.field) {
    case "name":
      return { field: "name", op: d.op, value: d.value };
    case "kind":
      return { field: "kind", value: d.kind };
    case "schema":
      return { field: "schema", value: d.value.trim() };
  }
}

/** Why the rule cannot be saved, or null. */
function ruleError(d: RuleDraft): string | null {
  if (d.field === "kind") return null;
  if (d.value.trim() === "") return "Fill in every rule";
  if (d.field === "name" && d.op === "regex") {
    const err = regexError(d.value);
    return err ? `Invalid regex: ${err}` : null;
  }
  return null;
}

function GroupForm({ request }: { request: GroupDialogRequest }) {
  const id = useId();
  const editing = request.group;
  const [name, setName] = useState(editing?.name ?? "");
  const [useRules, setUseRules] = useState(editing ? editing.rules !== null : false);
  const [rules, setRules] = useState<RuleDraft[]>(
    editing?.rules && editing.rules.length > 0 ? editing.rules.map(toDraft) : [newRule()],
  );
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const setRule = (i: number, patch: Partial<RuleDraft>) =>
    setRules((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const errorsFor = (candidateName: string, enabled: boolean, candidateRules: RuleDraft[]) => [
    ...(candidateName.trim() === "" ? ["Name is required"] : []),
    ...(enabled ? candidateRules.map(ruleError).filter((e): e is string => e !== null) : []),
  ];
  const errors = errorsFor(name, useRules, rules);
  const valid = errors.length === 0;
  const saveDraft = (candidateName: string, enabled: boolean, candidateRules: RuleDraft[]) => {
    if (errorsFor(candidateName, enabled, candidateRules).length > 0) return;
    const saved = enabled ? candidateRules.map(toRule) : null;
    if (editing) editGroup(request.scope, editing.id, candidateName, saved);
    else createGroup(request.scope, candidateName, saved, request.members ?? []);
    closeGroupDialog();
  };
  const save = () => saveDraft(name, useRules, rules);
  const fromNativeValues = (
    values: Record<string, NativePromptFieldValue>,
    currentName: string,
    currentUseRules: boolean,
    currentRules: RuleDraft[],
  ) => {
    const nextName = typeof values.name === "string" ? values.name : currentName;
    const nextUseRules = typeof values.useRules === "boolean" ? values.useRules : currentUseRules;
    const mapped = currentRules.map((rule) => {
      const field = values[`field:${rule.id}`];
      const op = values[`op:${rule.id}`];
      const value = values[`value:${rule.id}`];
      const kind = values[`kind:${rule.id}`];
      return {
        ...rule,
        field: typeof field === "string" ? (field as Field) : rule.field,
        op: typeof op === "string" ? (op as NameOp) : rule.op,
        value: typeof value === "string" ? value : rule.value,
        kind: typeof kind === "string" ? (kind as GroupKind) : rule.kind,
      };
    });
    const kept = mapped.filter((rule) => values[`remove:${rule.id}`] !== true);
    return {
      name: nextName,
      useRules: nextUseRules,
      rules: kept.length > 0 ? kept : mapped.slice(0, 1),
    };
  };
  const nativeFields: NativePromptField[] = [
    {
      id: "name",
      label: "Name",
      type: "text",
      value: name,
      placeholder: "Partitions",
    },
    { id: "useRules", label: "Use filter rules", type: "checkbox", value: useRules },
    ...(useRules
      ? rules.flatMap((rule, index) => [
          {
            id: `field:${rule.id}`,
            label: `Rule ${index + 1} field`,
            type: "select" as const,
            value: rule.field,
            options: [
              { value: "name", label: "Name" },
              { value: "kind", label: "Kind" },
              { value: "schema", label: "Schema" },
            ],
          },
          ...(rule.field === "name"
            ? [
                {
                  id: `op:${rule.id}`,
                  label: `Rule ${index + 1} operator`,
                  type: "select" as const,
                  value: rule.op,
                  options: NAME_OPS.map(([op, label]) => ({ value: op, label })),
                },
              ]
            : []),
          ...(rule.field === "kind"
            ? [
                {
                  id: `kind:${rule.id}`,
                  label: `Rule ${index + 1} kind`,
                  type: "select" as const,
                  value: rule.kind,
                  options: GROUP_KINDS.map(([kind, label]) => ({ value: kind, label })),
                },
              ]
            : [
                {
                  id: `value:${rule.id}`,
                  label: `Rule ${index + 1} ${rule.field}`,
                  type: "text" as const,
                  value: rule.value,
                  placeholder:
                    rule.field === "schema" ? "public" : rule.op === "regex" ? "^log_\\d+$" : "",
                },
              ]),
          ...(rules.length > 1
            ? [
                {
                  id: `remove:${rule.id}`,
                  label: `Remove rule ${index + 1}`,
                  type: "checkbox" as const,
                  value: false,
                },
              ]
            : []),
        ])
      : []),
  ];
  const nativeSpec: NativePromptSpec = {
    title: editing ? "Edit Group" : "New Group",
    message: [
      "Groups appear above Tables; their items leave the other sections.",
      useRules
        ? "Items matching all rules are listed in the group."
        : "Drag tables, views or functions onto the group.",
      errors[0] ?? null,
    ]
      .filter(Boolean)
      .join("\n\n"),
    fields: nativeFields,
    defaultButtonId: "save",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" },
      {
        id: "add-rule",
        label: "Add Rule",
        variant: "outline",
        disabled: !useRules,
        stayOpen: true,
      },
      { id: "save", label: editing ? "Save" : "Create", disabled: !valid },
    ],
    width: 740,
    height: Math.min(900, Math.max(340, 300 + (useRules ? rules.length * 180 : 0))),
    minWidth: 580,
    minHeight: 320,
    resizable: true,
  };

  const form = (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <FormField label="Name" htmlFor={`${id}-name`}>
        <Input
          id={`${id}-name`}
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Partitions"
          className="h-7 rounded-md text-xs md:text-xs"
          spellCheck={false}
          autoComplete="off"
        />
      </FormField>
      <label className="flex h-7 items-center gap-2 text-xs">
        <Checkbox checked={useRules} onCheckedChange={(v) => setUseRules(v === true)} />
        Use filter rules
      </label>
      {useRules ? (
        <div className="flex flex-col gap-1.5" role="group" aria-label="Filter rules">
          <p className="text-muted-foreground text-xs leading-4">
            Items matching all of these rules are listed in the group.
          </p>
          {rules.map((r, i) => (
            <div key={i} className="grid grid-cols-[6.5rem_8rem_1fr_auto] items-center gap-1.5">
              <NativeSelect
                aria-label={`Rule ${i + 1} field`}
                value={r.field}
                onChange={(e) => setRule(i, { field: e.target.value as Field })}
              >
                <option value="name">Name</option>
                <option value="kind">Kind</option>
                <option value="schema">Schema</option>
              </NativeSelect>
              {r.field === "name" ? (
                <NativeSelect
                  aria-label={`Rule ${i + 1} operator`}
                  value={r.op}
                  onChange={(e) => setRule(i, { op: e.target.value as NameOp })}
                >
                  {NAME_OPS.map(([op, label]) => (
                    <option key={op} value={op}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <span className="text-muted-foreground px-2 text-xs">is</span>
              )}
              {r.field === "kind" ? (
                <NativeSelect
                  aria-label={`Rule ${i + 1} kind`}
                  value={r.kind}
                  onChange={(e) => setRule(i, { kind: e.target.value as GroupKind })}
                >
                  {GROUP_KINDS.map(([kind, label]) => (
                    <option key={kind} value={kind}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <Input
                  aria-label={`Rule ${i + 1} value`}
                  value={r.value}
                  onChange={(e) => setRule(i, { value: e.target.value })}
                  placeholder={
                    r.field === "schema" ? "public" : r.op === "regex" ? "^log_\\d+$" : ""
                  }
                  aria-invalid={ruleError(r) !== null && r.value !== "" ? true : undefined}
                  className={cn(
                    "h-7 rounded-md font-mono text-xs md:text-xs",
                    ruleError(r) !== null && r.value !== "" && "border-error",
                  )}
                  spellCheck={false}
                  autoComplete="off"
                />
              )}
              <div className="flex gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove rule ${i + 1}`}
                  disabled={rules.length === 1}
                  onClick={() => setRules((list) => list.filter((_, j) => j !== i))}
                >
                  <Minus />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Add a rule after rule ${i + 1}`}
                  onClick={() =>
                    setRules((list) => [...list.slice(0, i + 1), newRule(), ...list.slice(i + 1)])
                  }
                >
                  <Plus />
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground text-xs leading-4">
          Drag tables, views or functions onto the group (or use Add to Group in their menu).
        </p>
      )}
      {!valid && name !== "" && <FormError>{errors[0]}</FormError>}
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={closeGroupDialog}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!valid}>
          {editing ? "Save" : "Create"}
        </Button>
      </DialogFooter>
    </form>
  );

  return (
    <NativePromptGate
      requestId={`group-dialog:${request.scope}:${editing?.id ?? "new"}:${nativeAttempt}`}
      spec={nativeSpec}
      onValuesChange={(values) => {
        const next = fromNativeValues(values, name, useRules, rules);
        setName(next.name);
        setUseRules(next.useRules);
        setRules(next.rules);
      }}
      onAction={(buttonId) => {
        if (buttonId === "add-rule") setRules((current) => [...current, newRule()]);
      }}
      onResult={(result) => {
        if (result?.buttonId !== "save") {
          closeGroupDialog();
          return;
        }
        const next = fromNativeValues(result.values, name, useRules, rules);
        const nextErrors = errorsFor(next.name, next.useRules, next.rules);
        if (nextErrors.length > 0) {
          setName(next.name);
          setUseRules(next.useRules);
          setRules(next.rules);
          setNativeAttempt((attempt) => attempt + 1);
          return;
        }
        saveDraft(next.name, next.useRules, next.rules);
      }}
    >
      <Dialog open onOpenChange={(open) => !open && closeGroupDialog()}>
        <DialogContent className="sm:max-w-[34rem]">
          <DialogHeader>
            <DialogTitle className="text-sm">{editing ? "Edit Group" : "New Group"}</DialogTitle>
            <DialogDescription className="text-xs">
              Groups are listed above Tables; their items leave the other sections.
            </DialogDescription>
          </DialogHeader>
          {form}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** New Group… / Edit Group… of the sidebar (`openGroupDialog`). */
export function GroupDialogHost() {
  const request = useGroupDialogStore((s) => s.request);
  if (!request) return null;
  return <GroupForm key={request.group?.id ?? "new"} request={request} />;
}
