import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { actions } from "@/features/palette/actions";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { useUiStore } from "@/stores/ui";
import { TabStrip as Strip } from "./TabStrip";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { wheelToScrollLeft } from "./wheel";

const platform = vi.hoisted(() => ({ windows: false }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isWindows() {
    return platform.windows;
  },
  get windowsChrome() {
    return platform.windows;
  },
}));

/** The strip as the shell mounts it: the unsaved-changes dialog lives next to it. */
function TabStrip() {
  return (
    <TooltipProvider>
      <Strip />
      <UnsavedChangesDialog />
    </TooltipProvider>
  );
}

const users = { schema: "public", name: "users" };
const posts = { schema: "public", name: "posts" };

function stage(tabId: string, n: number) {
  let staging = emptyStaging();
  for (let i = 0; i < n; i++) staging = insertRow(staging, `new:${i}`, []);
  useTableTabsStore.getState().update(tabId, { staging });
}

const tabEl = (name: RegExp) => screen.getByRole("tab", { name });
const ids = () => useTabsStore.getState().tabs.map((t) => t.id);

describe("TabStrip", () => {
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  let unregister: Array<() => void> = [];
  afterAll(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  beforeEach(() => {
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      queryCounter: 0,
      closeRequest: null,
      history: [],
      historyIndex: -1,
    });
    useTableTabsStore.setState({ slices: {} });
    useStructureStore.setState({ byTab: {} });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: "c1" });
    useUiStore.setState({ view: "workspace" });
    platform.windows = false;
    Element.prototype.scrollIntoView = scrollIntoView;
    scrollIntoView.mockClear();
  });
  afterEach(() => {
    unregister.forEach((u) => u());
    unregister = [];
  });

  it("marks tabs with pending edits or a dirty buffer", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    s.openTable("c1", posts);
    const q = s.newQuery("c1");
    stage(a, 2);
    s.setDirty(q, true);
    render(<TabStrip />);
    expect(tabEl(/^public\.users \(2 pending changes\)$/)).toBeInTheDocument();
    expect(tabEl(/^Query 1 \(Unsaved changes\)$/)).toBeInTheDocument();
    expect(tabEl(/^public\.posts$/)).toBeInTheDocument();
    expect(document.querySelectorAll("[data-slot=tab-dirty-dot]")).toHaveLength(2);
  });

  it("counts staged rows and staged DDL of a table's tab in either view", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    stage(a, 2);
    useStructureStore.getState().stage(a, () => [{ op: "rawSql", sql: "x" }]);
    render(<TabStrip />);
    expect(tabEl(/^public\.users \(3 pending changes\)$/)).toBeInTheDocument();
    act(() => useTabsStore.getState().setView(a, "structure"));
    expect(tabEl(/^public\.users \(3 pending changes\)$/)).toBeInTheDocument();
    expect(document.querySelectorAll("[data-slot=tab-dirty-dot]")).toHaveLength(1);
  });

  it("shows a preview tab in italics and keeps it open on double-click", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users, "table", { preview: true });
    const b = s.openTable("c1", posts);
    render(<TabStrip />);
    const title = (el: HTMLElement) => within(el).getByText(/^(users|posts)$/);
    expect(tabEl(/users/)).toHaveAttribute("data-preview", "true");
    expect(title(tabEl(/users/))).toHaveClass("italic");
    expect(title(tabEl(/posts/))).not.toHaveClass("italic");
    // Double-clicking a regular tab changes nothing.
    fireEvent.doubleClick(tabEl(/posts/));
    expect(useTabsStore.getState().tabs.find((t) => t.id === b)).not.toHaveProperty("preview");
    fireEvent.doubleClick(tabEl(/users/));
    expect(useTabsStore.getState().tabs.find((t) => t.id === a)).not.toHaveProperty("preview");
    expect(tabEl(/users/)).not.toHaveAttribute("data-preview");
    expect(title(tabEl(/users/))).not.toHaveClass("italic");
  });

  it("offers Keep Open on preview tabs only", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users, "table", { preview: true });
    s.newQuery("c1");
    render(<TabStrip />);
    fireEvent.contextMenu(tabEl(/Query 1/));
    expect(screen.queryByRole("menuitem", { name: "Keep Open" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.contextMenu(tabEl(/users/));
    fireEvent.click(screen.getByRole("menuitem", { name: "Keep Open" }));
    expect(useTabsStore.getState().tabs.find((t) => t.id === a)).not.toHaveProperty("preview");
  });

  it("scrolls the active tab into view when it changes", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    s.openTable("c1", posts);
    render(<TabStrip />);
    scrollIntoView.mockClear();
    act(() => useTabsStore.getState().activate(a));
    expect(scrollIntoView).toHaveBeenCalledWith({ inline: "nearest", block: "nearest" });
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(tabEl(/users/));
  });

  it("asks before closing a tab with pending edits; Cancel keeps it, Discard closes it", () => {
    const a = useTabsStore.getState().openTable("c1", users);
    stage(a, 2);
    render(<TabStrip />);
    fireEvent.click(screen.getByRole("button", { name: "Close users" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Discard 2 pending changes?")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(ids()).toEqual([a]);

    fireEvent.click(screen.getByRole("button", { name: "Close users" }));
    fireEvent.click(screen.getByRole("button", { name: /Discard/ }));
    expect(ids()).toEqual([]);
    expect(useTableTabsStore.getState().slices[a]).toBeUndefined();
  });

  it("Review… focuses the dirty table tab and opens the commit preview", async () => {
    // "grid.preview", not "grid.commit": with "Confirm before commit" off, ⌘S applies right away.
    const commit = vi.fn();
    const preview = vi.fn();
    unregister.push(actions.register("grid.commit", commit));
    unregister.push(actions.register("grid.preview", preview));
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    s.newQuery("c1");
    stage(a, 1);
    render(<TabStrip />);
    act(() => useTabsStore.getState().closeAll());
    fireEvent.click(screen.getByRole("button", { name: "Review…" }));
    expect(useTabsStore.getState().activeId).toBe(a);
    expect(useTabsStore.getState().closeRequest).toBeNull();
    expect(ids()).toHaveLength(2);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(preview).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it("Review… shows the view that holds the work before previewing it", async () => {
    const preview = vi.fn();
    unregister.push(actions.register("grid.preview", preview));
    const s = useTabsStore.getState();
    // Staged structure changes, data view showing.
    const a = s.openTable("c1", users);
    useStructureStore.getState().stage(a, () => [{ op: "rawSql", sql: "x" }]);
    // Staged rows, structure view showing.
    const b = s.openTable("c1", posts, "structure");
    stage(b, 1);
    const view = (id: string) => useTabsStore.getState().tabs.find((t) => t.id === id)?.kind;
    render(<TabStrip />);

    act(() => useTabsStore.getState().closeAll());
    fireEvent.click(screen.getByRole("button", { name: "Review…" }));
    expect(useTabsStore.getState().activeId).toBe(a);
    expect(view(a)).toBe("structure");

    act(() => useTabsStore.getState().requestClose([b]));
    fireEvent.click(screen.getByRole("button", { name: "Review…" }));
    expect(useTabsStore.getState().activeId).toBe(b);
    expect(view(b)).toBe("table");
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("closes other tabs from the context menu", () => {
    const s = useTabsStore.getState();
    s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    s.newQuery("c1");
    render(<TabStrip />);
    fireEvent.contextMenu(tabEl(/posts/));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close Others" }));
    expect(ids()).toEqual([b]);
    expect(useTabsStore.getState().activeId).toBe(b);
  });

  it("offers Duplicate Tab on query and table tabs, not on tool tabs", () => {
    const s = useTabsStore.getState();
    s.openTable("c1", users);
    const q = s.newQuery("c1");
    s.open({ id: "tool1", kind: "tool", connectionId: "c1", tool: "metrics", title: "Metrics" });
    render(<TabStrip />);
    fireEvent.contextMenu(tabEl(/Metrics/));
    expect(screen.queryByRole("menuitem", { name: "Duplicate Tab" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.contextMenu(tabEl(/Query 1/));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate Tab" }));
    expect(ids()).toHaveLength(4);
    expect(ids()[2]).not.toBe(q);
  });

  it("duplicates a table tab with its filters, sort and columns but not its staged edits", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    const row = { ...newFilterRow("id", "eq", "5"), enabled: true };
    let staging = emptyStaging();
    staging = insertRow(staging, "new:0", []);
    useTableTabsStore.getState().update(a, {
      filters: [row],
      filtersVisible: true,
      sort: [{ column: "name", dir: "desc", nulls: null }],
      columnState: { widths: { id: 90 }, order: ["name", "id"], hidden: ["secret"] },
      staging,
    });
    render(<TabStrip />);
    fireEvent.contextMenu(tabEl(/users/));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate Tab" }));
    expect(ids()).toHaveLength(2);
    const copyId = ids()[1]!;
    expect(copyId).not.toBe(a);
    expect(useTabsStore.getState().activeId).toBe(copyId);
    const copy = useTabsStore.getState().tabs[1]!;
    expect(copy).toMatchObject({ kind: "table", connectionId: "c1", table: users, title: "users" });
    expect((copy as { preview?: boolean }).preview).toBeUndefined();
    const slice = useTableTabsStore.getState().slices[copyId]!;
    expect(slice.filters).toMatchObject([{ column: "id", op: "eq", value: "5", enabled: true }]);
    expect(slice.filters[0]!.id).not.toBe(row.id);
    expect(slice.filtersVisible).toBe(true);
    expect(slice.sort).toEqual([{ column: "name", dir: "desc", nulls: null }]);
    expect(slice.columnState).toEqual({
      widths: { id: 90 },
      order: ["name", "id"],
      hidden: ["secret"],
    });
    expect(slice.staging.changes.size).toBe(0);
    // The source keeps its own staged work; the copy diverges from here on.
    expect(useTableTabsStore.getState().slices[a]!.staging.changes.size).toBe(1);
    useTableTabsStore.getState().update(copyId, { filters: [] });
    expect(useTableTabsStore.getState().slices[a]!.filters).toHaveLength(1);
  });

  it("opens a new query on double-click in the empty strip, even with no tabs", () => {
    const newQuery = vi.fn();
    unregister.push(actions.register("tab.new-query", newQuery));
    render(<TabStrip />);
    const filler = document.querySelector("[data-slot=tabstrip-filler]")!;
    fireEvent.mouseDown(filler, { button: 0, detail: 1 });
    expect(newQuery).not.toHaveBeenCalled();
    fireEvent.mouseDown(filler, { button: 0, detail: 2 });
    expect(newQuery).toHaveBeenCalledTimes(1);
  });

  it("fills the bar with equal-width tabs; the empty filler shows only without tabs", () => {
    const { unmount } = render(<TabStrip />);
    expect(document.querySelector("[data-slot=tabstrip-filler]")).toBeInTheDocument();
    unmount();

    const s = useTabsStore.getState();
    s.openTable("c1", users);
    s.openTable("c1", posts);
    render(<TabStrip />);
    // Equal shares of the whole bar (flex: 1 1 0), down to 110px each, then the row scrolls.
    for (const name of [/users/, /posts/]) {
      expect(tabEl(name)).toHaveClass("flex-[1_1_0]", "min-w-[110px]");
      expect(tabEl(name).className).not.toMatch(/max-w-/);
    }
    expect(document.querySelector("[data-slot=tabstrip-filler]")).toBeNull();
    expect(screen.getByRole("tablist")).toHaveClass("overflow-x-auto");
  });

  it("closes a tab on middle-click", () => {
    const s = useTabsStore.getState();
    s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    render(<TabStrip />);
    fireEvent.pointerDown(tabEl(/users/), { button: 1 });
    expect(ids()).toEqual([b]);
  });

  it("keeps the (hover-only) close buttons out of the Tab order; only the shown tab is a stop", async () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    s.openTable("c1", posts);
    render(
      <>
        <button type="button">Connections</button>
        <TabStrip />
        <button type="button">Search</button>
      </>,
    );
    const user = userEvent.setup();
    screen.getByRole("button", { name: "Connections" }).focus();
    // Back (Forward is disabled: nothing to go forward to), the shown tab, New query, then out.
    await user.tab();
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    await user.tab();
    expect(tabEl(/posts/)).toHaveFocus();
    expect(tabEl(/users/)).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(screen.getByRole("button", { name: "New query" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Search" })).toHaveFocus();
    expect(ids()).toContain(a);
    expect(screen.getByRole("button", { name: "Close users" })).toHaveAttribute("tabindex", "-1");
  });

  it("walks the tab history with the back and forward buttons", () => {
    const s = useTabsStore.getState();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    render(<TabStrip />);
    const back = screen.getByRole("button", { name: "Back" });
    const forward = screen.getByRole("button", { name: "Forward" });
    expect(forward).toBeDisabled();
    fireEvent.click(back);
    expect(useTabsStore.getState().activeId).toBe(a);
    expect(back).toBeDisabled();
    expect(forward).toBeEnabled();
    fireEvent.click(forward);
    expect(useTabsStore.getState().activeId).toBe(b);
    expect(tabEl(/posts/)).toHaveAttribute("aria-selected", "true");
  });

  it("opens a new query from the + button, disabled without a connection", () => {
    const newQuery = vi.fn();
    unregister.push(actions.register("tab.new-query", newQuery));
    const { unmount } = render(<TabStrip />);
    fireEvent.click(screen.getByRole("button", { name: "New query" }));
    expect(newQuery).toHaveBeenCalledTimes(1);
    unmount();
    useConnectionsStore.setState({ activeId: null });
    render(<TabStrip />);
    expect(screen.getByRole("button", { name: "New query" })).toBeDisabled();
  });

  it("puts the close button before the centred title on macOS", () => {
    useTabsStore.getState().openTable("c1", users);
    render(<TabStrip />);
    const tab = tabEl(/users/);
    const close = within(tab).getByRole("button", { name: "Close users" });
    const title = within(tab).getByText("users");
    expect(close.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(close).toHaveClass("left-1");
    expect(title.parentElement).toHaveClass("justify-center");
    // macOS document tabs: dividers and the connection-colour line under the shown tab.
    expect(tab).toHaveClass("border-r");
  });

  it("puts the close button at the right edge on Windows, in a bar without dividers", () => {
    platform.windows = true;
    useTabsStore.getState().openTable("c1", users);
    render(<TabStrip />);
    const tab = tabEl(/users/);
    const close = within(tab).getByRole("button", { name: "Close users" });
    const title = within(tab).getByText("users");
    expect(close.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(close).toHaveClass("right-1");
    expect(close).not.toHaveClass("left-1");
    expect(title.parentElement).toHaveClass("justify-center");
    // The shown tab is an inset filled capsule, with no divider and no underline.
    expect(tab).toHaveClass("rounded-full", "bg-tab-active");
    expect(tab).not.toHaveClass("border-r");
    expect(tab.className).not.toContain("after:bg-");
  });

  describe("keyboard", () => {
    function three() {
      const s = useTabsStore.getState();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const q = s.newQuery("c1");
      s.activate(b);
      render(<TabStrip />);
      return { a, b, q };
    }

    it("walks the tabs with the arrows, Home and End, showing and focusing each", () => {
      const { a, q } = three();
      tabEl(/posts/).focus();
      fireEvent.keyDown(tabEl(/posts/), { key: "ArrowRight" });
      expect(useTabsStore.getState().activeId).toBe(q);
      expect(tabEl(/Query 1/)).toHaveFocus();
      expect(tabEl(/Query 1/)).toHaveAttribute("tabindex", "0");
      expect(tabEl(/posts/)).toHaveAttribute("tabindex", "-1");
      // Wraps around at the ends.
      fireEvent.keyDown(tabEl(/Query 1/), { key: "ArrowRight" });
      expect(useTabsStore.getState().activeId).toBe(a);
      fireEvent.keyDown(tabEl(/users/), { key: "ArrowLeft" });
      expect(useTabsStore.getState().activeId).toBe(q);
      fireEvent.keyDown(tabEl(/Query 1/), { key: "Home" });
      expect(useTabsStore.getState().activeId).toBe(a);
      expect(tabEl(/users/)).toHaveFocus();
      fireEvent.keyDown(tabEl(/users/), { key: "End" });
      expect(useTabsStore.getState().activeId).toBe(q);
    });

    it("closes the focused tab with Delete and focuses the tab shown next", () => {
      const { a, q } = three();
      tabEl(/posts/).focus();
      fireEvent.keyDown(tabEl(/posts/), { key: "Delete" });
      expect(ids()).toEqual([a, q]);
      const shown = useTabsStore.getState().activeId;
      expect(document.activeElement).toBe(
        document.querySelector(`[role=tab][data-tab-id="${shown}"]`),
      );
    });

    it("asks before Delete closes a tab with unsaved work, and a Cancel does not move the focus later", () => {
      const { a, b } = three();
      stage(b, 1);
      tabEl(/posts/).focus();
      fireEvent.keyDown(tabEl(/posts/), { key: "Delete" });
      const dialog = screen.getByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(ids()).toHaveLength(3);
      // A later, unrelated tab change with the focus elsewhere leaves the focus alone.
      (document.activeElement as HTMLElement | null)?.blur();
      act(() => useTabsStore.getState().activate(a));
      expect(document.activeElement).toBe(document.body);
    });

    it("renames the focused tab with F2 and gives the focus back after Enter", () => {
      three();
      tabEl(/posts/).focus();
      fireEvent.keyDown(tabEl(/posts/), { key: "F2" });
      const input = screen.getByRole("textbox", { name: "Tab name" });
      fireEvent.change(input, { target: { value: "articles" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(tabEl(/articles/)).toHaveFocus();
    });

    it("ignores the keys outside a tab and with a modifier", () => {
      const { b } = three();
      fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
      fireEvent.keyDown(tabEl(/posts/), { key: "ArrowRight", ctrlKey: true });
      fireEvent.keyDown(tabEl(/posts/), { key: "Delete", altKey: true });
      expect(useTabsStore.getState().activeId).toBe(b);
      expect(ids()).toHaveLength(3);
    });
  });

  it("scrolls horizontally with a vertical mouse wheel", () => {
    useTabsStore.getState().openTable("c1", users);
    render(<TabStrip />);
    const list = screen.getByRole("tablist");
    fireEvent.wheel(list, { deltaY: 40 });
    expect(list.scrollLeft).toBe(40);
  });
});

describe("wheelToScrollLeft", () => {
  it("converts vertical wheel deltas and leaves horizontal gestures alone", () => {
    expect(wheelToScrollLeft({ deltaX: 0, deltaY: 30, deltaMode: 0 }, 500)).toBe(30);
    expect(wheelToScrollLeft({ deltaX: 0, deltaY: -3, deltaMode: 1 }, 500)).toBe(-48);
    expect(wheelToScrollLeft({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 500)).toBe(500);
    expect(wheelToScrollLeft({ deltaX: 20, deltaY: 5, deltaMode: 0 }, 500)).toBe(0);
  });
});
