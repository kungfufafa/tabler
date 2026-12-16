import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ResultColumn } from "@/lib/ipc";
import { flushResultVersions, resultData } from "@/stores/resultData";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { ChartView } from "./ChartView";
import type { ChartKind } from "./directive";

const columns: ResultColumn[] = [
  { name: "month", dataType: "text", kind: "text", nullable: null, table: null },
  { name: "sales", dataType: "int", kind: "int", nullable: null, table: null },
];
const id = "chart-keyboard-test";

function renderChart(kind: ChartKind, empty = false) {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 500,
    height: 300,
  } as DOMRect);
  resultData.setColumns(id, columns);
  if (!empty) {
    resultData.append(id, [
      [
        { t: "text", v: "January" },
        { t: "int", v: 12 },
      ],
      [
        { t: "text", v: "February" },
        { t: "int", v: 8 },
      ],
    ]);
  }
  flushResultVersions();
  return render(
    <TooltipProvider>
      <ChartView
        resultId={id}
        columns={columns}
        directive={{ kind, x: "month", y: ["sales"] }}
        done
      />
    </TooltipProvider>,
  );
}

afterEach(() => {
  act(() => resultData.drop(id));
  resetPrefsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("chart keyboard navigation", () => {
  it.each(["bar", "line", "pie"] as const)("announces the selected %s value", (kind) => {
    renderChart(kind);
    const chart = screen.getByRole("group");
    expect(chart).toHaveAttribute("tabindex", "0");
    expect(chart).toHaveAccessibleDescription(/arrow keys/i);
    fireEvent.keyDown(chart, { key: "Home" });
    expect(screen.getByRole("status")).toHaveTextContent(/January.*sales: 12/i);
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(screen.getByRole("status")).toHaveTextContent(/February.*sales: 8/i);
    fireEvent.keyDown(chart, { key: "Escape" });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("does not add an empty chart to the tab order", () => {
    renderChart("bar", true);
    expect(screen.getByRole("group")).not.toHaveAttribute("tabindex");
  });

  it("updates chart actions and keyboard help when the UI language changes", () => {
    renderChart("bar");
    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(screen.getByRole("button", { name: "Salin sebagai SVG" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Ekspor PNG…" })).toBeVisible();
    expect(screen.getByRole("group")).toHaveAccessibleDescription(/tombol panah/i);
  });
});
