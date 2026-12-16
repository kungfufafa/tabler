import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HISTORY_SEARCH_OPTIONS_KEY } from "@/features/sidebar/historyEntry";
import { ipc } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import { DEFAULT_PREFS, resetPrefsForTests, setPref } from "@/stores/prefs";
import { HISTORY_UNDO_MS, HistorySheet } from "./HistorySheet";
import { HISTORY_KEY } from "./historyGroups";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// Seeded mock history, newest first:
//   4 select count(*) from events_big
//   3 update posts set views = views + 1 where id = 7
//   2 selec * from posts            (failed)
//   1 select * from users limit 50
const NEWEST = "select count(*) from events_big";
const UPDATE = "update posts set views = views + 1 where id = 7";
const USERS = "select * from users limit 50";

beforeAll(async () => {
  // jsdom has no layout; the sheet keeps the active option scrolled into view.
  Element.prototype.scrollIntoView ??= () => {};
  // Load the mock backend before the first call (the transport imports it lazily); on a cold
  // cache that import alone can outlast the first test's findBy timeout.
  await import("@/lib/ipc/mock");
});

beforeEach(() => {
  localStorage.removeItem(HISTORY_SEARCH_OPTIONS_KEY);
  resetMockQueryState();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
});

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onInsert = vi.fn();
  const onRun = vi.fn();
  // The sheet stays open: what a closing sheet still receives during its exit animation.
  const onOpenChange = vi.fn();
  const ui = (open: boolean) => (
    <QueryClientProvider client={qc}>
      <HistorySheet
        tabId="t-history"
        open={open}
        onOpenChange={onOpenChange}
        onInsert={onInsert}
        onRun={onRun}
      />
    </QueryClientProvider>
  );
  const utils = render(ui(true));
  const reopen = () => {
    utils.rerender(ui(false));
    utils.rerender(ui(true));
  };
  const input = () => screen.getByRole("combobox", { name: "Search history" });
  const option = async (sql: string) =>
    (await screen.findByText(sql, { selector: "pre" })).closest<HTMLElement>("[role=option]")!;
  return { qc, onInsert, onRun, onOpenChange, input, option, reopen, unmount: utils.unmount };
}

const ids = async () => (await ipc.history.list({ search: null, limit: 200 })).map((e) => e.id);
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe("HistorySheet", () => {
  it("updates the history confirmation and search labels when the UI language changes", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "en-US" });
    setup();
    await screen.findByText(NEWEST, { selector: "pre" });
    fireEvent.click(screen.getByRole("button", { name: "Clear All…" }));
    const confirm = await screen.findByRole("alertdialog");
    act(() => setPref("uiLanguage", "id"));
    expect(within(confirm).getByRole("button", { name: "Hapus Riwayat" })).toBeInTheDocument();
    expect(within(confirm).getByText(/Semua pernyataan tercatat/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Batal" }));
    expect(await screen.findByRole("combobox", { name: "Cari riwayat" })).toBeInTheDocument();
    expect(await screen.findByText(NEWEST, { selector: "pre" })).toBeInTheDocument();
  });
  it("keeps the selected statement when the history refresh adds a newer entry", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    const newest = { ...base[0]!, id: 100, sql: "select 'new history entry'" };
    vi.spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockResolvedValue([newest, ...base]);
    const { qc, input, option, onRun } = setup();

    fireEvent.click(await option(UPDATE));
    await act(() => qc.invalidateQueries({ queryKey: HISTORY_KEY }));
    await option(newest.sql);
    expect(await option(UPDATE)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(UPDATE);
  });

  it("keeps the default highlight on the first statement that was shown", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    const newest = { ...base[0]!, id: 100, sql: "select 'arrived while history was open'" };
    vi.spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockResolvedValue([newest, ...base]);
    const { qc, input, option, onInsert } = setup();
    expect(await option(NEWEST)).toHaveAttribute("aria-selected", "true");

    await act(() => qc.invalidateQueries({ queryKey: HISTORY_KEY }));
    await option(newest.sql);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(NEWEST);
  });

  it("requires a new selection when a history refresh removes the highlighted entry", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    vi.spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockResolvedValue(base.filter((entry) => entry.sql !== UPDATE));
    const { qc, input, option, onRun } = setup();

    fireEvent.click(await option(UPDATE));
    await act(() => qc.invalidateQueries({ queryKey: HISTORY_KEY }));
    await waitFor(() => expect(screen.queryByText(UPDATE, { selector: "pre" })).toBeNull());
    expect(input()).not.toHaveAttribute("aria-activedescendant");
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).not.toHaveBeenCalled();

    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(NEWEST);
  });

  it("blocks shortcuts on hidden cached SQL after a history error, then retries in place", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    vi.spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockRejectedValueOnce(new Error("Could not read the library"))
      .mockResolvedValue(base);
    const { qc, input, option, onRun, onInsert } = setup();
    fireEvent.click(await option(UPDATE));
    await act(() => qc.invalidateQueries({ queryKey: HISTORY_KEY }));

    expect(await screen.findByText("Could not load the history")).toBeVisible();
    expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
    expect(input()).not.toHaveAttribute("aria-controls");
    expect(input()).toHaveAttribute("aria-expanded", "false");
    expect(input()).not.toHaveAttribute("aria-activedescendant");
    expect(screen.queryByRole("option")).toBeNull();
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onRun).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await option(UPDATE)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(UPDATE);
  });

  it("keeps keyboard focus through a failed Retry and returns it to search after recovery", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    let rejectRetry!: (error: Error) => void;
    const failed = new Promise<typeof base>((_resolve, reject) => (rejectRetry = reject));
    let finishRetry!: (items: typeof base) => void;
    const recovered = new Promise<typeof base>((resolve) => (finishRetry = resolve));
    const list = vi
      .spyOn(ipc.history, "list")
      .mockRejectedValueOnce(new Error("History is unavailable"))
      .mockReturnValueOnce(failed)
      .mockReturnValueOnce(recovered);
    const { input, option } = setup();
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());

    fireEvent.click(retry);
    try {
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(retry).toHaveFocus();
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(fireEvent.keyDown(retry, { key: "Enter", repeat: true })).toBe(false);
      fireEvent.click(retry);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => rejectRetry(new Error("History is still unavailable")));
    }

    expect(await screen.findByText("History is still unavailable")).toBeVisible();
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    await act(async () => finishRetry(base));
    expect(await option(NEWEST)).toBeInTheDocument();
    expect(input()).toHaveFocus();
  });

  it("leaves focus on the chosen search option when a Retry finishes", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    let finishRetry!: (items: typeof base) => void;
    const recovered = new Promise<typeof base>((resolve) => (finishRetry = resolve));
    const list = vi
      .spyOn(ipc.history, "list")
      .mockRejectedValueOnce(new Error("History is unavailable"))
      .mockReturnValueOnce(recovered);
    const { option } = setup();
    const retry = await screen.findByRole("button", { name: "Retry" });
    const matchCase = screen.getByRole("button", { name: "Match Case" });
    act(() => retry.focus());
    fireEvent.click(retry);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    act(() => matchCase.focus());
    await act(async () => finishRetry(base));

    expect(await option(NEWEST)).toBeInTheDocument();
    expect(matchCase).toHaveFocus();
  });

  it("retires cleared statements before the refreshed history arrives", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    const fresh = { ...base[0]!, id: 100, sql: "select 'recorded after clear'" };
    let finishRefresh!: (items: typeof base) => void;
    const refresh = new Promise<typeof base>((resolve) => (finishRefresh = resolve));
    const list = vi.spyOn(ipc.history, "list").mockResolvedValueOnce(base).mockReturnValue(refresh);
    const clear = vi.spyOn(ipc.history, "clear").mockResolvedValue(undefined);
    const { input, option, onInsert, onRun } = setup();
    fireEvent.click(await option(UPDATE));

    fireEvent.click(screen.getByRole("button", { name: "Clear All…" }));
    const confirmation = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmation).getByRole("button", { name: "Clear History" }));
    try {
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(clear).toHaveBeenCalledExactlyOnceWith(null);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
      expect(onRun).not.toHaveBeenCalled();
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(onInsert).not.toHaveBeenCalled();
      expect(screen.queryByText(UPDATE, { selector: "pre" })).not.toBeInTheDocument();
      expect(input()).not.toHaveAttribute("aria-activedescendant");
    } finally {
      await act(async () => finishRefresh([fresh]));
    }

    fireEvent.click(await option(fresh.sql));
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(fresh.sql);
  });

  it("ignores an earlier filter response after clearing history during its lookup", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    let finishOldFilter!: (items: typeof base) => void;
    const reading = new Promise<typeof base>((resolve) => (finishOldFilter = resolve));
    const list = vi
      .spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockReturnValueOnce(reading)
      .mockResolvedValue([]);
    vi.spyOn(ipc.history, "clear").mockResolvedValue(undefined);
    const { input, option, onRun } = setup();
    await option(NEWEST);
    fireEvent.change(input(), { target: { value: "posts" } });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(await option(UPDATE)).toBeVisible();

    try {
      fireEvent.click(screen.getByRole("button", { name: "Clear All…" }));
      const confirmation = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirmation).getByRole("button", { name: "Clear History" }));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "posts" }));
    } finally {
      await act(async () => finishOldFilter(base.filter((entry) => entry.sql === UPDATE)));
    }

    expect(input()).toHaveValue("posts");
    expect(await screen.findByText("No matches")).toBeVisible();
    expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
    expect(input()).not.toHaveAttribute("aria-controls");
    expect(input()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(UPDATE, { selector: "pre" })).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).not.toHaveBeenCalled();
  });

  it("does not restore a deleted entry from the first response for a new search", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    const results = base.filter((entry) => entry.sql.includes("posts"));
    const retained = "selec * from posts";
    let finishOldSearch!: (items: typeof base) => void;
    const oldSearch = new Promise<typeof base>((resolve) => (finishOldSearch = resolve));
    const list = vi
      .spyOn(ipc.history, "list")
      .mockResolvedValueOnce(base)
      .mockReturnValueOnce(oldSearch)
      .mockResolvedValue(results.filter((entry) => entry.sql === retained));
    const remove = vi.spyOn(ipc.history, "delete").mockResolvedValue(undefined);
    const { input, option, onInsert } = setup();
    const update = await option(UPDATE);

    vi.useFakeTimers();
    try {
      fireEvent.click(within(update).getByTitle(/^Delete entry/));
      fireEvent.change(input(), { target: { value: "posts" } });
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "posts" }));
      await act(() => vi.advanceTimersByTimeAsync(HISTORY_UNDO_MS - 250));
      expect(remove).toHaveBeenCalledExactlyOnceWith([3]);

      await act(async () => finishOldSearch(results));
      await act(() => vi.advanceTimersByTimeAsync(50));
    } finally {
      vi.useRealTimers();
    }

    expect(await option(retained)).toBeVisible();
    expect(screen.queryByText(UPDATE, { selector: "pre" })).not.toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(retained);
  });

  it("leaves history search open while Enter or Escape is handling IME input", async () => {
    const { input, option, onInsert, onRun, onOpenChange } = setup();
    await option(NEWEST);
    fireEvent.keyDown(input(), { key: "Escape", isComposing: true });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true, repeat: true });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    expect(onRun).not.toHaveBeenCalled();

    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(NEWEST);
  });

  it("keeps a reopened history sheet open until Escape is pressed again", async () => {
    const { input, option, reopen, onOpenChange } = setup();
    await option(NEWEST);
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);

    reopen();
    const search = input();
    act(() => search.focus());
    fireEvent.keyDown(search, { key: "Escape", repeat: true });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(search).toHaveFocus();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("runs the entry that matches what was just typed, not the stale list (⌘↩)", async () => {
    const { input, option, onRun } = setup();
    await option(NEWEST);
    fireEvent.change(input(), { target: { value: "users" } });
    // Within the search debounce: the previous (unfiltered) result is still the cached one.
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).toHaveBeenCalledExactlyOnceWith(USERS);
  });

  it("announces a literal search while no cached history entries match", async () => {
    const { input, option } = setup();
    await option(NEWEST);
    const search = input();

    fireEvent.change(search, { target: { value: "no matching statement" } });
    expect(screen.getByRole("status")).toHaveTextContent("Searching history");
    expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
    expect(search).not.toHaveAttribute("aria-controls");
    expect(search).toHaveAttribute("aria-expanded", "false");

    expect(await screen.findByText("No matches")).toBeVisible();
    expect(search).toHaveAttribute("aria-expanded", "false");
  });

  it("announces a slow initial history read without exposing an empty listbox", async () => {
    const base = await ipc.history.list({ search: null, limit: 200 });
    let finish!: (entries: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => (finish = resolve));
    const list = vi.spyOn(ipc.history, "list").mockReturnValueOnce(pending);
    const { input, option } = setup();

    expect(list).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("Loading history");
    expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
    expect(input()).not.toHaveAttribute("aria-controls");

    await act(async () => finish(base));
    expect(await option(NEWEST)).toBeInTheDocument();
  });

  it("waits for the current server-filtered regex before inserting or running a history entry", async () => {
    const base = await ipc.history.list({ limit: 200 });
    const recent = base.find(({ sql }) => sql === UPDATE)!;
    const firstMatch = base.find(({ sql }) => sql === USERS)!;
    const latestMatch = base.find(({ sql }) => sql === NEWEST)!;
    const firstPattern = "^select (.*users.*)+$";
    const latestPattern = "^select (.*events_big.*)+$";
    let finishFirst!: (entries: typeof base) => void;
    let finishLatest!: (entries: typeof base) => void;
    const first = new Promise<typeof base>((resolve) => (finishFirst = resolve));
    const latest = new Promise<typeof base>((resolve) => (finishLatest = resolve));
    const list = vi.spyOn(ipc.history, "list").mockImplementation(({ search } = {}) => {
      if (search === firstPattern) return first;
      if (search === latestPattern) return latest;
      return Promise.resolve([recent, firstMatch]);
    });
    localStorage.setItem(HISTORY_SEARCH_OPTIONS_KEY, JSON.stringify({ regex: true }));
    const { input, option, onRun, onInsert, onOpenChange } = setup();

    try {
      await option(UPDATE);
      const search = input();
      act(() => search.focus());
      fireEvent.change(search, { target: { value: firstPattern } });
      fireEvent.keyDown(search, { key: "Enter", ctrlKey: true });
      expect(onRun).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent("Searching history");
      expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
      expect(search).not.toHaveAttribute("aria-controls");
      expect(search).toHaveAttribute("aria-expanded", "false");

      await waitFor(() =>
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ regex: true, search: firstPattern }),
        ),
      );
      fireEvent.keyDown(search, { key: "Enter" });
      expect(onInsert).not.toHaveBeenCalled();
      expect(screen.queryByRole("option")).not.toBeInTheDocument();

      fireEvent.change(search, { target: { value: latestPattern } });
      await act(async () => finishFirst([firstMatch]));
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      fireEvent.keyDown(search, { key: "Enter", ctrlKey: true });
      expect(onRun).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();

      await waitFor(() =>
        expect(list).toHaveBeenLastCalledWith(
          expect.objectContaining({ regex: true, search: latestPattern }),
        ),
      );
      await act(async () => finishLatest([latestMatch]));
      expect(await option(NEWEST)).toHaveAttribute("aria-selected", "true");
      expect(search).toHaveFocus();
      fireEvent.keyDown(search, { key: "Enter", ctrlKey: true, repeat: true });
      expect(onRun).not.toHaveBeenCalled();
      fireEvent.keyDown(search, { key: "Enter", ctrlKey: true });
      expect(onRun).toHaveBeenCalledExactlyOnceWith(NEWEST);
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      await act(async () => {
        finishFirst([firstMatch]);
        finishLatest([latestMatch]);
      });
    }
  });

  it("inserts the entry that matches what was just typed (Enter)", async () => {
    const { input, option, onInsert } = setup();
    await option(NEWEST);
    fireEvent.change(input(), { target: { value: "UPDATE" } });
    expect(screen.queryByText(NEWEST, { selector: "pre" })).toBeNull();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(UPDATE);
  });

  it("leaves ⌘⌫ to the search field and deletes entries only from the focused list", async () => {
    const { input, option } = setup();
    await option(NEWEST);
    fireEvent.change(input(), { target: { value: "selec" } });
    const notPrevented = fireEvent.keyDown(input(), { key: "Backspace", ctrlKey: true });
    expect(notPrevented).toBe(true);
    await wait(20);
    expect(await ids()).toEqual([4, 3, 2, 1]);

    fireEvent.change(input(), { target: { value: "" } });
    const listbox = screen.getByRole("listbox", { name: "History" });
    act(() => listbox.focus());
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(fireEvent.keyDown(listbox, { key: "Backspace", ctrlKey: true })).toBe(false);
    // Gone from the list at once; deleted for good once the Undo window ends.
    await waitFor(() => expect(screen.queryByText(UPDATE, { selector: "pre" })).toBeNull());
    const remaining = await option("selec * from posts");
    expect(remaining).toHaveAttribute("aria-selected", "true");
    expect(fireEvent.keyDown(listbox, { key: "Backspace", ctrlKey: true, repeat: true })).toBe(
      false,
    );
    expect(remaining).toBeInTheDocument();
    expect(await ids()).toEqual([4, 3, 2, 1]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, HISTORY_UNDO_MS + 50));
    });
    await waitFor(async () => expect(await ids()).toEqual([4, 2, 1]));
  }, 15_000);

  it("brings a deleted entry back with Undo", async () => {
    const { option } = setup();
    const update = await option(UPDATE);
    fireEvent.click(within(update).getByTitle(/^Delete entry/));
    await waitFor(() => expect(screen.queryByText(UPDATE, { selector: "pre" })).toBeNull());
    expect(toast.message).toHaveBeenCalledWith(
      "Deleted the history entry",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
    const [, opts] = toast.message.mock.lastCall as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    act(() => opts.action.onClick());
    expect(await option(UPDATE)).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, HISTORY_UNDO_MS + 50));
    });
    expect(await ids()).toEqual([4, 3, 2, 1]);
  }, 15_000);

  it("waits for the full Undo period before deleting after the sheet goes away", async () => {
    const { option, unmount } = setup();
    const update = await option(UPDATE);
    const remove = vi.spyOn(ipc.history, "delete");
    vi.useFakeTimers();
    try {
      fireEvent.click(within(update).getByTitle(/^Delete entry/));
      unmount();
      await act(() => vi.advanceTimersByTimeAsync(HISTORY_UNDO_MS - 1));
      expect(remove).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(1));
    } finally {
      vi.useRealTimers();
    }
    expect(remove).toHaveBeenCalledExactlyOnceWith([3]);
    await waitFor(async () => expect(await ids()).toEqual([4, 2, 1]));
  });

  it("keeps Undo usable when another editor reopens Query History", async () => {
    const first = setup();
    const update = await first.option(UPDATE);
    fireEvent.click(within(update).getByTitle(/^Delete entry/));
    const [, opts] = toast.message.mock.lastCall as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    await act(async () => first.unmount());

    const next = setup();
    await next.option(NEWEST);
    expect(screen.queryByText(UPDATE, { selector: "pre" })).toBeNull();
    act(() => opts.action.onClick());

    expect(await next.option(UPDATE)).toBeInTheDocument();
    expect(await ids()).toEqual([4, 3, 2, 1]);
  });

  it("restores an entry when its delete fails while a second delete finishes", async () => {
    const { option } = setup();
    const update = await option(UPDATE);
    const newest = await option(NEWEST);
    const removeHistory = ipc.history.delete;
    let rejectDelete!: (error: Error) => void;
    const failing = new Promise<Awaited<ReturnType<typeof removeHistory>>>((_resolve, reject) => {
      rejectDelete = reject;
    });
    const remove = vi
      .spyOn(ipc.history, "delete")
      .mockReturnValueOnce(failing)
      .mockImplementation((ids) => removeHistory(ids));

    vi.useFakeTimers();
    try {
      fireEvent.click(within(update).getByTitle(/^Delete entry/));
      fireEvent.click(within(newest).getByTitle(/^Delete entry/));
      await act(() => vi.advanceTimersByTimeAsync(HISTORY_UNDO_MS));
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(remove.mock.calls).toEqual([[[3]], [[4]]]));
    await waitFor(async () => expect(await ids()).toEqual([3, 2, 1]));
    await act(async () => rejectDelete(new Error("Could not delete the statement")));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not delete the entry", expect.anything()),
    );
    expect(await option(UPDATE)).toBeInTheDocument();
    expect(screen.queryByText(NEWEST, { selector: "pre" })).toBeNull();
  });

  it("only selects on a click, inserts on a double-click and never runs it", async () => {
    const { option, onInsert, onRun, onOpenChange } = setup();
    const users = await option(USERS);
    fireEvent.click(users, { detail: 1 });
    await wait(500);
    // A click selects the entry: nothing is inserted, run or closed.
    expect(users.getAttribute("aria-selected")).toBe("true");
    expect(onInsert).not.toHaveBeenCalled();
    expect(onRun).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(users, { detail: 1 });
    fireEvent.click(users, { detail: 2 });
    fireEvent.doubleClick(users, { detail: 2 });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(USERS);
    expect(onRun).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("ignores the trailing clicks of a slow double-click once the entry was inserted", async () => {
    const { option, onInsert, onRun, reopen } = setup();
    const entry = await option(NEWEST);
    fireEvent.click(entry, { detail: 1 });
    fireEvent.click(entry, { detail: 2 });
    fireEvent.doubleClick(entry, { detail: 2 });
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(NEWEST);
    // More clicks of the gesture while the sheet is closing.
    fireEvent.click(entry, { detail: 3 });
    fireEvent.doubleClick(entry, { detail: 2 });
    fireEvent.keyDown(entry, { key: "Enter", ctrlKey: true });
    await wait(350);
    expect(onInsert).toHaveBeenCalledOnce();
    expect(onRun).not.toHaveBeenCalled();

    // Opened again, it reacts as usual: a double-click inserts (and does not run).
    reopen();
    const again = await option(NEWEST);
    fireEvent.click(again, { detail: 1 });
    fireEvent.click(again, { detail: 2 });
    fireEvent.doubleClick(again, { detail: 2 });
    await wait(350);
    expect(onInsert).toHaveBeenCalledTimes(2);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("runs an entry from its Run button or ⌘↩ only", async () => {
    const { option, input, onInsert, onRun } = setup();
    const entry = await option(UPDATE);
    fireEvent.click(within(entry).getByTestId("history-run"));
    expect(onRun).toHaveBeenCalledExactlyOnceWith(UPDATE);
    expect(onInsert).not.toHaveBeenCalled();
    expect(input()).toBeInTheDocument();
  });

  it("searches with Match Case, Whole Word and Regex, remembered like the History pane's", async () => {
    const { input, option, reopen } = setup();
    await option(NEWEST);
    const list = vi.spyOn(ipc.history, "list");
    const toggle = (name: string) => screen.getByRole("button", { name });
    const shown = () => screen.queryAllByRole("option").length;

    // Match Case: "USERS" no longer finds "users".
    fireEvent.change(input(), { target: { value: "USERS" } });
    await waitFor(() => expect(shown()).toBe(1));
    fireEvent.click(toggle("Match Case"));
    expect(toggle("Match Case")).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(shown()).toBe(0));
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: "USERS", matchCase: true, wholeWord: false }),
      ),
    );
    expect(await screen.findByText("No matches")).toBeInTheDocument();

    // Whole Word: "select" is a word; "selec" is only a prefix of it.
    fireEvent.click(toggle("Match Case"));
    fireEvent.change(input(), { target: { value: "selec" } });
    await waitFor(() => expect(shown()).toBe(4 - 1));
    fireEvent.click(toggle("Whole Word"));
    await waitFor(() => expect(shown()).toBe(1));
    expect(await option("selec * from posts")).toBeInTheDocument();

    // Regex results and validation come from the backend.
    fireEvent.click(toggle("Whole Word"));
    fireEvent.click(toggle("Regex"));
    expect(input()).toHaveAttribute("placeholder", "Search SQL (regex)");
    fireEvent.change(input(), { target: { value: "^update .* id = \\d$" } });
    await waitFor(() => expect(shown()).toBe(1));
    expect(await option(UPDATE)).toBeInTheDocument();
    list.mockClear();
    fireEvent.change(input(), { target: { value: "(" } });
    expect(await screen.findByText("Invalid regular expression")).toBeInTheDocument();
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
    expect(input()).not.toHaveAttribute("aria-controls");
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "(", regex: true }));

    // Remembered (shared with the pane through localStorage) and re-read when the sheet opens.
    expect(JSON.parse(localStorage.getItem(HISTORY_SEARCH_OPTIONS_KEY) ?? "null")).toEqual({
      matchCase: false,
      wholeWord: false,
      regex: true,
    });
    localStorage.setItem(
      HISTORY_SEARCH_OPTIONS_KEY,
      JSON.stringify({ matchCase: true, wholeWord: true, regex: false }),
    );
    reopen();
    await waitFor(() => expect(toggle("Whole Word")).toHaveAttribute("aria-pressed", "true"));
    expect(toggle("Match Case")).toHaveAttribute("aria-pressed", "true");
    expect(toggle("Regex")).toHaveAttribute("aria-pressed", "false");
  });

  it("uses backend regex syntax and reports backend pattern errors without hiding generic failures", async () => {
    const read = ipc.history.list;
    const entries = await read({ limit: 200 });
    const match = entries.find(({ sql }) => sql === NEWEST)!;
    const inlineFlag = "(?i)^SELECT count.*events_big";
    const lookahead = "^select(?=\\s)";
    const unavailable = "^update";
    const list = vi.spyOn(ipc.history, "list").mockImplementation(async (filter = {}) => {
      if (filter.search === inlineFlag) return [match];
      if (filter.search === lookahead)
        throw {
          code: "INVALID_INPUT",
          message: "invalid regular expression: look-around is not supported",
        };
      if (filter.search === unavailable) throw new Error("History is unavailable");
      return read(filter);
    });
    localStorage.setItem(HISTORY_SEARCH_OPTIONS_KEY, JSON.stringify({ regex: true }));
    const { input, option, onRun } = setup();
    await option(UPDATE);

    fireEvent.change(input(), { target: { value: inlineFlag } });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ regex: true, search: inlineFlag }),
      ),
    );
    expect(await option(NEWEST)).toBeInTheDocument();
    expect(screen.queryByText("Invalid regular expression")).not.toBeInTheDocument();

    fireEvent.change(input(), { target: { value: lookahead } });
    expect(await screen.findByText("Invalid regular expression")).toBeInTheDocument();
    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(onRun).not.toHaveBeenCalled();

    fireEvent.change(input(), { target: { value: unavailable } });
    expect(await screen.findByText("Could not load the history")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  describe("connection scope", () => {
    const mine = { profileId: "p-local-pg", connectionName: "Local", database: "tabler_dev" };
    const other = { profileId: "p-other", connectionName: "Staging", database: "app" };

    function scoped(initialScope: typeof mine) {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const onInsert = vi.fn();
      const onRun = vi.fn();
      const view = (scope: typeof mine) => (
        <QueryClientProvider client={qc}>
          <HistorySheet
            tabId="t-scope"
            open
            onOpenChange={vi.fn()}
            onInsert={onInsert}
            onRun={onRun}
            scope={scope}
          />
        </QueryClientProvider>
      );
      const { rerender } = render(view(initialScope));
      return { onInsert, onRun, setScope: (scope: typeof mine) => rerender(view(scope)) };
    }

    it("defaults to this connection and runs its entries", async () => {
      const { onRun } = scoped(mine);
      const entry = (await screen.findByText(UPDATE, { selector: "pre" })).closest<HTMLElement>(
        "[role=option]",
      )!;
      fireEvent.click(within(entry).getByTestId("history-run"));
      expect(onRun).toHaveBeenCalledExactlyOnceWith(UPDATE);
    });

    it("finds this database's older history behind 200 newer entries on the same profile", async () => {
      const { connectionId } = await ipc.connections.connect(mine.profileId);
      const local = "select 42 as history_current_database";
      const execute = (sql: string) =>
        ipc.query.run(connectionId, crypto.randomUUID(), sql, {}, () => {});

      try {
        await execute(local);
        await ipc.connections.switchDatabase(connectionId, "reporting");
        await execute(new Array<string>(200).fill("select 99 as history_reporting;").join("\n"));
        const newest = await ipc.history.list({ profileId: mine.profileId, limit: 200 });
        expect(newest).toHaveLength(200);
        expect(newest.every((entry) => entry.database === "reporting")).toBe(true);

        const { onRun } = scoped(mine);
        const entry = (await screen.findByText(local, { selector: "pre" })).closest<HTMLElement>(
          "[role=option]",
        )!;
        fireEvent.click(within(entry).getByTestId("history-run"));
        expect(onRun).toHaveBeenCalledExactlyOnceWith(local);
        expect(screen.queryByText(/history_reporting/)).not.toBeInTheDocument();
      } finally {
        await ipc.connections.disconnect(connectionId);
      }
    });

    it("refreshes for a database change within the same profile", async () => {
      const base = (await ipc.history.list({ limit: 1 }))[0]!;
      const reporting = { ...base, database: "reporting", sql: "select 'reporting' as qa_scope" };
      const list = vi
        .spyOn(ipc.history, "list")
        .mockImplementation((filter = {}) =>
          Promise.resolve(filter.database === "reporting" ? [reporting] : [base]),
        );
      const { setScope } = scoped(mine);
      await screen.findByText(base.sql, { selector: "pre" });
      setScope({ ...mine, database: "reporting" });
      expect(screen.queryByText(base.sql, { selector: "pre" })).not.toBeInTheDocument();
      await screen.findByText(reporting.sql, { selector: "pre" });
      expect(list).toHaveBeenCalledTimes(2);
    });

    it("lists another connection's entries only under All connections, and never runs them", async () => {
      const { onRun, onInsert } = scoped(other);
      expect(await screen.findByText("No history yet")).toBeInTheDocument();
      expect(screen.queryByRole("listbox", { name: "History" })).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: "Search history" })).not.toHaveAttribute(
        "aria-controls",
      );
      fireEvent.click(screen.getByRole("button", { name: "All connections" }));
      const entry = (await screen.findByText(UPDATE, { selector: "pre" })).closest<HTMLElement>(
        "[role=option]",
      )!;
      fireEvent.click(within(entry).getByTestId("history-run"));
      expect(onRun).not.toHaveBeenCalled();
      expect(onInsert).toHaveBeenCalledExactlyOnceWith(UPDATE);
      expect(toast.message).toHaveBeenCalledWith(
        expect.stringContaining("Inserted without running"),
        expect.objectContaining({ description: expect.stringContaining("Staging / app") }),
      );
    });

    it("only inserts this connection's history while a scoped search refreshes", async () => {
      const base = (await ipc.history.list({ search: null, limit: 1 }))[0]!;
      const local = {
        ...base,
        id: 41,
        profileId: mine.profileId,
        connectionName: mine.connectionName,
        database: mine.database,
        sql: "select 1 as shared_result",
      };
      const foreign = {
        ...local,
        id: 42,
        profileId: other.profileId,
        connectionName: other.connectionName,
        sql: "select 2 as shared_result",
      };
      let reply!: (rows: (typeof local)[]) => void;
      const pending = new Promise<(typeof local)[]>((resolve) => {
        reply = resolve;
      });
      const list = vi
        .spyOn(ipc.history, "list")
        .mockImplementation(({ profileId, search } = {}) => {
          if (profileId === null) return Promise.resolve([foreign, local]);
          return search ? pending : Promise.resolve([local]);
        });
      const { onInsert } = scoped(mine);
      await screen.findByText(local.sql);
      fireEvent.click(screen.getByRole("button", { name: "All connections" }));
      await screen.findByText(foreign.sql);
      const input = screen.getByRole("combobox", { name: "Search history" });
      fireEvent.change(input, { target: { value: "shared_result" } });
      await waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          expect.objectContaining({ profileId: null, search: "shared_result" }),
        ),
      );

      try {
        fireEvent.click(screen.getByRole("button", { name: "All connections" }));
        await waitFor(() =>
          expect(list).toHaveBeenCalledWith(
            expect.objectContaining({ profileId: mine.profileId, search: "shared_result" }),
          ),
        );
        act(() => input.focus());
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onInsert).toHaveBeenCalledExactlyOnceWith(local.sql);
        expect(screen.queryByText(foreign.sql, { selector: "pre" })).toBeNull();
      } finally {
        reply([local]);
      }
    });
  });

  it("badges the statements an MCP client ran", async () => {
    const base = (await ipc.history.list({ search: null, limit: 1 }))[0]!;
    vi.spyOn(ipc.history, "list").mockResolvedValue([
      { ...base, id: 9, sql: "select 9", source: "mcp" },
      { ...base, id: 8, sql: "select 8", source: "editor" },
    ]);
    const { option } = setup();
    const mcp = await option("select 9");
    expect(within(mcp).getByText("MCP")).toBeInTheDocument();
    expect(within(await option("select 8")).queryByText("MCP")).toBeNull();
  });

  it("exposes the list as a combobox popup with the keyboard-active option", async () => {
    const { input, option } = setup();
    await option(NEWEST);
    const listbox = screen.getByRole("listbox", { name: "History" });
    expect(input()).toHaveAttribute("aria-controls", listbox.id);
    expect(input()).toHaveAttribute("aria-expanded", "true");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(4);
    expect(new Set(options.map((o) => o.id)).size).toBe(4);
    expect(input()).toHaveAttribute("aria-activedescendant", options[0]!.id);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(input()).toHaveAttribute("aria-activedescendant", options[1]!.id);
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(options[0]).toHaveAttribute("aria-selected", "false");
    // Only groups (one per day, named after it) inside the listbox, options inside them.
    for (const child of Array.from(listbox.children))
      expect(child).toHaveAttribute("role", "group");
    const today = screen.getByRole("group", { name: "Today" });
    expect(within(today).getAllByRole("option")).toContain(options[0]);
  });
});
