import { RotateCw, TriangleAlert } from "lucide-react";
import { useRef } from "react";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { DumpBinary, DumpTool, ParsedVersion } from "@/lib/ipc";
import { InstallHelpNote } from "./InstallHelp";
import { installHelp } from "./install";
import { binaryLabel, dirname, versionWarning } from "./options";

/**
 * "Choose version": every installed binary of `tool`, with a warning when the chosen one is
 * older than the server. When none can serve the server, offer installation help and Rescan.
 */
export function VersionPicker({
  tool,
  binaries,
  selected,
  server,
  loading,
  onSelect,
  onRescan,
  disabled,
}: {
  tool: DumpTool;
  binaries: readonly DumpBinary[];
  selected: DumpBinary | null;
  server: ParsedVersion | null;
  loading: boolean;
  onSelect: (path: string) => void;
  onRescan: () => void;
  disabled?: boolean;
}) {
  const rescanButton = useRef<HTMLButtonElement>(null);
  const rescan = () => {
    if (loading || disabled) return;
    // The installation note goes away during the scan, so keep focus on the persistent control.
    rescanButton.current?.focus();
    onRescan();
  };
  const list = binaries.filter((b) => b.tool === tool);
  const help = loading ? null : installHelp(tool, binaries, server);
  // The install note says it already when every binary is too old.
  const warning = help ? null : versionWarning(selected, server);
  const id = `backup-version-${tool}`;
  return (
    <FormField
      label="Choose version"
      htmlFor={id}
      hint={
        selected ? (
          <span className="font-mono break-all" title={selected.path}>
            {selected.path}
          </span>
        ) : null
      }
    >
      <div className="flex items-center gap-1">
        <Select
          value={selected?.path ?? ""}
          onValueChange={onSelect}
          disabled={disabled || list.length === 0}
        >
          <SelectTrigger
            id={id}
            size="sm"
            className="min-w-0 flex-1 text-xs"
            aria-label="Choose version"
          >
            <SelectValue placeholder={loading ? "Looking for binaries" : `No ${tool} found`}>
              {selected ? `${binaryLabel(selected)} — ${tool}` : undefined}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {list.map((b) => (
              <SelectItem key={b.path} value={b.path} className="text-xs">
                <span className="flex min-w-0 flex-col">
                  <span>
                    {binaryLabel(b)} <span className="text-muted-foreground">— {tool}</span>
                  </span>
                  <span className="text-muted-foreground max-w-80 truncate font-mono text-xs">
                    {dirname(b.path) ?? "/"}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          ref={rescanButton}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="aria-disabled:opacity-50"
          aria-label="Rescan for binaries"
          title="Rescan for binaries"
          onClick={rescan}
          disabled={disabled}
          aria-disabled={loading || undefined}
        >
          <RotateCw />
        </Button>
      </div>
      {help && (
        <InstallHelpNote help={help} loading={loading} onRescan={rescan} disabled={disabled} />
      )}
      {warning && (
        <div role="note" className="text-warning flex items-start gap-1.5 text-xs leading-4">
          <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
          <span>{warning}</span>
        </div>
      )}
    </FormField>
  );
}
