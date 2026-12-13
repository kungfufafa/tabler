import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { tableMetaFor } from "@/lib/ipc/mock/fixtures";
import { usePrefsStore } from "@/stores/prefs";
import { TableBottomBar, type TableBottomBarProps } from "./BottomBar";

beforeAll(() => {
  // jsdom lacks these; Radix Select needs them to open and scroll to the selected item.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

const columns = tableMetaFor("postgres", "public", "users")!.columns;

function mount(props: Partial<TableBottomBarProps> = {}) {
  const all: TableBottomBarProps = {
    leading: <span>switch</span>,
    canAddRow: true,
    onAddRow: vi.fn(),
    offset: 0,
    limit: 200,
    pageRows: 200,
    count: { count: 1000, exact: true },
    countPending: false,
    durationMs: 4,
    sql: "SELECT * FROM users LIMIT 200 OFFSET 0",
    loading: false,
    onPageChange: vi.fn(),
    onCountExact: vi.fn(),
    filtersVisible: false,
    activeFilters: 0,
    onToggleFilters: vi.fn(),
    columns,
    hidden: [],
    columnsOpen: false,
    onColumnsOpenChange: vi.fn(),
    onApplyColumns: vi.fn(),
    onJumpToColumn: vi.fn(),
    onSearchReplace: vi.fn(),
    onExport: vi.fn(),
    ...props,
  };
  function Fixture({ next = {} }: { next?: Partial<TableBottomBarProps> }) {
    const [columnsOpen, setColumnsOpen] = useState(all.columnsOpen);
    return (
      <TooltipProvider>
        <TableBottomBar
          {...all}
          {...next}
          columnsOpen={next.columnsOpen ?? columnsOpen}
          onColumnsOpenChange={(open) => {
            (next.onColumnsOpenChange ?? all.onColumnsOpenChange)(open);
            setColumnsOpen(open);
          }}
        />
      </TooltipProvider>
    );
  }
  const view = render(<Fixture />);
  const rerender = (next: Partial<TableBottomBarProps>) => view.rerender(<Fixture next={next} />);
  return { ...all, rerender };
}

const summary = () => screen.getByTestId("row-summary");

describe("TableBottomBar", () => {
  it("lays out switch · + Row · summary · Filters · Columns · Export · ‹ ⚙ ›", () => {
    mount();
    const bar = screen.getByRole("toolbar", { name: "Table data" });
    const names = within(bar)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual([
      "Add row",
      "Filters",
      "Columns",
      "Export…",
      "Previous page",
      "Pagination settings",
      "Next page",
    ]);
    expect(bar.firstElementChild).toHaveTextContent("switch");
  });

  it("summarises the page, its count and its query time", () => {
    const { rerender, onCountExact } = mount({ offset: 400 });
    expect(summary()).toHaveTextContent(/^401–600 of 1,000 rows\s*· 4 ms$/);
    expect(summary()).toHaveAttribute("title", "SELECT * FROM users LIMIT 200 OFFSET 0");

    // An estimate is a button that counts exactly.
    rerender({ count: { count: 1000, exact: false } });
    fireEvent.click(within(summary()).getByRole("button", { name: "~1,000" }));
    expect(onCountExact).toHaveBeenCalledOnce();

    rerender({ offset: 0, count: null, countPending: true });
    expect(summary()).toHaveTextContent(/^1–200 of … rows/);
    rerender({ offset: 0, count: null, countPending: false });
    expect(summary()).toHaveTextContent(/^1–200 rows/);
    rerender({ offset: 0, pageRows: 0, count: { count: 0, exact: true } });
    expect(summary()).toHaveTextContent(/^0 rows/);
    rerender({ offset: 0, pageRows: 1, count: { count: 1, exact: true } });
    expect(summary()).toHaveTextContent(/^1–1 of 1 row\b/);
    // While the page loads, a quiet status takes the time's place.
    rerender({ loading: true });
    expect(within(summary()).getByRole("status")).toHaveTextContent("Loading");
    expect(summary()).not.toHaveTextContent("4 ms");
  });

  it("translates paging controls and preserves the focused offset draft when the language changes", async () => {
    const user = userEvent.setup();
    const prefs = usePrefsStore.getState().prefs;
    const changeLanguage = (uiLanguage: "id" | "fr") =>
      act(() => usePrefsStore.setState({ prefs: { ...prefs, uiLanguage } }));
    changeLanguage("id");
    try {
      const { onPageChange, onCountExact, rerender } = mount({
        count: { count: 1000, exact: false },
      });
      expect(summary()).toHaveTextContent("1–200 dari ~1,000 baris");
      await user.click(within(summary()).getByRole("button", { name: "~1,000" }));
      expect(onCountExact).toHaveBeenCalledOnce();
      rerender({ count: { count: 1000, exact: true } });

      expect(screen.getByRole("button", { name: "Halaman berikutnya" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Pengaturan halaman" }));
      const panel = await screen.findByRole("dialog", { name: "Paginasi" });
      expect(within(panel).getByText("Halaman 1 dari 5")).toBeInTheDocument();
      expect(
        within(panel).getByRole("button", { name: "Hitung baris secara tepat" }),
      ).toBeDisabled();
      const offset = within(panel).getByRole("spinbutton", { name: "Lewati baris" });
      await user.click(offset);
      fireEvent.change(offset, { target: { value: "300" } });

      changeLanguage("fr");
      expect(screen.getByRole("dialog", { name: "Pagination" })).toBe(panel);
      expect(within(panel).getByText("Page 1 sur 5")).toBeInTheDocument();
      expect(within(panel).getByRole("spinbutton", { name: "Décalage" })).toBe(offset);
      expect(offset).toHaveFocus();
      expect(offset).toHaveValue(300);
      expect(summary()).toHaveTextContent("1–200 sur 1,000 lignes");
      await user.click(within(panel).getByRole("button", { name: "Aller" }));
      expect(onPageChange).toHaveBeenCalledExactlyOnceWith({ offset: 300, limit: 200 });
    } finally {
      act(() => usePrefsStore.setState({ prefs }));
    }
  });

  it("says how many of the table's rows are selected instead of the range", () => {
    const { rerender } = mount({
      offset: 400,
      selectedRows: 3,
      count: { count: 1204, exact: true },
    });
    // The denominator is the table's row count, not the page's.
    expect(summary()).toHaveTextContent(/^3 of 1,204 rows selected\s*· 4 ms$/);
    // An estimate keeps its "~" (TablePlus: "15 of ~999,985 rows selected").
    rerender({ selectedRows: 15, count: { count: 999_985, exact: false } });
    expect(summary()).toHaveTextContent(/^15 of ~999,985 rows selected/);
    // While the count is pending, it is the rows of the page.
    rerender({ selectedRows: 3, count: null, countPending: true });
    expect(summary()).toHaveTextContent(/^3 of 200 rows selected/);
    rerender({ selectedRows: 3, count: null, countPending: false });
    expect(summary()).toHaveTextContent(/^3 of 200 rows selected/);
    rerender({ selectedRows: 1, count: { count: 1, exact: true }, pageRows: 1, shownRows: 1 });
    expect(summary()).toHaveTextContent(/^1 of 1 row selected/);
    rerender({ selectedRows: 0, count: { count: 1000, exact: true }, pageRows: 200 });
    expect(summary()).toHaveTextContent(/^401–600 of 1,000 rows/);
  });

  it("counts staged new rows in the rows a selection is out of, and never shows fewer than shown", () => {
    // Two staged rows on a page of 200 of 1,000 (the grid shows 202).
    const { rerender } = mount({
      offset: 400,
      selectedRows: 5,
      shownRows: 202,
      count: { count: 1000, exact: true },
    });
    expect(summary()).toHaveTextContent(/^5 of 1,002 rows selected/);
    rerender({ count: { count: 1000, exact: false } });
    expect(summary()).toHaveTextContent(/^5 of ~1,002 rows selected/);
    // A stale count below what the grid holds: the rows shown, which is exact.
    rerender({
      selectedRows: 1_200,
      pageRows: 1_200,
      shownRows: 1_201,
      count: { count: 90, exact: false },
    });
    expect(summary()).toHaveTextContent(/^1,200 of 1,201 rows selected/);
  });

  it("Export… exports the filtered rows and does not advertise ⇧⌘E (the multi-table export)", async () => {
    mount();
    const button = screen.getByRole("button", { name: "Export…" });
    fireEvent.focus(button);
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Export the table's rows (the filtered ones)");
    // No key hint: ⇧⌘E opens the multi-table export dialog.
    expect(tip.querySelector("kbd")).toBeNull();
    expect(tip.textContent).not.toMatch(/⇧⌘E|Ctrl\+Shift\+E/);
  });

  it("[+ Row] adds a row unless the table is read-only", () => {
    const { onAddRow, rerender } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    expect(onAddRow).toHaveBeenCalledOnce();
    rerender({ canAddRow: false });
    expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
  });

  it("[Filters] looks pressed while the bar is open and shows the applied count", () => {
    const { onToggleFilters, rerender } = mount();
    const filters = () => screen.getByRole("button", { name: "Filters" });
    expect(filters()).toHaveAttribute("aria-pressed", "false");
    expect(filters()).toHaveTextContent(/^Filters$/);
    fireEvent.click(filters());
    expect(onToggleFilters).toHaveBeenCalledOnce();
    rerender({ filtersVisible: true, activeFilters: 2 });
    expect(filters()).toHaveAttribute("aria-pressed", "true");
    expect(filters()).toHaveTextContent(/^Filters2$/);
  });

  it("[Columns] matches the TablePlus menu and applies the visible column list", async () => {
    const { onApplyColumns } = mount({ hidden: ["bio"], columnsOpen: true });
    // The open menu hides the rest of the page from assistive tech.
    expect(screen.getByRole("button", { name: "Columns", hidden: true })).toHaveTextContent(
      `${columns.length - 1}/${columns.length}`,
    );
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Columns to Show…",
      expect.stringContaining("Jump to Column…"),
      "Search and Replace Within Table…",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Columns to Show…" }));
    expect(await screen.findByLabelText("Selected columns")).toHaveTextContent(
      columns
        .filter((c) => c.name !== "bio")
        .map((c) => c.name)
        .join(""),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApplyColumns).toHaveBeenCalledWith(
      columns.filter((c) => c.name !== "bio").map((c) => c.name),
    );
  });

  it("[Columns] Clear restores all columns", async () => {
    const { onApplyColumns } = mount({
      hidden: columns.slice(1).map((c) => c.name),
      columnsOpen: true,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Columns to Show…" }));
    expect(await screen.findByLabelText("Selected columns")).toHaveTextContent(columns[0]!.name);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApplyColumns).toHaveBeenCalledWith(columns.map((c) => c.name));
  });

  it.each(["first", "last"] as const)(
    "[Columns] lets the keyboard keep removing columns after deleting the %s selected column",
    async (from) => {
      const user = userEvent.setup();
      const { onApplyColumns } = mount({
        columnsOpen: true,
        hidden: columns.slice(2).map((column) => column.name),
      });
      fireEvent.click(screen.getByRole("menuitem", { name: "Columns to Show…" }));
      const add = await screen.findByRole("combobox", { name: "Add a column" });
      const first = screen.getByRole("button", { name: `Remove ${columns[0]!.name}` });
      const last = screen.getByRole("button", { name: `Remove ${columns[1]!.name}` });
      const [starting, remaining] = from === "first" ? [first, last] : [last, first];
      expect(add).toHaveFocus();
      await user.tab();
      if (from === "last") await user.tab();
      expect(starting).toHaveFocus();

      await user.keyboard("{Enter}");
      expect(starting).not.toBeInTheDocument();
      expect(remaining).toHaveFocus();
      expect(fireEvent.keyDown(remaining, { key: "Enter", repeat: true })).toBe(false);
      expect(remaining).toBeInTheDocument();
      expect(onApplyColumns).not.toHaveBeenCalled();

      await user.keyboard("{Enter}");
      expect(remaining).not.toBeInTheDocument();
      expect(add).toHaveFocus();
      expect(fireEvent.keyDown(add, { key: "Enter", repeat: true })).toBe(false);
      expect(add).toHaveAttribute("aria-expanded", "false");
      expect(onApplyColumns).not.toHaveBeenCalled();
    },
  );

  it("[Columns] leaves focus alone when removing a different control", async () => {
    mount({ columnsOpen: true, hidden: columns.slice(2).map((column) => column.name) });
    fireEvent.click(screen.getByRole("menuitem", { name: "Columns to Show…" }));
    const add = await screen.findByRole("combobox", { name: "Add a column" });
    const remove = screen.getByRole("button", { name: `Remove ${columns[0]!.name}` });
    expect(add).toHaveFocus();
    fireEvent.click(remove);
    expect(remove).not.toBeInTheDocument();
    expect(add).toHaveFocus();
  });

  it("[Columns] adds a column to the list", async () => {
    const wide = Array.from({ length: 20 }, (_, i) => ({ ...columns[0]!, name: `col_${i}` }));
    mount({ columns: wide, columnsOpen: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Columns to Show…" }));
    fireEvent.click(await screen.findByRole("combobox", { name: "Add a column" }));
    fireEvent.click(await screen.findByRole("option", { name: "col_19" }));
    expect(screen.getByLabelText("Selected columns")).toHaveTextContent("col_19");
  });

  it("[Columns] keeps focus on the outside control the user clicked", async () => {
    const user = userEvent.setup();
    mount({ leading: <input aria-label="Workspace search" /> });
    const trigger = screen.getByRole("button", { name: "Columns" });
    trigger.focus();
    await user.keyboard("{Enter}");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Columns to Show…" }));
    const add = await screen.findByRole("combobox", { name: "Add a column" });
    expect(add).toHaveFocus();

    const search = screen.getByRole("textbox", { name: "Workspace search" });
    await user.click(search);
    await waitFor(() => expect(add).not.toBeInTheDocument());
    await user.keyboard("next");
    expect(search).toHaveFocus();
    expect(search).toHaveValue("next");

    trigger.focus();
    await user.keyboard("{Enter}");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Columns to Show…" }));
    await screen.findByRole("combobox", { name: "Add a column" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("[Columns] waits for the menu exit before focusing the picker and restores on Escape", async () => {
    const getStyle = window.getComputedStyle.bind(window);
    const animation = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = getStyle(el, pseudo);
      if (!(el instanceof HTMLElement) || el.dataset.slot !== "dropdown-menu-content") return style;
      return new Proxy(style, {
        get(target, prop) {
          if (prop === "animationName") return el.dataset.state === "closed" ? "exit" : "enter";
          const value: unknown = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    const stubEscape = !globalThis.CSS?.escape;
    if (stubEscape) vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (value: string) => value });
    try {
      mount();
      const user = userEvent.setup();
      const trigger = screen.getByRole("button", { name: "Columns" });
      trigger.focus();
      await user.keyboard("{Enter}");
      const menu = await screen.findByRole("menu");
      await user.keyboard("{Home}{Enter}");
      expect(menu).toHaveAttribute("data-state", "closed");
      expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
      act(() => {
        menu.dispatchEvent(Object.assign(new Event("animationend"), { animationName: "exit" }));
      });

      const add = await screen.findByRole("combobox", { name: "Add a column" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(add).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(screen.queryByRole("combobox", { name: "Add a column" })).toBeNull();
    } finally {
      animation.mockRestore();
      if (stubEscape) vi.unstubAllGlobals();
    }
  });

  it("shows why a read-only table cannot be edited, before any edit is tried", async () => {
    const { rerender } = mount();
    expect(screen.queryByTestId("read-only")).toBeNull();
    rerender({ readOnlyReason: "Read-only: this is a view, so its rows cannot be edited here" });
    const label = screen.getByRole("note", {
      name: "Read-only: this is a view, so its rows cannot be edited here",
    });
    fireEvent.focus(label);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("this is a view");
  });

  it("shows commit progress while mutations are temporarily paused", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = mount({
        canAddRow: false,
        readOnlyReason: "Wait for the commit to finish",
        committing: true,
      });
      expect(screen.queryByTestId("read-only")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("Committing");
      act(() => vi.advanceTimersByTime(450));
      expect(screen.getByRole("status")).toHaveTextContent("Committing…");
      expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
      rerender({ canAddRow: true, readOnlyReason: undefined, committing: false });
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.getByRole("button", { name: "Add row" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says Loading… in the summary only once a page load is slow", async () => {
    vi.useFakeTimers();
    try {
      mount({ loading: true });
      expect(within(summary()).getByRole("status")).toHaveClass("sr-only");
      act(() => vi.advanceTimersByTime(450));
      expect(within(summary()).getByRole("status")).not.toHaveClass("sr-only");
      expect(summary()).toHaveTextContent("Loading…");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the Columns menu to open (⌥⌘F opens it the same way)", async () => {
    const { onColumnsOpenChange } = mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Columns" }));
    expect(onColumnsOpenChange).toHaveBeenCalledWith(true);
  });

  it("exports, and pages back and forth within the count", () => {
    const { onExport, onPageChange, rerender } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    expect(onExport).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(onPageChange).toHaveBeenLastCalledWith({ offset: 200, limit: 200 });

    rerender({ offset: 800 });
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    expect(onPageChange).toHaveBeenLastCalledWith({ offset: 600, limit: 200 });

    // Without a count, a full page means there may be more.
    rerender({ offset: 800, count: null });
    expect(screen.getByRole("button", { name: "Next page" })).toBeEnabled();
    rerender({ offset: 800, count: null, pageRows: 12 });
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
  });

  it("the ⚙ popover validates the offset and shows the page", async () => {
    const { onPageChange } = mount({ offset: 400 });
    const settings = screen.getByRole("button", { name: "Pagination settings" });
    expect(settings).toHaveTextContent("Page 3");
    fireEvent.click(settings);
    expect(await screen.findByText("Page 3 of 5")).toBeInTheDocument();
    const offset = screen.getByRole("spinbutton", { name: "Offset" });
    expect(offset).toHaveValue(400);
    fireEvent.change(offset, { target: { value: "-5" } });
    expect(screen.getByRole("button", { name: "Go" })).toBeDisabled();
    fireEvent.change(offset, { target: { value: "12.7" } });
    fireEvent.submit(offset.closest("form")!);
    expect(onPageChange).toHaveBeenLastCalledWith({ offset: 12, limit: 200 });
  });

  it("keeps the row estimate but waits for an exact count to offer the last page", async () => {
    const estimated = { count: 5000, exact: false };
    const { onPageChange, onCountExact, rerender } = mount({
      offset: 800,
      pageRows: 3,
      count: estimated,
    });
    const user = userEvent.setup();
    const settings = screen.getByRole("button", { name: "Pagination settings" });
    await user.click(settings);
    let panel = within(await screen.findByRole("dialog", { name: "Pagination" }));
    expect(panel.getByText("Page 5")).toBeInTheDocument();
    expect(panel.getByText("~5,000 rows")).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Last Page" })).toBeDisabled();
    expect(onCountExact).not.toHaveBeenCalled();

    fireEvent.change(panel.getByRole("spinbutton", { name: "Offset" }), {
      target: { value: "400" },
    });
    await user.click(panel.getByRole("button", { name: "Go" }));
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith({ offset: 400, limit: 200 });
    expect(onCountExact).not.toHaveBeenCalled();
    rerender({ offset: 400, pageRows: 200 });
    await user.click(settings);
    panel = within(await screen.findByRole("dialog", { name: "Pagination" }));
    await user.click(panel.getByRole("button", { name: "Count Rows Exactly" }));
    expect(onCountExact).toHaveBeenCalledOnce();

    rerender({ offset: 400, pageRows: 200, count: { count: 803, exact: true } });
    await user.click(settings);
    panel = within(await screen.findByRole("dialog", { name: "Pagination" }));
    expect(panel.getByText("Page 3 of 5")).toBeInTheDocument();
    expect(panel.getByText("803 rows")).toBeInTheDocument();
    const last = panel.getByRole("button", { name: "Last Page" });
    expect(last).toBeEnabled();
    await user.click(last);
    expect(onPageChange).toHaveBeenLastCalledWith({ offset: 800, limit: 200 });
  });

  it.each([
    { button: "Last Page", offset: 0, expectedOffset: 900 },
    { button: "First Page", offset: 400, expectedOffset: 0 },
    { button: "First Page", offset: 0, expectedOffset: 0 },
  ])("applies the draft limit with $button from offset $offset", async (scenario) => {
    const { onPageChange } = mount({ offset: scenario.offset });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Pagination settings" }));
    const pagination = await screen.findByRole("dialog", { name: "Pagination" });
    const limit = within(pagination).getByRole("combobox", { name: "Limit" });
    await user.click(limit);
    await user.click(await screen.findByRole("option", { name: "100 rows" }));
    expect(limit).toHaveTextContent("100 rows");
    expect(onPageChange).not.toHaveBeenCalled();

    const jump = within(pagination).getByRole("button", { name: scenario.button });
    expect(jump).toBeEnabled();
    await user.click(jump);
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith({
      offset: scenario.expectedOffset,
      limit: 100,
    });
  });

  it("returns to the last page from a manually entered offset beyond the rows", async () => {
    const { onPageChange, rerender } = mount();
    const user = userEvent.setup();
    const settings = screen.getByRole("button", { name: "Pagination settings" });
    await user.click(settings);
    let pagination = await screen.findByRole("dialog", { name: "Pagination" });
    const offset = within(pagination).getByRole("spinbutton", { name: "Offset" });
    await user.clear(offset);
    await user.type(offset, "1400");
    await user.click(within(pagination).getByRole("button", { name: "Go" }));
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith({ offset: 1400, limit: 200 });
    rerender({ offset: 1400, pageRows: 0 });

    await user.click(settings);
    pagination = await screen.findByRole("dialog", { name: "Pagination" });
    expect(within(pagination).getByText("Page 8")).toBeInTheDocument();
    const last = within(pagination).getByRole("button", { name: "Last Page" });
    expect(last).toBeEnabled();
    await user.click(last);
    expect(onPageChange).toHaveBeenCalledTimes(2);
    expect(onPageChange).toHaveBeenLastCalledWith({ offset: 800, limit: 200 });
  });
});
