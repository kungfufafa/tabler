import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  const popup = (over: Partial<React.ComponentProps<typeof JumpBar>> = {}) => (
    <JumpBar
      open
      columns={COLUMNS}
      hidden={["secret"]}
      rowCount={ROWS.length}
      getRow={(i) => ROWS[i]}
      visibleColumns={[0, 1]}
      {...handlers}
      {...props}
      {...over}
    />
  );
  const { rerender } = render(popup());
  return {
    handlers,
    input: screen.getByLabelText("Jump to a column, row, or value"),
    updateRows: (rows: ViewRow[]) =>
      rerender(popup({ rowCount: rows.length, getRow: (i) => rows[i] })),
  };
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

  it("announces no matches without exposing an empty results listbox", () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: "no such column or value" } });

    expect(screen.getByRole("status")).toHaveTextContent("No matches");
    expect(screen.queryByRole("listbox", { name: "Jump results" })).toBeNull();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-activedescendant");
  });

  it("keeps the keyboard-selected value when reloaded rows move it to a new position", () => {
    const { handlers, input, updateRows } = setup();
    fireEvent.change(input, { target: { value: "hello" } });
    expect(input).toHaveAttribute("role", "combobox");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input).toHaveAttribute("aria-controls");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const selected = screen.getByRole("option", { name: /Hello Moon/, selected: true });
    expect(input).toHaveAttribute("aria-activedescendant", selected.id);
    expect(input).toHaveClass("focus-visible:ring-2");
    expect(selected.tagName).toBe("DIV");

    updateRows([ROWS[2]!, ROWS[1]!]);
    expect(screen.getByRole("option", { name: /Hello Moon/, selected: true })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(handlers.onJumpCell).toHaveBeenCalledExactlyOnceWith({ r: 0, c: 1 });
  });

  it("waits for a new choice when a different value replaces the selected result", () => {
    const { handlers, input, updateRows } = setup();
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /Hello Moon/, selected: true })).toBeInTheDocument();

    updateRows([
      ROWS[0]!,
      {
        key: "4",
        cells: [
          { t: "int", v: 4 },
          { t: "text", v: "Hello Later" },
        ],
      },
    ]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(handlers.onJumpCell).not.toHaveBeenCalled();
    expect(handlers.onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /Hello World/, selected: true })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(handlers.onJumpCell).toHaveBeenCalledExactlyOnceWith({ r: 0, c: 1 });
  });

  it("keeps equal rows as separate keyboard choices when the table has no unique key", () => {
    const { handlers, input, updateRows } = setup();
    updateRows([ROWS[0]!, ROWS[0]!]);
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /Row 2/, selected: true })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(handlers.onJumpCell).toHaveBeenCalledExactlyOnceWith({ r: 1, c: 1 });
  });

  it("keeps the case of regex escapes when matching columns and values without Match Case", () => {
    const { input } = setup({ visibleColumns: [1] });
    fireEvent.keyDown(screen.getByRole("button", { name: "Jump search options" }), {
      key: "Enter",
    });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Use Regular Expression" }));
    fireEvent.keyDown(screen.getByRole("menuitemcheckbox", { name: "Use Regular Expression" }), {
      key: "Escape",
    });
    fireEvent.change(input, { target: { value: "^\\D+$" } });

    expect(screen.getByText("title", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("title: Hello World", { exact: true })).toBeInTheDocument();
  });

  it("resumes typing in the same search after Escape dismisses the search options", async () => {
    const { handlers, input } = setup();
    const user = userEvent.setup();
    await user.type(input, "Hel");
    await user.click(screen.getByRole("button", { name: "Jump search options" }));
    const matchCase = await screen.findByRole("menuitemcheckbox", { name: "Match Case" });
    await user.click(matchCase);
    expect(matchCase).toHaveAttribute("aria-checked", "true");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(matchCase).not.toBeInTheDocument());
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        "Jump to a column, row, or value",
      ),
    );
    expect(handlers.onOpenChange).not.toHaveBeenCalled();
    await user.keyboard("lo");
    expect(input).toHaveValue("Hello");
    expect(screen.getByRole("option", { name: /Hello World/, selected: true })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(handlers.onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it("Escape closes it and gives the focus back", () => {
    const { handlers, input } = setup();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false);
    expect(handlers.onClose).toHaveBeenCalled();
  });
});
