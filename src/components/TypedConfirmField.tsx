import { forwardRef } from "react";
import { FormField } from "@/components/FormField";
import { Input } from "@/components/ui/input";

/** "Type NAME to confirm" field for destructive dialogs; the caller disables its button until `value === expected`. */
export const TypedConfirmField = forwardRef<
  HTMLInputElement,
  { id: string; expected: string; value: string; onChange: (v: string) => void }
>(function TypedConfirmField({ id, expected, value, onChange }, ref) {
  return (
    <FormField label={`Type ${expected} to confirm`} htmlFor={id}>
      <Input
        id={id}
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={expected}
        className="h-7 rounded-md font-mono text-xs md:text-xs"
        spellCheck={false}
        autoComplete="off"
      />
    </FormField>
  );
});
