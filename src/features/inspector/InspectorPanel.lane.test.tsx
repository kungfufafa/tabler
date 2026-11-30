import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GridColumn } from "@/features/datagrid/types";
import type { Value } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { useUiStore } from "@/stores/ui";
import { polyfillLayout } from "./cmTestUtils";
import { InspectorPanel } from "./InspectorPanel";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

// A driver with a row view of its own (like MongoDB's document editor).
vi.mock("@/features/drivers/registry", () => ({
  useDriverUi: (driver: string | null) =>
    driver === "docdb"
      ? { Inspector: () => <div data-testid="doc-editor">document editor</div> }
      : null,
}));

const column: GridColumn = {
  id: "_id",
  name: "_id",
  kind: "text",
  dataType: "objectId",
  nullable: false,
  isPk: true,
  hasDefault: false,
  isAutoInc: false,
  editable: false,
  align: "left",
};
const value: Value = { t: "text", v: "abc" };

beforeAll(polyfillLayout);

let connections: ReturnType<typeof useConnectionsStore.getState>;
beforeEach(() => {
  connections = useConnectionsStore.getState();
  act(() =>
    useConnectionsStore.setState({
      activeId: "c1",
      byId: { c1: { info: { driver: "docdb" } } },
    } as unknown as Partial<ReturnType<typeof useConnectionsStore.getState>>),
  );
  useInspectorStore.setState({
    mode: "row",
    cell: {
      column,
      value,
      rowIndex: 0,
      source: "docs",
      row: { columns: [column], cells: [value], focused: 0, hidden: [] },
      slot: {
        connectionId: "c1",
        table: { schema: null, name: "docs" },
        columns: [],
        cells: { _id: value },
      },
    } as unknown as ReturnType<typeof useInspectorStore.getState>["cell"],
  });
});

afterEach(() => {
  useInspectorStore.setState({ cell: null, mode: "row" });
  useConnectionsStore.setState(connections, true);
});

describe("InspectorPanel with a driver's own row view", () => {
  it("shows the driver's view with the options menu, which reaches the Cell view and closes", async () => {
    act(() => useUiStore.setState({ inspectorOpen: true }));
    render(<InspectorPanel />);
    expect(screen.getByTestId("doc-editor")).toBeInTheDocument();
    // No field list to filter, so no search field; only the options button.
    expect(screen.queryByRole("searchbox", { name: "Search for field" })).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("button", { name: "Details options" }), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Close Row Details/ })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Cell View" }));
    expect(useInspectorStore.getState().mode).toBe("cell");
    expect(screen.queryByTestId("doc-editor")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Cell" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("radio", { name: "Details" }));
    expect(screen.getByTestId("doc-editor")).toBeInTheDocument();
  });
});
