import { useId, useState } from "react";
import { FormError } from "@/components/FormError";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { RedisNewKeyArgs } from "@/lib/ipc/bindings/RedisNewKeyArgs";
import { NEW_KEY_TYPES, newValueOf, VALUE_HINT } from "./newKey";

/**
 * New key…: its name, type, first value and TTL, as the `newKey` call takes them (refused by the
 * backend when the name is taken); `done` gets the call's arguments, or null when cancelled.
 */
export function NewKeyDialog({
  db,
  done,
}: {
  db: number;
  done: (args: RedisNewKeyArgs | null) => void;
}) {
  const uid = useId();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState("");
  const [type, setType] = useState("string");
  const [value, setValue] = useState("");
  const [ttl, setTtl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const finish = (args: RedisNewKeyArgs | null) => {
    setOpen(false);
    done(args);
  };
  const parsed = newValueOf(type, value);
  const ttlOk = ttl.trim() === "" || /^\d+$/.test(ttl.trim());
  const validationProblem =
    name === ""
      ? "A new key needs a name"
      : !parsed.ok
        ? parsed.error
        : !ttlOk
          ? "The TTL is a whole number of seconds"
          : null;
  const problem = error ?? validationProblem;
  return (
    <NativePromptGate
      requestId={`redis-new-key:${db}:${promptRetry}`}
      spec={{
        title: `New Key in db${db}`,
        message: [
          "Refused when a key of this name exists.",
          "Choose a type and enter its first value. Lists, sets, hashes, sorted sets, and streams take one item per line.",
          error,
        ]
          .filter(Boolean)
          .join("\n\n"),
        fields: [
          {
            id: "name",
            label: "Key name",
            type: "text",
            value: name,
            placeholder: "user:1",
            required: true,
          },
          {
            id: "type",
            label: "Type",
            type: "select",
            value: type,
            options: NEW_KEY_TYPES.map(([item, label]) => ({ value: item, label })),
          },
          {
            id: "value",
            label: "Value",
            type: "textarea",
            value,
            placeholder: VALUE_HINT[type] ?? "Value or content",
          },
          {
            id: "ttl",
            label: "TTL (seconds, empty means never expires)",
            type: "text",
            value: ttl,
            placeholder: "Optional",
          },
        ],
        defaultButtonId: "create",
        buttons: [
          { id: "cancel", label: "Cancel", variant: "outline" },
          { id: "create", label: "Create" },
        ],
        width: 570,
        height: 500,
      }}
      onResult={(result) => {
        if (result?.buttonId !== "create") {
          finish(null);
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : "";
        const nextType = typeof result.values.type === "string" ? result.values.type : "string";
        const nextValue = typeof result.values.value === "string" ? result.values.value : "";
        const nextTtl = typeof result.values.ttl === "string" ? result.values.ttl : "";
        setName(nextName);
        setType(nextType);
        setValue(nextValue);
        setTtl(nextTtl);
        const nextParsed = newValueOf(nextType, nextValue);
        const nextTtlOk = nextTtl.trim() === "" || /^\d+$/.test(nextTtl.trim());
        const nextProblem =
          nextName === ""
            ? "A new key needs a name"
            : !nextParsed.ok
              ? nextParsed.error
              : !nextTtlOk
                ? "The TTL is a whole number of seconds"
                : null;
        if (nextProblem) {
          setError(nextProblem);
          setPromptRetry((value) => value + 1);
          return;
        }
        if (nextParsed.ok)
          finish({
            db,
            key: { t: "text", v: nextName },
            ttl: nextTtl.trim() === "" ? null : { t: "int", v: Number(nextTtl.trim()) },
            value: nextParsed.value,
          });
      }}
    >
      <Dialog open={open} onOpenChange={(o) => !o && finish(null)}>
        <DialogContent className="sm:max-w-[34rem]">
          <DialogHeader>
            <DialogTitle className="text-sm">New Key in db{db}</DialogTitle>
            <DialogDescription className="text-xs">
              Refused when a key of this name exists.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Key name" htmlFor={`${uid}-name`}>
                <Input
                  id={`${uid}-name`}
                  placeholder="user:1"
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  spellCheck={false}
                  autoFocus
                />
              </FormField>
              <FormField label="Type" htmlFor={`${uid}-type`}>
                <Select value={type} onValueChange={setType}>
                  <SelectTrigger id={`${uid}-type`} size="sm" className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {NEW_KEY_TYPES.map(([id, label]) => (
                      <SelectItem key={id} value={id} className="text-xs">
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
            </div>
            <FormField label="Value" htmlFor={`${uid}-value`}>
              <Textarea
                id={`${uid}-value`}
                placeholder={VALUE_HINT[type]}
                className="min-h-28 rounded-md font-mono text-xs md:text-xs"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                spellCheck={false}
              />
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField
                label="TTL (seconds)"
                htmlFor={`${uid}-ttl`}
                hint="Empty: the key never expires"
              >
                <Input
                  id={`${uid}-ttl`}
                  placeholder="Optional"
                  aria-describedby={`${uid}-ttl-hint`}
                  className="h-7 rounded-md font-mono text-xs md:text-xs"
                  value={ttl}
                  onChange={(e) => setTtl(e.target.value)}
                />
              </FormField>
            </div>
            {problem && name !== "" && <FormError>{problem}</FormError>}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={problem !== null}
              onClick={() =>
                parsed.ok &&
                finish({
                  db,
                  key: { t: "text", v: name },
                  ttl: ttl.trim() === "" ? null : { t: "int", v: Number(ttl.trim()) },
                  value: parsed.value,
                })
              }
            >
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
