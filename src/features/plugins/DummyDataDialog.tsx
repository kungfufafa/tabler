import { QuietStatus } from "@/components/QuietLoading";
import { useQueryClient } from "@tanstack/react-query";
import { Dices } from "lucide-react";
import { useId, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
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
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { useTableMeta } from "@/features/table-tab/useTableRows";
import { connectionDialect, has } from "@/lib/caps";
import { tableKey } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DUMMY_DATA, dummyInserts, MAX_DUMMY_ROWS, seededRng } from "./builtin/dummyData";
import { PluginCancelled } from "./execute";
import { createHostServices } from "./host";
import { errorText } from "./sandbox/runtime";
import { closeDummyData, usePluginsStore, type DummyDataRequest } from "./store";

/** Characters of SQL the preview shows. */
const PREVIEW_CHARS = 6_000;

function DummyDataForm({ request }: { request: DummyDataRequest }) {
  const qc = useQueryClient();
  const id = useId();
  const table = useMemo(
    () => ({ schema: request.table.schema, name: request.table.name }),
    [request.table.schema, request.table.name],
  );
  const meta = useTableMeta(request.connectionId, table);
  const info = useConnectionsStore((s) => s.byId[request.connectionId]?.info);
  const driver = info?.driver ?? null;
  // The INSERTs are a core dialect's: none for a session without one (Redshift's too) or
  // without Dummy Data.
  const dialect = info && has(info, "dummyData") ? connectionDialect(info) : null;
  const [countText, setCountText] = useState("10");
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 2 ** 31));
  const [busy, setBusy] = useState(false);
  const [promptRetry, setPromptRetry] = useState(0);
  const count = Number(countText);
  const countOk = Number.isInteger(count) && count >= 1 && count <= MAX_DUMMY_ROWS;
  const statements = useMemo(
    () =>
      meta.data && dialect && countOk
        ? dummyInserts(dialect, meta.data, count, seededRng(seed))
        : [],
    [meta.data, dialect, countOk, count, seed],
  );
  const sql = statements.join("\n");

  const run = async (nextCountText: string, nextSeed: number) => {
    const nextCount = Number(nextCountText);
    if (!Number.isInteger(nextCount) || nextCount < 1 || nextCount > MAX_DUMMY_ROWS || busy) return;
    const nextSql =
      meta.data && dialect
        ? dummyInserts(dialect, meta.data, nextCount, seededRng(nextSeed)).join("\n")
        : "";
    if (nextSql === "") return;
    setBusy(true);
    setPromptRetry((attempt) => attempt + 1);
    const host = createHostServices({
      plugin: { identifier: DUMMY_DATA.identifier, name: DUMMY_DATA.name },
      invocation: {
        source: "sidebar",
        connectionId: request.connectionId,
        driver,
        item: request.table,
        clickedRow: null,
        clickedColumn: null,
        selectedRows: [],
        editorTabId: null,
        sql: null,
      },
    });
    try {
      await host.execute(nextSql);
      toast.success(`Inserted ${nextCount} ${nextCount === 1 ? "row" : "rows"} into ${table.name}`);
      void qc.invalidateQueries({ queryKey: ["rows", request.connectionId, tableKey(table)] });
      void qc.invalidateQueries({ queryKey: ["count", request.connectionId, tableKey(table)] });
      closeDummyData();
    } catch (err) {
      if (!(err instanceof PluginCancelled))
        toast.error("Could not insert the rows", { description: errorText(err).slice(0, 500) });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(countText, seed);
  };

  const nativeSpec = {
    title: "Generate Dummy Data",
    message: `Preview the INSERT statements for ${table.name}. Generated columns and auto-increment columns keep their defaults.`,
    details: [
      {
        label: "SQL preview",
        text:
          sql.length > PREVIEW_CHARS
            ? `${sql.slice(0, PREVIEW_CHARS)}\n…`
            : sql || "Preview is not ready yet.",
        copy: sql !== "",
      },
    ],
    fields: [
      {
        id: "count",
        label: "Rows",
        type: "number" as const,
        value: countText,
        min: "1",
        max: String(MAX_DUMMY_ROWS),
        step: "1",
        required: true,
      },
      {
        id: "seed",
        label: "Random seed",
        type: "number" as const,
        value: String(seed),
        min: "0",
        max: String(2 ** 31 - 1),
        step: "1",
        required: true,
      },
    ],
    defaultButtonId: "generate",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" as const, disabled: busy },
      {
        id: "shuffle",
        label: "Shuffle",
        variant: "outline" as const,
        stayOpen: true,
        disabled: busy,
      },
      {
        id: "generate",
        label: busy
          ? "Inserting…"
          : `Insert ${countOk ? count : ""} ${count === 1 ? "Row" : "Rows"}`,
        disabled: busy || !countOk || sql === "",
      },
    ],
    width: 780,
    height: 620,
  };

  const form = (
    <form onSubmit={(e) => void submit(e)} className="flex min-h-0 flex-1 flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="text-sm">Generate Dummy Data</DialogTitle>
        <DialogDescription className="text-xs">
          Fake rows for <span className="text-foreground font-mono">{table.name}</span>, by column
          type and name. Auto-increment and generated columns keep their defaults.
        </DialogDescription>
      </DialogHeader>
      <div className="flex items-center gap-2 text-xs">
        <label htmlFor={`${id}-count`} className="text-muted-foreground font-medium">
          Rows
        </label>
        <Input
          id={`${id}-count`}
          autoFocus
          inputMode="numeric"
          value={countText}
          onChange={(e) => setCountText(e.target.value.replace(/[^\d]/g, ""))}
          className="h-7 w-24 rounded-md font-mono text-xs md:text-xs"
          aria-invalid={!countOk}
        />
        <span className="text-muted-foreground tabular-nums">
          1–{MAX_DUMMY_ROWS.toLocaleString()}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={() => setSeed(Math.floor(Math.random() * 2 ** 31))}
        >
          <Dices /> Shuffle
        </Button>
      </div>
      <div className="bg-muted/50 min-h-32 flex-1 overflow-auto rounded-md border p-2">
        {meta.isPending ? (
          <QuietStatus />
        ) : meta.isError ? (
          <p className="text-error text-xs">{errorText(meta.error)}</p>
        ) : (
          <pre className="font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
            {sql.length > PREVIEW_CHARS ? `${sql.slice(0, PREVIEW_CHARS)}\n…` : sql}
          </pre>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={closeDummyData} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy || !countOk || sql === ""}>
          Insert {countOk ? count : ""} {count === 1 ? "Row" : "Rows"}
        </Button>
      </DialogFooter>
    </form>
  );

  return (
    <NativePromptGate
      requestId={`${request.connectionId}:${request.table.schema ?? ""}.${request.table.name}:${promptRetry}`}
      spec={nativeSpec}
      onValuesChange={(values) => {
        if (typeof values.count === "string") setCountText(values.count);
        if (typeof values.seed === "string" && Number.isInteger(Number(values.seed)))
          setSeed(Number(values.seed));
      }}
      onAction={(buttonId) => {
        if (buttonId === "shuffle") setSeed(Math.floor(Math.random() * 2 ** 31));
      }}
      onResult={(result) => {
        if (result?.buttonId !== "generate") {
          closeDummyData();
          return;
        }
        const nextCountText =
          typeof result.values.count === "string" ? result.values.count : countText;
        const nextSeed = Number(result.values.seed ?? seed);
        void run(nextCountText, nextSeed);
      }}
    >
      <Dialog open onOpenChange={(open) => !open && !busy && closeDummyData()}>
        <DialogContent className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col sm:max-w-[min(48rem,calc(100%-2rem))]">
          {form}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Dummy Data ▸ Generate Dummy Data…: previews the INSERTs, then runs them (Safe Mode applies). */
export function DummyDataDialog() {
  const request = usePluginsStore((s) => s.dummy);
  return request ? (
    <DummyDataForm key={`${request.connectionId}:${request.table.name}`} request={request} />
  ) : null;
}
