import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GridColumn, ViewRow } from "@/features/datagrid/types";
import { JumpBar } from "./JumpBar";

const column = (name: string, dataType = "text"): GridColumn => ({
  id: name,
  name,
  kind: "text",
  dataType,
  nullable: true,
  isPk: false,
  hasDefault: false,
  isAutoInc: false,
  editable: true,
  align: "left",
});

const COLUMNS = [column("id", "integer"), column("title"), column("secret")];
const ROWS: ViewRow[] = [
  {
    key: "1",
    cells: [
      { t: "int", v: 1 },
      { t: "text", v: "Hello World" },
      { t: "text", v: "x" },
    ],
  },
  {
    key: "2",
    cells: [
      { t: "int", v: 2 },
      { t: "text", v: "Goodbye World" },
      { t: "text", v: "y" },
    ],
  },
  {
    key: "3",
    cells: [
      { t: "int", v: 3 },
      { t: "text", v: "Hello Moon" },
      { t: "text", v: "z" },
    ],
  },
];

function setup(props: Partial<React.ComponentProps<typeof JumpBar>> = {}) {
  const handlers = {
    onOpenChange: vi.fn(),
    onSelectColumn: vi.fn(),
    onJumpCell: vi.fn(),
    onJumpRow: vi.fn(),
    onClose: vi.fn(),
  };
  render(
    <JumpBar
      open
      columns={COLUMNS}
      hidden={["secret"]}
      rowCount={ROWS.length}
      getRow={(i) => ROWS[i]}
      visibleColumns={[0, 1]}
      {...handlers}
      {...props}
    />,
  );
  return { handlers, input: screen.getByLabelText("Jump to a column, row, or value") };
}

describe("JumpBar", () => {
  it("renders nothing while closed", () => {
    const { container } = render(
      <JumpBar
        open={false}
        onOpenChange={vi.fn()}
        columns={COLUMNS}
        hidden={[]}
        rowCount={0}
        getRow={() => undefined}
        visibleColumns={[0]}
        onSelectColumn={vi.fn()}
        onJumpCell={vi.fn()}
        onJumpRow={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("finds columns by name, hidden ones included, and selects the column on Enter", () => {
    const { handlers, input } = setup();
    fireEvent.change(input, { target: { value: "secret" } });
    expect(screen.getByText("Hidden")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(handlers.onSelectColumn).toHaveBeenCalledWith("secret");
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false);
    expect(handlers.onClose).toHaveBeenCalled();
  });

  it("offers the row of a typed number", () => {
    const { handlers, input } = setup();
    fireEvent.change(input, { target: { value: "2" } });
    fireEvent.click(screen.getByText("Go to row 2"));
    expect(handlers.onJumpRow).toHaveBeenCalledWith(2, "page");
  });

  it("offers a row beyond the loaded page only when the whole table can be jumped", () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: "9" } });
    expect(screen.queryByText("Go to row 9")).not.toBeInTheDocument();
  });

  it("offers the table row on an offset page too", () => {
    const { handlers, input } = setup({
      rowOffset: 100,
      totalRows: 500,
      canJumpWholeTable: true,
    });
    fireEvent.change(input, { target: { value: "2" } });
    expect(screen.getByText("Go to row 2 on this page")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Go to row 2 in table"));
    expect(handlers.onJumpRow).toHaveBeenCalledWith(2, "table");
  });

  it("finds values in the shown columns only, every word having to occur in the row", () => {
    const { handlers, input } = setup();
    fireEvent.change(input, { target: { value: "hello" } });
    expect(screen.getByText("Row 1")).toBeInTheDocument();
    expect(screen.getByText("Row 3")).toBeInTheDocument();
    expect(screen.queryByText("Row 2")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "hello moon" } });
    expect(screen.queryByText("Row 1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Row 3"));
    expect(handlers.onJumpCell).toHaveBeenCalledWith({ r: 2, c: 1 });
  });

  it("does not search hidden columns for values", () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: "z" } });
    expect(screen.queryByText("Row 3")).not.toBeInTheDocument();
  });

  it("Escape closes it and gives the focus back", () => {
    const { handlers, input } = setup();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false);
    expect(handlers.onClose).toHaveBeenCalled();
  });
});
