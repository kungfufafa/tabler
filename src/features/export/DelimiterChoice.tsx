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
import { CSV_DELIMITERS, delimiterProblem, isCustomDelimiter } from "./options";

/** TablePlus's CSV delimiter presets with a one-character custom choice. */
export function DelimiterChoice({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useUiText();
  const [other, setOther] = useState(() => isCustomDelimiter(value));
  const [text, setText] = useState(() => (isCustomDelimiter(value) ? value : ""));
  const problem = other ? delimiterProblem(text) : null;

  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex items-center gap-2">
        <Select
          value={other ? "other" : value}
          onValueChange={(next) => {
            if (next === "other") {
              setOther(true);
              if (!isCustomDelimiter(value)) {
                setText("");
                onChange("");
              }
              return;
            }
            setOther(false);
            onChange(next);
          }}
        >
          <SelectTrigger id={id} size="sm" aria-label={t("Delimiter")} className="w-32 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CSV_DELIMITERS.map((d) => (
              <SelectItem key={d.value} value={d.value} title={t(d.title)} className="text-xs">
                {t(d.label)}
              </SelectItem>
            ))}
            <SelectItem value="other" title={t("Another single character")} className="text-xs">
              {t("Custom…")}
            </SelectItem>
          </SelectContent>
        </Select>
        {other && (
          <Input
            aria-label={t("Custom CSV delimiter")}
            aria-invalid={problem !== null}
            value={text}
            maxLength={1}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              const next = e.target.value;
              setText(next);
              onChange(next);
            }}
            className="h-7 w-12 rounded-md text-center font-mono text-xs md:text-xs"
          />
        )}
      </div>
      {problem && (
        <span role="status" className="text-warning text-xs leading-4">
          {t(problem)}
        </span>
      )}
    </div>
  );
}
