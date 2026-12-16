import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useUiText } from "@/lib/i18n/messages";
import { CSV_DECIMALS, decimalProblem, isCustomDecimal } from "./options";

/**
 * The decimal separator: `.`, `,` or "Other…" with a one-character field (TablePlus's custom
 * decimal delimiter). Used by the export dialog and Settings ▸ General ▸ CSV default options.
 *
 * `commitInvalid`: the export dialog takes whatever is typed (and refuses to export it, with the
 * message below the options); the settings only store a character the export accepts and say why
 * they did not.
 */
export function DecimalChoice({
  id,
  value,
  onChange,
  delimiter,
  commitInvalid = false,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  delimiter: string;
  commitInvalid?: boolean;
}) {
  const t = useUiText();
  const [other, setOther] = useState(() => isCustomDecimal(value));
  // What is typed in the field (a character the settings refuse stays here, not in `value`).
  const [text, setText] = useState(() => (isCustomDecimal(value) ? value : ""));
  const problem = other ? decimalProblem(text, delimiter) : null;
  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex items-center gap-2">
        <Select
          value={other ? "other" : value}
          onValueChange={(next) => {
            if (next === "other") {
              setOther(true);
              // The field starts empty: choosing "Other…" is not a choice of a character yet.
              if (commitInvalid && !isCustomDecimal(value)) {
                setText("");
                onChange("");
              }
              return;
            }
            setOther(false);
            onChange(next);
          }}
        >
          <SelectTrigger id={id} size="sm" aria-label={t("Decimal")} className="w-32 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CSV_DECIMALS.map((decimal) => (
              <SelectItem
                key={decimal.value}
                value={decimal.value}
                title={t(decimal.title)}
                className="text-xs"
              >
                {t(decimal.label)}
              </SelectItem>
            ))}
            <SelectItem value="other" title={t("Another single character")} className="text-xs">
              {t("Other…")}
            </SelectItem>
          </SelectContent>
        </Select>
        {other && (
          <Input
            aria-label={t("Custom decimal separator")}
            aria-invalid={problem !== null}
            value={text}
            maxLength={1}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              const next = e.target.value;
              setText(next);
              if (commitInvalid || decimalProblem(next, delimiter) === null) onChange(next);
            }}
            className="h-7 w-12 rounded-md text-center font-mono text-xs md:text-xs"
          />
        )}
      </div>
      {problem && !commitInvalid && (
        <span role="status" className="text-warning text-xs leading-4">
          {t(problem)}
        </span>
      )}
    </div>
  );
}
