import { Eye, Layers } from "lucide-react";
import type { TableKind } from "@/lib/ipc";
import { cn } from "@/lib/utils";

/**
 * The sidebar's filled 14px object icons (TablePlus for Windows): a blue grid for tables, a purple
 * tile for views. Their colours are theme tokens (`--obj-table`, `--obj-view`, …), and stay the
 * same on the open (filled) row.
 */
export function SidebarObjectIcon({ kind, className }: { kind: TableKind; className?: string }) {
  if (kind === "view" || kind === "systemView" || kind === "materializedView") {
    const Glyph = kind === "materializedView" ? Layers : Eye;
    return (
      <span
        aria-hidden
        data-slot="object-icon"
        data-kind={kind}
        className={cn("flex size-3.5 shrink-0 items-center justify-center", className)}
      >
        <span className="bg-obj-view flex size-[13px] items-center justify-center rounded-[1.5px]">
          <Glyph className="text-obj-view-glyph size-[9px]" strokeWidth={2.75} />
        </span>
      </span>
    );
  }
  // Table, partitioned and foreign tables: a header strip over a 3 × 2 grid of cells, the gaps
  // left open to the sidebar behind.
  return (
    <svg
      aria-hidden
      data-slot="object-icon"
      data-kind={kind}
      viewBox="0 0 14 14"
      className={cn("size-3.5 shrink-0", className)}
    >
      <rect className="fill-obj-table-head" x="0" y="0.5" width="14" height="3" rx="0.75" />
      {[4.5, 9.5].map((y) =>
        [0, 5, 10].map((x) => (
          <rect key={`${x}-${y}`} className="fill-obj-table" x={x} y={y} width="4" height="4" />
        )),
      )}
    </svg>
  );
}
