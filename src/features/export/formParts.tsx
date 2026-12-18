import { Copy } from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { writeClipboard } from "@/features/datagrid/clipboard";
import { Segmented } from "@/features/settings/controls";
import { useUiText } from "@/lib/i18n/messages";
import type { TableScriptFlags } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { DelimiterChoice } from "./DelimiterChoice";
import { DecimalChoice } from "./DecimalChoice";
import {
  CSV_LINE_BREAKS,
  CSV_QUOTES,
  ENCODINGS,
  csvProblem,
  decimalProblem,
  encodingApplies,
  type ExportOptions,
} from "./options";

/** Keep the footer compact while allowing full recovery reports to be copied. */
export function ExportRunError({ message }: { message: string }) {
  const t = useUiText();
  const alert = (
    <FormError clamp title={t(message)}>
      {t(message)}
    </FormError>
  );
  if (!message.includes("\n")) return alert;
  return (
    <div className="flex min-w-0 items-center gap-1">
      {alert}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t("Copy error details")}
        title={t("Copy error details")}
        onClick={() =>
          void writeClipboard(message).then(
            () => toast.success(t("Error details copied")),
            () => toast.error(t("Could not copy error details")),
          )
        }
      >
        <Copy aria-hidden />
      </Button>
    </div>
  );
}

/**
 * Label column + control column: the side-column form of `FormField` (docs/ui-conventions.md,
 * Forms), an 88px right-aligned muted label beside the control and the hint under it. `id` labels a
 * Segmented group (`${id}-label`), which `FormField` cannot, so the export keeps its own row.
 */
export function Row({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const t = useUiText();
  return (
    <div className="grid min-w-0 grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-3">
      <label
        id={`${id}-label`}
        htmlFor={id}
        className="text-muted-foreground pt-1.5 text-right text-xs leading-4"
      >
        {t(label)}
      </label>
      <div className="flex min-w-0 flex-col items-start gap-1">
        {children}
        {hint && (
          <div className="text-muted-foreground text-xs leading-4">
            {typeof hint === "string" ? t(hint) : hint}
          </div>
        )}
      </div>
    </div>
  );
}

export function Check({
  checked,
  onChange,
  disabled,
  title,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}) {
  const t = useUiText();
  return (
    <label
      title={title && t(title)}
      className={cn("flex h-7 cursor-default items-center gap-2 text-xs", disabled && "opacity-50")}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
      />
      {typeof children === "string" ? t(children) : children}
    </label>
  );
}

/**
 * "Encoding" of the text formats (CSV, JSON, SQL, HTML). `follows` is shown while the choice is
 * the one Connection ▸ View Using Encoding asked for; `onChange` tells the form the user chose.
 */
function EncodingRow({
  options,
  setOptions,
  follows,
  onChange,
}: {
  options: ExportOptions;
  setOptions: Dispatch<SetStateAction<ExportOptions>>;
  follows?: ReactNode;
  onChange?: () => void;
}) {
  const t = useUiText();
  const lossy = options.encoding === "windows1252" || options.encoding === "latin1";
  return (
    <Row
      id="export-encoding"
      label="Encoding"
      hint={
        follows || lossy ? (
          <>
            {follows && <span data-testid="export-encoding-follows">{follows}</span>}
            {follows && lossy && " · "}
            {lossy && t("Characters this encoding cannot hold are written as ?")}
          </>
        ) : undefined
      }
    >
      <Select
        value={options.encoding}
        onValueChange={(v) => {
          onChange?.();
          setOptions((o) => ({ ...o, encoding: v as ExportOptions["encoding"] }));
        }}
      >
        <SelectTrigger
          id="export-encoding"
          size="sm"
          aria-label={t("Encoding")}
          className="w-48 text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ENCODINGS.map((e) => (
            <SelectItem key={e.value} value={e.value} title={e.title} className="text-xs">
              {e.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}

/**
 * The options of the chosen format, as TablePlus labels them, and the text encoding. See
 * `FormatSpecificOptions` for the arguments.
 */
export function FormatOptions(props: {
  options: ExportOptions;
  setOptions: Dispatch<SetStateAction<ExportOptions>>;
  tableSource: boolean;
  sqlExtra?: ReactNode;
  onScriptFlagChange?: (field: keyof TableScriptFlags, value: boolean) => void;
  /** The encoding follows Connection ▸ View Using Encoding: what to say about it. */
  encodingFollows?: ReactNode;
  /** The user picked an encoding in the select. */
  onEncodingChange?: () => void;
}) {
  const { encodingFollows, onEncodingChange, ...rest } = props;
  return (
    <>
      <FormatSpecificOptions {...rest} />
      {encodingApplies(props.options.format) && (
        <EncodingRow
          options={props.options}
          setOptions={props.setOptions}
          follows={encodingFollows}
          onChange={onEncodingChange}
        />
      )}
    </>
  );
}

/**
 * The options of the chosen format. `tableSource`: the export reads whole tables, so a SQL
 * script can carry their structure. `sqlExtra` adds rows to the SQL options (the single export's
 * table name and batch size).
 */
function FormatSpecificOptions({
  options,
  setOptions,
  tableSource,
  sqlExtra,
  onScriptFlagChange,
}: {
  options: ExportOptions;
  setOptions: Dispatch<SetStateAction<ExportOptions>>;
  tableSource: boolean;
  sqlExtra?: ReactNode;
  onScriptFlagChange?: (field: keyof TableScriptFlags, value: boolean) => void;
}) {
  const t = useUiText();
  const set = <K extends "csv" | "json" | "sql" | "xlsx">(
    key: K,
    patch: Partial<ExportOptions[K]>,
  ) => setOptions((o) => ({ ...o, [key]: { ...o[key], ...patch } }));
  const setScriptFlag = (field: keyof TableScriptFlags, value: boolean) => {
    set("sql", { [field]: value });
    onScriptFlagChange?.(field, value);
  };
  const structureTitle = tableSource ? undefined : "Only table exports carry a structure";
  const decimalIssue = decimalProblem(options.csv.decimal, options.csv.delimiter);
  const spaceQuoteIssue =
    options.csv.quote === "space" && options.csv.delimiter === " " ? csvProblem(options.csv) : null;

  switch (options.format) {
    case "csv":
      return (
        <>
          <Row
            id="export-csv-options"
            label="Options"
            hint={
              options.csv.nullToEmpty
                ? "NULL and empty text both write an empty field."
                : "NULL is written as the word NULL."
            }
          >
            <div className="flex flex-col">
              <Check
                checked={options.csv.nullToEmpty}
                onChange={(nullToEmpty) => set("csv", { nullToEmpty })}
              >
                Convert NULL to EMPTY
              </Check>
              <Check
                checked={options.csv.lineBreakToSpace}
                onChange={(lineBreakToSpace) => set("csv", { lineBreakToSpace })}
              >
                Convert line break to space
              </Check>
              <Check checked={options.csv.header} onChange={(header) => set("csv", { header })}>
                Put field names in the first row
              </Check>
            </div>
          </Row>
          <Row id="export-delimiter" label="Delimiter">
            <DelimiterChoice
              id="export-delimiter"
              value={options.csv.delimiter}
              onChange={(delimiter) => set("csv", { delimiter })}
            />
          </Row>
          <Row
            id="export-quote"
            label="Quote"
            hint={
              spaceQuoteIssue ? <span className="text-warning">{spaceQuoteIssue}</span> : undefined
            }
          >
            <Select
              value={options.csv.quote}
              onValueChange={(quote) =>
                set("csv", { quote: quote as ExportOptions["csv"]["quote"] })
              }
            >
              <SelectTrigger
                id="export-quote"
                size="sm"
                aria-label={t("Quote")}
                className="w-32 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CSV_QUOTES.map((quote) => (
                  <SelectItem
                    key={quote.value}
                    value={quote.value}
                    title={t(quote.title)}
                    className="text-xs"
                  >
                    {quote.value === "double"
                      ? '"'
                      : quote.value === "single"
                        ? "'"
                        : quote.value === "space"
                          ? t("Space")
                          : t("Quote if needed")}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row id="export-line-break" label="Line break">
            <Select
              value={options.csv.lineBreak}
              onValueChange={(lineBreak) =>
                set("csv", { lineBreak: lineBreak as ExportOptions["csv"]["lineBreak"] })
              }
            >
              <SelectTrigger
                id="export-line-break"
                size="sm"
                aria-label={t("Line break")}
                className="w-32 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CSV_LINE_BREAKS.map((lineBreak) => (
                  <SelectItem
                    key={lineBreak.value}
                    value={lineBreak.value}
                    title={t(lineBreak.title)}
                    className="text-xs"
                  >
                    {t(lineBreak.label)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row
            id="export-decimal"
            label="Decimal"
            hint={
              decimalIssue ? <span className="text-warning">{t(decimalIssue)}</span> : undefined
            }
          >
            <DecimalChoice
              id="export-decimal"
              value={options.csv.decimal}
              delimiter={options.csv.delimiter}
              onChange={(decimal) => set("csv", { decimal })}
              commitInvalid
            />
          </Row>
        </>
      );
    case "json":
      return (
        <>
          <Row
            id="export-json-layout"
            label="Layout"
            hint={
              options.json.ndjson
                ? t("One JSON object per line (NDJSON)")
                : t("A single array of row objects")
            }
          >
            <Segmented<"array" | "ndjson">
              id="export-json-layout"
              value={options.json.ndjson ? "ndjson" : "array"}
              onChange={(v) => set("json", { ndjson: v === "ndjson" })}
              options={[
                { value: "array", label: t("Array") },
                { value: "ndjson", label: "NDJSON" },
              ]}
            />
          </Row>
          <Row id="export-json-options" label="Options">
            <Check
              checked={options.json.pretty && !options.json.ndjson}
              disabled={options.json.ndjson}
              onChange={(pretty) => set("json", { pretty })}
            >
              Pretty print
            </Check>
          </Row>
        </>
      );
    case "sqlInsert":
      return (
        <>
          <Row
            id="export-sql-options"
            label="Options"
            hint="Not every database feature is exported. Use File ▸ Backup… for full compatibility."
          >
            <div className="flex flex-col">
              <Check
                checked={tableSource && options.sql.dropTable}
                disabled={!tableSource}
                title={structureTitle}
                onChange={(dropTable) => setScriptFlag("dropTable", dropTable)}
              >
                Drop table if exists
              </Check>
              <Check
                checked={tableSource && options.sql.structure}
                disabled={!tableSource}
                title={structureTitle}
                onChange={(structure) => setScriptFlag("structure", structure)}
              >
                Include table structure
              </Check>
              <Check
                checked={options.sql.content}
                onChange={(content) => setScriptFlag("content", content)}
              >
                Include table content
              </Check>
              <Check checked={options.sql.gzip} onChange={(gzip) => set("sql", { gzip })}>
                Compress the file using Gzip
              </Check>
            </div>
          </Row>
          {sqlExtra}
        </>
      );
    case "xlsx":
      return (
        <Row id="export-xlsx-options" label="Options">
          <Check checked={options.xlsx.header} onChange={(header) => set("xlsx", { header })}>
            Put field names in the first row
          </Check>
        </Row>
      );
    case "html":
      return (
        <Row
          id="export-html-options"
          label="Options"
          hint="The column names head the table; NULL is shown in italics."
        >
          <span id="export-html-options" className="pt-1.5 text-xs leading-4">
            {t("An HTML table with a little inline style")}
          </span>
        </Row>
      );
  }
}
