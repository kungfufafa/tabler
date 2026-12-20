import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import * as safety from "@/features/safety/guard";
import { reconnectConnection } from "@/hooks/useConnectionEvents";
import { capsOf } from "@/lib/caps";
import { ipc, type ConnectionInfo, type MetricsQuery, type MetricsResult } from "@/lib/ipc";
import { resetMockMetrics } from "@/lib/ipc/mock/metrics";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { MetricsHost } from "./MetricsHost";
import { MetricsWorkspace } from "./MetricsWorkspace";
import { defaultObject } from "./model";
import { AUTOMATIC_WRITE_REFUSED, WRITE_REFUSED } from "./runner";
import {
  createBoard,
  resetMetricsStoreForTests,
  selectMetricsBoard,
  useMetricsStore,
} from "./store";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let info: ConnectionInfo;
const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");

beforeAll(() => {
  // jsdom lays nothing out: give the canvas a width so its objects are placed.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 952,
  });
});
afterAll(() => {
  if (widthDescriptor) Object.defineProperty(HTMLElement.prototype, "clientWidth", widthDescriptor);
});

beforeEach(async () => {
  resetMockMetrics();
  resetMetricsStoreForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useUiStore.setState({ view: "launcher" });
  info = await ipc.connections.connect("p-local-pg");
  const store = useConnectionsStore.getState();
  store.add(info);
  store.setActive(info.connectionId);
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

/** Opens the Metrics Board through its action (toolbar / View menu / palette) and shows it. */
async function openBoard() {
  render(<MetricsHost />);
  expect(actions.has("metrics.open")).toBe(true);
  await act(() => actions.run("metrics.open"));
  const view = render(<MetricsWorkspace connectionId={info.connectionId} />);
  return view;
}

function metricNumber(value: number): MetricsResult {
  return {
    columns: [{ name: "value", dataType: "integer", kind: "int", nullable: null, table: null }],
    rows: [[{ t: "int", v: value }]],
    truncated: false,
    affected: null,
    durationMs: 1,
    sql: "SELECT 42",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("Metrics workspace", () => {
  it("opens from metrics.open without a tab, and lists the boards", async () => {
    await openBoard();
    await act(() => actions.run("metrics.open"));
    expect(useTabsStore.getState().tabs).toHaveLength(0);
    expect(useUiStore.getState().view).toBe("metrics");
    const list = await screen.findByRole("list", { name: "Boards" });
    const selectedBoard = await within(list).findByRole("button", { name: /Sales overview/ });
    expect(selectedBoard).toHaveAttribute("aria-pressed", "true");
    // The demo board's scoreboards show a number once their queries ran.
    const users = await screen.findByRole("group", { name: "Users" });
    await waitFor(() => expect(within(users).getByText(/^\d[\d,.]*K?$/)).toBeInTheDocument());
  });

  it("filters boards by board name or query without changing the selection", async () => {
    await openBoard();
    const list = within(await screen.findByRole("list", { name: "Boards" }));
    const selected = await list.findByRole("button", { name: /Sales overview/ });
    expect(selected).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      await createBoard(info.profileId, "Traffic", [
        { ...defaultObject("scoreboard", "visitor-count", "Visitor count"), sql: "SELECT 5" },
      ]);
    });
    const search = screen.getByRole("textbox", { name: "Search boards and queries" });
    fireEvent.change(search, { target: { value: "visitor COUNT" } });
    expect(list.getByRole("button", { name: "Traffic" })).toHaveAttribute("aria-pressed", "false");
    expect(list.queryByRole("button", { name: /Sales overview/ })).toBeNull();
    fireEvent.change(search, { target: { value: "Traffic" } });
    expect(list.getByRole("button", { name: "Traffic" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "nonexistent" } });
    expect(list.getByText("No matching boards")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(list.getByRole("button", { name: /Sales overview/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("keeps the selected board when reconnect replaces the verified session", async () => {
    const view = await openBoard();
    await screen.findByRole("button", { name: /Sales overview/ });
    await act(async () => {
      await createBoard(info.profileId, "Reconnect selection");
    });
    await userEvent.click(screen.getByRole("button", { name: "Reconnect selection" }));
    expect(
      screen.getByRole("button", { name: "Reconnect selection", pressed: true }),
    ).toBeVisible();
    const qc = new QueryClient();
    let replacementId: string | null = null;
    try {
      await act(async () => {
        await expect(reconnectConnection(info.connectionId, qc, { force: true })).resolves.toBe(
          "reconnected",
        );
      });
      const { activeId, verifiedReplacement } = useConnectionsStore.getState();
      replacementId = activeId;
      expect(activeId).not.toBe(info.connectionId);
      expect(verifiedReplacement).toEqual({
        previousId: info.connectionId,
        connectionId: activeId,
      });
      view.rerender(<MetricsWorkspace connectionId={activeId!} />);
      expect(
        screen.getByRole("button", { name: "Reconnect selection", pressed: true }),
      ).toBeVisible();
    } finally {
      view.unmount();
      if (replacementId) await ipc.connections.disconnect(replacementId);
      qc.clear();
    }
  });

  it("shows a refused write inside the object", async () => {
    await createBoard(null, "Danger", [
      { ...defaultObject("table", "t1", "Wipe"), sql: "DELETE FROM users" },
    ]);
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Danger/ }));
    const wipe = await screen.findByRole("group", { name: "Wipe" });
    expect(await within(wipe).findByRole("alert")).toHaveTextContent(WRITE_REFUSED);
  });

  it.each(["connection", "database"])(
    "keeps shared-board results and inputs scoped to the %s",
    async (scope) => {
      const board = await createBoard(null, "Shared board", [
        { ...defaultObject("scoreboard", "t", "Scoped result"), sql: "SELECT {{n}} AS scoped" },
        {
          ...defaultObject("input", "in", "Filter"),
          variable: "n",
          defaultValue: "original",
          layout: { x: 6, y: 0, w: 6, h: 2 },
        },
      ]);
      const next = scope === "connection" ? await ipc.connections.connect("p-local-pg") : null;
      const run = ipc.metrics.run;
      const spy = vi.spyOn(ipc.metrics, "run").mockImplementation(async (...args) => {
        if (!sqlOf(args).includes("AS scoped")) return run(...args);
        const database = useConnectionsStore.getState().byId[args[0]]?.info.currentDatabase;
        return metricNumber(
          args[0] === info.connectionId && database === info.currentDatabase ? 101 : 202,
        );
      });
      const view = await openBoard();
      try {
        await userEvent.click(await screen.findByRole("button", { name: /^Shared board/ }));
        const score = () => within(screen.getByRole("group", { name: "Scoped result" }));
        const input = () => screen.getByRole("textbox", { name: "Filter" });
        expect(await score().findByText("101")).toBeInTheDocument();
        fireEvent.change(input(), { target: { value: "draft" } });

        if (next) {
          act(() => {
            useConnectionsStore.getState().add(next);
            selectMetricsBoard(next.connectionId, board.id);
          });
          view.rerender(<MetricsWorkspace connectionId={next.connectionId} />);
        } else {
          act(() =>
            useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "alternate" }),
          );
        }
        expect(score().queryByText("101")).toBeNull();
        expect(input()).toHaveValue("original");
        expect(await score().findByText("202")).toBeInTheDocument();

        if (next) view.rerender(<MetricsWorkspace connectionId={info.connectionId} />);
        else act(() => useConnectionsStore.getState().setInfo(info));
        expect(score().getByText("101")).toBeInTheDocument();
        expect(input()).toHaveValue("draft");
        await userEvent.click(screen.getByRole("button", { name: "Refresh all" }));
        await waitFor(() =>
          expect(
            spy.mock.calls.filter((call) => sqlOf(call).includes("AS scoped")).at(-1)?.[2].values,
          ).toEqual([{ t: "text", v: "draft" }]),
        );
      } finally {
        view.unmount();
        if (next) await ipc.connections.disconnect(next.connectionId);
      }
    },
  );

  it("re-runs a wired object with the input's new value", async () => {
    await createBoard(null, "Search", [
      {
        ...defaultObject("input", "in", "Name"),
        variable: "q",
        defaultValue: "a",
        targets: ["t"],
      },
      {
        ...defaultObject("table", "t", "People"),
        sql: "SELECT id, name FROM users WHERE name LIKE {{q}}",
        refresh: { mode: "event" },
        layout: { x: 0, y: 2, w: 6, h: 6 },
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Search/ }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        info.connectionId,
        expect.any(String),
        expect.objectContaining({ values: [{ t: "text", v: "a" }] }),
        true,
      ),
    );
    const input = within(await screen.findByRole("group", { name: "Name" })).getByRole("textbox");
    fireEvent.change(input, { target: { value: "bob" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(run).toHaveBeenLastCalledWith(
        info.connectionId,
        expect.any(String),
        expect.objectContaining({ values: [{ t: "text", v: "bob" }] }),
        true,
      ),
    );
  });

  it("adds an object in edit mode and opens its settings", async () => {
    await createBoard(null, "Empty");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Empty/ }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Add object" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Scoreboard" }));
    const settings = await screen.findByRole("complementary", { name: "Scoreboard settings" });
    expect(within(settings).getByLabelText("Title")).toHaveValue("Scoreboard 1");
    expect(screen.getByRole("group", { name: "Scoreboard 1" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("complementary", { name: "Scoreboard settings" })).toBeNull();
  });

  it("moves objects on the grid and wires an input with its green dot", async () => {
    const board = await createBoard(null, "Wiring", [
      { ...defaultObject("input", "in", "Name"), variable: "q" },
      {
        ...defaultObject("table", "t", "People"),
        sql: "SELECT 1",
        layout: { x: 0, y: 2, w: 6, h: 6 },
      },
    ]);
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Wiring/ }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const objects = () => useMetricsStore.getState().boards[board.id]!.objects;

    // Drag the table three columns right (a column is 72 px + an 8 px gutter here).
    const table = screen.getByRole("group", { name: "People" });
    fireEvent.pointerDown(table, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 10 + 3 * 80 + 20, clientY: 14 });
    fireEvent.pointerUp(window, { clientX: 10 + 3 * 80 + 20, clientY: 14 });
    expect(objects().find((o) => o.id === "t")!.layout).toEqual({ x: 3, y: 2, w: 6, h: 6 });

    // Drop the input's green dot on the table: wired, and the table refreshes on event.
    const elementFromPoint = vi.fn(() => table);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: elementFromPoint,
    });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Wire Name to an object" }), {
      button: 0,
      clientX: 200,
      clientY: 40,
    });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 200 });
    fireEvent.pointerUp(window, { clientX: 300, clientY: 200 });
    expect(objects().find((o) => o.id === "in")!.targets).toEqual(["t"]);
    expect(objects().find((o) => o.id === "t")!.refresh).toEqual({ mode: "event" });
    expect(toast.info).toHaveBeenCalledWith("“People” now refreshes on event", expect.anything());
  });

  it("creates a board and names it in place", async () => {
    await openBoard();
    await screen.findByRole("button", { name: /^Sales overview/ });
    await userEvent.click(screen.getAllByRole("button", { name: "New Board…" })[0]!);
    const name = await screen.findByRole("textbox", { name: "Board name" });
    expect(name).toHaveValue("Untitled Board");
    await userEvent.clear(name);
    await userEvent.type(name, "Revenue{Enter}");
    expect(await screen.findByRole("button", { name: /^Revenue/ })).toBeInTheDocument();
    // A new board opens in edit mode.
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    await waitFor(() =>
      expect(Object.values(useMetricsStore.getState().boards).map((b) => b.name)).toContain(
        "Revenue",
      ),
    );
  });

  it("imports an encrypted board file after asking for its password", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/encrypted.tablerboard");
    await openBoard();
    await screen.findByRole("button", { name: /^Sales overview/ });
    await userEvent.click(screen.getByRole("button", { name: "More board actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Import Board…" }));
    const dialog = await screen.findByRole("dialog", { name: "Import Board" });
    const password = within(dialog).getByLabelText("Password");
    await userEvent.type(password, "nope{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The file password is wrong",
    );
    await userEvent.clear(password);
    await userEvent.type(password, "secret{Enter}");
    expect(await screen.findByRole("button", { name: /^Imported board/ })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Imported “Imported board”");
  });

  /** The SQL a recorded `ipc.metrics.run` call sent. */
  const sqlOf = (call: unknown[]) => (call[2] as { parts: string[] }).parts.join("");

  it("does not run a write by itself when its board opens or when its timer fires", async () => {
    // What a board file from someone else looks like once imported: a write that is switched on.
    await createBoard(null, "Imported", [
      {
        ...defaultObject("table", "wipe", "Wipe"),
        sql: "DELETE FROM users",
        allowWrites: true,
        refresh: { mode: "interval", seconds: 1 },
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Imported/ }));
    const wipe = await screen.findByRole("group", { name: "Wipe" });
    expect(await within(wipe).findByRole("alert")).toHaveTextContent(AUTOMATIC_WRITE_REFUSED);
    // The timer comes round twice and still nothing is sent for it.
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(run.mock.calls.filter((c) => sqlOf(c).includes("DELETE"))).toEqual([]);
  }, 20_000);

  it("runs that write when the user asks for it with Refresh", async () => {
    await createBoard(null, "Imported", [
      {
        ...defaultObject("table", "wipe", "Wipe"),
        sql: "DELETE FROM users",
        allowWrites: true,
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Imported/ }));
    const wipe = await screen.findByRole("group", { name: "Wipe" });
    await within(wipe).findByRole("alert");
    const writes = () => run.mock.calls.filter((c) => sqlOf(c).includes("DELETE"));
    expect(writes()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Refresh all" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![2]).toMatchObject({ allowWrites: true });
    await waitFor(() => expect(within(wipe).queryByRole("alert")).toBeNull());
  });

  it("does not run a write when a dropdown that settles on open refreshes it", async () => {
    await createBoard(null, "Chained", [
      {
        ...defaultObject("dropdown", "dd", "Role"),
        variable: "role",
        options: [{ value: "admin", label: "Admin" }],
        targets: ["wipe"],
      },
      {
        ...defaultObject("table", "wipe", "Wipe"),
        sql: "DELETE FROM users WHERE role = {{role}}",
        allowWrites: true,
        refresh: { mode: "event" },
        layout: { x: 0, y: 2, w: 6, h: 6 },
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Chained/ }));
    const wipe = await screen.findByRole("group", { name: "Wipe" });
    expect(await within(wipe).findByRole("alert")).toHaveTextContent(AUTOMATIC_WRITE_REFUSED);
    expect(run.mock.calls.filter((c) => sqlOf(c).includes("DELETE"))).toEqual([]);
  });

  it("only runs an event-wired write when a button requests it", async () => {
    await createBoard(null, "Write triggers", [
      {
        ...defaultObject("input", "in", "Value"),
        variable: "n",
        defaultValue: "1",
        targets: ["t"],
      },
      {
        ...defaultObject("button", "go", "Apply"),
        targets: ["t"],
        layout: { x: 6, y: 0, w: 6, h: 2 },
      },
      {
        ...defaultObject("table", "t", "Write result"),
        sql: "UPDATE users SET id = id WHERE id = {{n}}",
        allowWrites: true,
        refresh: { mode: "event" },
        layout: { x: 0, y: 3, w: 6, h: 4 },
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Write triggers/ }));
    const object = await screen.findByRole("group", { name: "Write result" });
    await within(object).findByRole("alert");
    const input = screen.getByRole("textbox", { name: "Value" });
    fireEvent.change(input, { target: { value: "2" } });
    await act(async () => void fireEvent.keyDown(input, { key: "Enter" }));
    const writes = () => run.mock.calls.filter((call) => sqlOf(call).includes("UPDATE"));
    expect(writes()).toHaveLength(0);

    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![2].values).toEqual([{ t: "text", v: "2" }]);
  });

  it("refreshes the objects wired to a button when it is clicked", async () => {
    await createBoard(null, "Buttons", [
      { ...defaultObject("button", "go", "Reload"), targets: ["t"] },
      {
        ...defaultObject("table", "t", "People"),
        sql: "SELECT id, name FROM users WHERE id > 0",
        refresh: { mode: "event" },
        layout: { x: 0, y: 2, w: 6, h: 6 },
      },
    ]);
    const run = vi.spyOn(ipc.metrics, "run");
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Buttons/ }));
    const people = () => run.mock.calls.filter((c) => sqlOf(c).includes("WHERE id > 0"));
    await waitFor(() => expect(people()).toHaveLength(1));
    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
    await waitFor(() => expect(people()).toHaveLength(2));
    // The button has no query of its own: nothing else ran for it.
    expect(run.mock.calls.filter((c) => sqlOf(c) === "")).toEqual([]);
  });

  it.each(["direct", "wired"])("coalesces repeated clicks during a %s write", async (kind) => {
    const sql = "UPDATE users SET id = id WHERE id = 1";
    const button = {
      ...defaultObject("button", "apply", "Submit change"),
      sql: kind === "direct" ? sql : "",
      allowWrites: true,
      targets: kind === "wired" ? ["target"] : [],
    };
    await createBoard(null, "Button writes", [
      button,
      ...(kind === "wired"
        ? [
            {
              ...defaultObject("scoreboard", "target", "Write result"),
              sql,
              allowWrites: true,
              refresh: { mode: "event" as const },
              layout: { x: 6, y: 0, w: 6, h: 3 },
            },
          ]
        : []),
    ]);
    const response = deferred<MetricsResult>();
    const run = ipc.metrics.run;
    const spy = vi
      .spyOn(ipc.metrics, "run")
      .mockImplementation((...args) => (sqlOf(args) === sql ? response.promise : run(...args)));
    const writes = () => spy.mock.calls.filter((call) => sqlOf(call) === sql);
    const view = await openBoard();
    try {
      await userEvent.click(await screen.findByRole("button", { name: /^Button writes/ }));
      let click: HTMLElement;
      if (kind === "direct") {
        await userEvent.click(screen.getByRole("button", { name: "Edit" }));
        fireEvent.focus(screen.getByRole("group", { name: "Submit change" }));
        const inspector = await screen.findByRole("complementary", { name: "Button settings" });
        click = within(inspector).getByRole("button", { name: "Click" });
      } else {
        const target = screen.getByRole("group", { name: "Write result" });
        await within(target).findByRole("alert");
        click = screen.getByRole("button", { name: "Submit change" });
      }
      fireEvent.click(click);
      await waitFor(() => expect(writes()).toHaveLength(1));
      if (kind === "direct") expect(click).toBeDisabled();
      fireEvent.click(click);
      await act(async () => response.resolve({ ...metricNumber(1), affected: 1 }));
      expect(writes()).toHaveLength(1);
      fireEvent.click(click);
      await waitFor(() => expect(writes()).toHaveLength(2));
    } finally {
      view.unmount();
      response.resolve(metricNumber(1));
    }
  });

  it("does not dispatch a write approved by Safe Mode after its board closes", async () => {
    const sql = "UPDATE users SET id = id WHERE id = 1";
    await createBoard(null, "Guarded board", [
      { ...defaultObject("button", "apply", "Submit change"), sql, allowWrites: true },
    ]);
    const confirmation = deferred<boolean>();
    const guard = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(confirmation.promise);
    const run = vi.spyOn(ipc.metrics, "run");
    const view = await openBoard();
    try {
      await userEvent.click(await screen.findByRole("button", { name: /^Guarded board/ }));
      await userEvent.click(screen.getByRole("button", { name: "Submit change" }));
      expect(guard).toHaveBeenCalledOnce();
      view.unmount();
      await act(async () => confirmation.resolve(true));
      expect(run.mock.calls.filter((call) => sqlOf(call) === sql)).toHaveLength(0);
    } finally {
      view.unmount();
      confirmation.resolve(false);
    }
  });

  it("gives every object a query timeout setting that the run sends", async () => {
    await createBoard(null, "Slow", [
      {
        ...defaultObject("table", "t", "People"),
        sql: "SELECT id, name FROM users WHERE id > 0",
      },
    ]);
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Slow/ }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.focus(await screen.findByRole("group", { name: "People" }));
    const settings = await screen.findByRole("complementary", { name: "Data table settings" });
    const timeout = within(settings).getByLabelText("Query timeout");
    // Boards from before the setting existed run with 60 s.
    expect(timeout).toHaveValue(60);
    const stored = () =>
      Object.values(useMetricsStore.getState().boards)
        .find((b) => b.name === "Slow")!
        .objects.find((o) => o.id === "t")!.timeoutSecs;
    expect(stored()).toBe(60);

    fireEvent.change(timeout, { target: { value: "90" } });
    expect(stored()).toBe(90);
    // Out of range: the nearest valid value when the box is left.
    fireEvent.change(timeout, { target: { value: "3" } });
    expect(stored()).toBe(90);
    fireEvent.blur(timeout);
    expect(timeout).toHaveValue(5);
    expect(stored()).toBe(5);
    fireEvent.change(timeout, { target: { value: "9000" } });
    fireEvent.blur(timeout);
    expect(timeout).toHaveValue(600);
    expect(stored()).toBe(600);
    fireEvent.change(timeout, { target: { value: "" } });
    fireEvent.blur(timeout);
    expect(timeout).toHaveValue(600);

    fireEvent.change(timeout, { target: { value: "45" } });
    const run = vi.spyOn(ipc.metrics, "run");
    await userEvent.click(within(settings).getByRole("button", { name: /^Run/ }));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.calls.at(-1)![2]).toMatchObject({ timeoutSecs: 45 });
  });

  it("shows a timed out query inside its object", async () => {
    await createBoard(null, "Timeouts", [
      {
        ...defaultObject("table", "default", "Default limit"),
        sql: "SELECT pg_sleep(100)",
        allowWrites: true,
      },
      {
        ...defaultObject("table", "short", "Short limit"),
        sql: "SELECT pg_sleep(50)",
        allowWrites: true,
        timeoutSecs: 5,
        layout: { x: 6, y: 0, w: 6, h: 6 },
      },
    ]);
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Timeouts/ }));
    const long = await screen.findByRole("group", { name: "Default limit" });
    expect(await within(long).findByRole("alert")).toHaveTextContent("Query timed out after 60 s");
    const short = await screen.findByRole("group", { name: "Short limit" });
    expect(await within(short).findByRole("alert")).toHaveTextContent("Query timed out after 5 s");
  });

  it("cancels the queries still running when leaving the metrics workspace", async () => {
    await createBoard(null, "Long runs", [
      {
        ...defaultObject("table", "t", "People"),
        sql: "SELECT id, name FROM users WHERE id > 0",
        timeoutSecs: 300,
      },
    ]);
    // A query that never answers on its own: only the backend's timeout or a cancel ends it.
    const run = vi.spyOn(ipc.metrics, "run").mockImplementation(() => new Promise(() => {}));
    const cancel = vi.spyOn(ipc.query, "cancel").mockResolvedValue(undefined);
    const view = await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Long runs/ }));
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]![2]).toMatchObject({ timeoutSecs: 300 });
    expect(cancel).not.toHaveBeenCalled();
    view.unmount();
    expect(cancel).toHaveBeenCalledOnce();
    const queryId = run.mock.calls[0]![1];
    expect(queryId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(cancel).toHaveBeenCalledWith(info.connectionId, queryId, true);
  });

  it("ignores a query failure from before a board was closed and reopened", async () => {
    const sql = "SELECT 42 AS changing_score";
    await createBoard(null, "Changing count", [
      { ...defaultObject("scoreboard", "score", "Active result"), sql },
    ]);
    const stale = deferred<MetricsResult>();
    const fresh = deferred<MetricsResult>();
    const run = ipc.metrics.run;
    let attempts = 0;
    const spy = vi.spyOn(ipc.metrics, "run").mockImplementation((...args) => {
      if (sqlOf(args) !== sql) return run(...args);
      return ++attempts === 1 ? stale.promise : fresh.promise;
    });
    const matching = () => spy.mock.calls.filter((call) => sqlOf(call) === sql);
    const view = await openBoard();
    try {
      await userEvent.click(await screen.findByRole("button", { name: /^Changing count/ }));
      await waitFor(() => expect(matching()).toHaveLength(1));
      view.rerender(<></>);
      view.rerender(<MetricsWorkspace connectionId={info.connectionId} />);
      await waitFor(() => expect(matching()).toHaveLength(2));
      await act(async () => fresh.resolve(metricNumber(202)));
      const object = within(screen.getByRole("group", { name: "Active result" }));
      expect(object.getByText("202")).toBeInTheDocument();
      await act(async () => stale.reject(new Error("Older query failed")));
      expect(object.queryByRole("alert")).toBeNull();
      expect(object.getByText("202")).toBeInTheDocument();
    } finally {
      view.unmount();
      stale.resolve(metricNumber(101));
      fresh.resolve(metricNumber(202));
    }
  });

  it("refuses a read that calls a function with side effects unless data changes are allowed", async () => {
    await createBoard(null, "Functions", [
      { ...defaultObject("table", "t", "Counter"), sql: "SELECT nextval('orders_id_seq')" },
    ]);
    await openBoard();
    await userEvent.click(await screen.findByRole("button", { name: /^Functions/ }));
    const counter = await screen.findByRole("group", { name: "Counter" });
    expect(await within(counter).findByRole("alert")).toHaveTextContent(
      "calls a function that changes data",
    );
  });

  it("refuses every advisory-lock function unless data changes are allowed", async () => {
    // The whole family, as the backend's deny-list has it: each takes or releases a lock on the
    // worker connection (the shared and `try` forms too).
    const family = [
      "pg_advisory_lock",
      "pg_advisory_lock_shared",
      "pg_advisory_xact_lock",
      "pg_advisory_xact_lock_shared",
      "pg_try_advisory_lock",
      "pg_try_advisory_lock_shared",
      "pg_try_advisory_xact_lock",
      "pg_try_advisory_xact_lock_shared",
      "pg_advisory_unlock",
      "pg_advisory_unlock_shared",
      "pg_advisory_unlock_all",
    ];
    const query = (sql: string, allowWrites: boolean): MetricsQuery => ({
      parts: [sql],
      values: [],
      allowWrites,
      maxRows: 10,
    });
    for (const name of family) {
      const sql = name.endsWith("_all") ? `SELECT ${name}()` : `SELECT ${name}(1)`;
      await expect(
        ipc.metrics.run(info.connectionId, `q-${name}`, query(sql, false)),
        name,
      ).rejects.toMatchObject({
        message: expect.stringContaining("calls a function that changes data"),
      });
      // With "Allow data changes" on it runs.
      await expect(
        ipc.metrics.run(info.connectionId, `q-${name}-ok`, query(sql, true)),
        name,
      ).resolves.toBeTruthy();
    }
  });

  it("refuses a side-effect call written so that a keyword scan misses it", async () => {
    // What the server still runs as the function: MySQL executable comments (the end of the
    // comment, the version number glued to the name) and PostgreSQL Unicode-escaped names.
    const query = (sql: string, allowWrites: boolean): MetricsQuery => ({
      parts: [sql],
      values: [],
      allowWrites,
      maxRows: 10,
    });
    const refused = { message: expect.stringContaining("changes data") };
    const mysql = await ipc.connections.connect("p-shop-mysql");
    const cases: [ConnectionInfo, string[]][] = [
      [
        mysql,
        [
          "SELECT SLEEP/*!*/(1)",
          "SELECT /*!50000 GET_LOCK*/('a', 10)",
          "SELECT /*!SLEEP*/(1)",
          "SELECT /*!50000SLEEP*/(1)",
          "SELECT /*M!100000 SETVAL*/(s, 10)",
          "SELECT NEXT /*!*/ VALUE FOR s",
        ],
      ],
      [
        info,
        [
          String.raw`SELECT U&"set\0076al"('s', 1)`,
          String.raw`SELECT U&"pg_\+000074erminate_backend"(1)`,
          String.raw`SELECT U&"set!0076al" UESCAPE '!'('s', 1)`,
          String.raw`SELECT U&"set!0076al" UESCAPE $$!$$('s', 1)`,
          String.raw`SELECT U&"set\zval"('s', 1)`,
          "SELECT \"setval\"('s', 1)",
        ],
      ],
    ];
    for (const [connection, list] of cases) {
      for (const sql of list) {
        await expect(
          ipc.metrics.run(connection.connectionId, "q-hidden", query(sql, false)),
          sql,
        ).rejects.toMatchObject(refused);
        await expect(
          ipc.metrics.run(connection.connectionId, "q-hidden-ok", query(sql, true)),
          sql,
        ).resolves.toBeTruthy();
      }
    }
    // Names that only look like it are not calls.
    for (const sql of [
      String.raw`SELECT U&"abs"(1), U&"l\0065ngth"('abc')`,
      String.raw`SELECT U&"d\0061ta" FROM users`,
      "SELECT 1 /* sleeping(1) */",
    ])
      await expect(
        ipc.metrics.run(info.connectionId, "q-plain", query(sql, false)),
        sql,
      ).resolves.toBeTruthy();
  });

  it("cancels a write that outlives its query timeout too", async () => {
    const write = (timeoutSecs?: number): MetricsQuery => ({
      parts: ["UPDATE users SET name = 'x' WHERE pg_sleep(100) IS NOT NULL"],
      values: [],
      allowWrites: true,
      maxRows: 10,
      ...(timeoutSecs === undefined ? {} : { timeoutSecs }),
    });
    await expect(ipc.metrics.run(info.connectionId, "w-default", write())).rejects.toMatchObject({
      message: "Query timed out after 60 s",
    });
    await expect(ipc.metrics.run(info.connectionId, "w-short", write(5))).rejects.toMatchObject({
      message: "Query timed out after 5 s",
    });
    // A write that is quick enough is not disturbed.
    const quick: MetricsQuery = { ...write(), parts: ["UPDATE users SET name = 'x'"] };
    await expect(ipc.metrics.run(info.connectionId, "w-quick", quick)).resolves.toMatchObject({
      affected: 1,
    });
  });

  it("imports boards with 'Allow data changes' switched off", async () => {
    const out = await ipc.metrics.importBoards("/Users/me/shared.tablerboard", null, "p-local-pg");
    const objects = out.boards[0]!.objects as Array<{ allowWrites: unknown }>;
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.every((o) => o.allowWrites === false)).toBe(true);
  });
});

describe("Metrics workspace of a session without a core dialect", () => {
  it("refuses a Redshift session, naming its database, and runs nothing as PostgreSQL", async () => {
    const run = vi.spyOn(ipc.metrics, "run");
    const caps = capsOf(info);
    useConnectionsStore.getState().add({
      ...info,
      connectionId: "rs",
      capabilities: { ...caps, flavor: "redshift", dialect: "redshift" },
    });
    render(<MetricsWorkspace connectionId="rs" />);
    expect(
      await screen.findByText("Metrics boards is not available for Amazon Redshift connections"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "Boards" })).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a session that does not offer boards, even with a core dialect", async () => {
    const caps = capsOf(info);
    useConnectionsStore.getState().add({
      ...info,
      connectionId: "nb",
      capabilities: { ...caps, features: caps.features.filter((f) => f !== "metrics") },
    });
    render(<MetricsWorkspace connectionId="nb" />);
    expect(
      await screen.findByText("Metrics boards is not available for PostgreSQL connections"),
    ).toBeInTheDocument();
  });
});
