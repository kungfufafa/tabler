import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativeFeature from "@/features/dialogs/nativeFeatureWindow";
import { actions } from "@/features/palette/actions";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { isTableTab, registerWindowWork, useTabsStore } from "@/stores/tabs";
import { DiagramDialog } from "./DiagramDialog";
import { DiagramHost } from "./DiagramHost";
import { closeDiagram, openDiagram, useDiagramStore } from "./store";
import { positionsKey } from "./viewport";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn((_title: string, _options?: unknown): string | number => "toast-id"),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

let info: ConnectionInfo;

async function setup(
  tables: Array<{ schema: string; name: string }> | null = null,
  checkConnection?: () => Promise<boolean>,
) {
  info = await ipc.connections.connect("p-local-pg");
  const store = useConnectionsStore.getState();
  store.add(info);
  store.setActive(info.connectionId);
  store.setCurrentSchema(info.connectionId, "public");
  const request = { connectionId: info.connectionId, schema: "public", tables };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      {checkConnection ? (
        <DiagramDialog
          request={request}
          onClose={() => undefined}
          checkConnection={checkConnection}
          windowed
        />
      ) : (
        <DiagramHost />
      )}
    </QueryClientProvider>,
  );
  if (!checkConnection) act(() => openDiagram(request));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.querySelectorAll("[data-table]").length).toBeGreaterThan(0));
  return { dialog, qc };
}

const card = (dialog: HTMLElement, name: string) =>
  dialog.querySelector<SVGGElement>(`[data-table="${CSS.escape(name)}"]`);
const cards = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll<SVGGElement>("[data-table]")].map((g) => g.dataset.table);
const nameOf = (dialog: HTMLElement, name: string) =>
  card(dialog, name)!.querySelector<SVGTextElement>("[data-table-name]")!;
const canvas = () => screen.getByRole("application", { name: "Diagram canvas" });

/** A press and release on a card without moving: a click. */
function clickCard(dialog: HTMLElement, name: string, init: PointerEventInit = {}) {
  fireEvent.pointerDown(card(dialog, name)!, { button: 0, clientX: 10, clientY: 10, ...init });
  fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
}

beforeEach(() => {
  resetPrefsForTests();
  localStorage.clear();
  useDiagramStore.setState({ request: null, seq: 0 });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
});

afterEach(async () => {
  act(() => closeDiagram());
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
  if (info) await ipc.connections.disconnect(info.connectionId).catch(() => undefined);
});

describe("Diagram", () => {
  it("draws every table of the schema with its relations", async () => {
    const { dialog } = await setup();
    expect(within(dialog).getByText("Diagram — public")).toBeInTheDocument();
    expect(cards(dialog)).toContain("users");
    expect(cards(dialog)).toContain("post_tags");
    expect(cards(dialog)).toHaveLength(12);
    expect(dialog.querySelectorAll("[data-relation]")).toHaveLength(3);
    expect(within(dialog).getByText("12 tables · 3 relations")).toBeInTheDocument();
    // Rows: PK first, the FK column of posts.
    const posts = card(dialog, "posts")!;
    expect(posts.querySelector('[data-column="user_id"]')).not.toBeNull();
  });

  it("keeps Refresh focused so Enter can retry a failed schema refresh", async () => {
    const { dialog } = await setup();
    const refresh = within(dialog).getByRole("button", { name: "Refresh" });
    let failRefresh!: (error: Error) => void;
    const refreshPending = new Promise<never>((_, reject) => (failRefresh = reject));
    const fetchDiagram = vi
      .spyOn(ipc.diagram, "schemaRelations")
      .mockReturnValueOnce(refreshPending);
    const user = userEvent.setup();

    refresh.focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(refresh).toHaveAttribute("aria-disabled", "true"));
    expect(refresh).toHaveFocus();
    expect(refresh).toBeEnabled();
    await user.keyboard("{Enter}{Enter}");
    expect(fetchDiagram).toHaveBeenCalledOnce();

    await act(async () => failRefresh(new Error("Refresh unavailable")));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Refresh unavailable");
    expect(refresh).toHaveFocus();
    expect(refresh).not.toHaveAttribute("aria-disabled", "true");

    await user.keyboard("{Enter}");
    await waitFor(() => expect(fetchDiagram).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByRole("alert")).toBeNull());
  });

  it("keeps the loaded diagram available while the session recovers", async () => {
    const fetchDiagram = vi.spyOn(ipc.diagram, "schemaRelations");
    let failCheck!: (error: Error) => void;
    const checkConnection = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise((_, reject) => (failCheck = reject)))
      .mockResolvedValue(false);
    const { dialog } = await setup(null, checkConnection);
    const refresh = within(dialog).getByRole("button", { name: "Refresh" });
    const store = useConnectionsStore.getState();
    clickCard(dialog, "posts");
    expect(fetchDiagram).toHaveBeenCalledOnce();

    act(() => store.setStatus(info.connectionId, "lost", "Server disconnected"));
    expect(within(dialog).getByText(/Connection lost/)).toBeVisible();
    expect(refresh).toBeDisabled();
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");
    fireEvent.click(refresh);
    fireEvent.doubleClick(nameOf(dialog, "posts"));
    expect(fetchDiagram).toHaveBeenCalledOnce();
    expect(useTabsStore.getState().tabs).toHaveLength(0);

    const check = within(dialog).getByRole("button", { name: "Reconnect" });
    check.focus();
    await userEvent.keyboard("{Enter}");
    expect(checkConnection).toHaveBeenCalledOnce();
    expect(check).toHaveFocus();
    expect(check).toBeEnabled();
    expect(check).toHaveAttribute("aria-disabled", "true");
    act(() => store.setStatus(info.connectionId, "reconnecting"));
    expect(within(dialog).getByRole("button", { name: "Reconnect" })).toBe(check);
    expect(check).toHaveFocus();
    expect(check).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Enter}");
    expect(checkConnection).toHaveBeenCalledOnce();
    await act(async () => {
      store.setStatus(info.connectionId, "lost", "Server disconnected");
      failCheck(new Error("Offline"));
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Connection is still unavailable");
    expect(check).toHaveFocus();
    expect(check).toHaveAttribute("aria-disabled", "false");
    await userEvent.keyboard("{Enter}");
    expect(checkConnection).toHaveBeenCalledTimes(2);
    expect(fetchDiagram).toHaveBeenCalledOnce();
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");

    act(() => store.setStatus(info.connectionId, "reconnecting"));
    expect(within(dialog).getByText(/Reconnecting/)).toBeVisible();
    expect(refresh).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");

    act(() => store.setStatus(info.connectionId, "connected"));
    expect(within(dialog).queryByText(/Reconnecting|Connection lost/)).toBeNull();
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);
    await waitFor(() => expect(fetchDiagram).toHaveBeenCalledTimes(2));
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");
  });

  it("keeps the canvas drawn but waits for the verified replacement schema before opening a table", async () => {
    info = await ipc.connections.connect("p-local-pg");
    const nextId = "verified-diagram-replacement";
    const schema = await ipc.diagram.schemaRelations(info.connectionId, "public");
    const fetchSchema = ipc.diagram.schemaRelations;
    let finishReplacement!: (data: typeof schema) => void;
    const pending = new Promise<typeof schema>((resolve) => (finishReplacement = resolve));
    const fetch = vi.spyOn(ipc.diagram, "schemaRelations").mockImplementation((id, name) => {
      return id === nextId ? pending : fetchSchema(id, name);
    });
    const open = vi.fn();
    const store = useConnectionsStore.getState();
    store.add(info);
    store.setCurrentSchema(info.connectionId, "public");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (connectionId: string) => (
      <QueryClientProvider client={qc}>
        <DiagramDialog
          request={{ connectionId, schema: null, tables: null }}
          onTableOpen={open}
          onClose={() => undefined}
          windowed
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view(info.connectionId));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(card(dialog, "users")).toBeInTheDocument());
    fireEvent.pointerDown(card(dialog, "users")!, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
    fireEvent.pointerUp(window, { clientX: 160, clientY: 130 });
    clickCard(dialog, "users");
    fireEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    const position = card(dialog, "users")!.getAttribute("transform");
    const viewPosition = dialog.querySelector("svg > g")!.getAttribute("transform");

    act(() => {
      store.remove(info.connectionId);
      store.add({ ...info, connectionId: nextId });
      store.setCurrentSchema(nextId, "audit");
      rerender(view(nextId));
    });
    expect(card(dialog, "users")).toHaveAttribute("data-selected", "true");
    expect(card(dialog, "users")).toHaveAttribute("transform", position);
    expect(dialog.querySelector("svg > g")).toHaveAttribute("transform", viewPosition);
    expect(fetch).toHaveBeenCalledWith(nextId, "public");
    fireEvent.doubleClick(nameOf(dialog, "users"));
    expect(open).not.toHaveBeenCalled();

    await act(async () => finishReplacement(schema));
    await waitFor(() => {
      fireEvent.doubleClick(nameOf(dialog, "users"));
      expect(open).toHaveBeenCalledWith({ name: "users", schema: "public" }, "table");
    });
    expect(card(dialog, "users")).toHaveAttribute("data-selected", "true");
    expect(card(dialog, "users")).toHaveAttribute("transform", position);
    expect(dialog.querySelector("svg > g")).toHaveAttribute("transform", viewPosition);
  });

  it("keeps a fallback diagram on its opening database when a switch finishes", async () => {
    info = await ipc.connections.connect("p-local-pg");
    const { connectionId, currentDatabase } = info;
    const store = useConnectionsStore.getState();
    store.add(info);
    store.setCurrentSchema(connectionId, "public");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchDiagram = vi.spyOn(ipc.diagram, "schemaRelations");
    vi.spyOn(nativeFeature, "supportsNativeFeatureWindows").mockReturnValue(true);
    vi.spyOn(nativeFeature, "openNativeFeatureWindow").mockRejectedValue(
      new Error("Could not start native Diagram"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    render(
      <QueryClientProvider client={qc}>
        <DiagramHost />
      </QueryClientProvider>,
    );
    try {
      act(() => openDiagram({ connectionId, schema: "public", tables: null }));
      const dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(card(dialog, "posts")).toBeInTheDocument());
      clickCard(dialog, "posts");
      const search = within(dialog).getByRole("textbox", { name: "Search tables" });
      fireEvent.change(search, { target: { value: "posts" } });

      await act(async () =>
        expect(switchDatabase(qc, connectionId, "postgres")).resolves.toBe(true),
      );
      expect(useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase).toBe(
        "postgres",
      );
      expect(search).toHaveValue("posts");
      expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");
      const refresh = within(dialog).getByRole("button", { name: "Refresh" });
      fireEvent.click(refresh);
      fireEvent.doubleClick(nameOf(dialog, "posts"));
      expect(fetchDiagram).toHaveBeenCalledExactlyOnceWith(connectionId, "public");
      expect(useTabsStore.getState().tabs).toHaveLength(0);
      expect(refresh).toBeDisabled();
      expect(within(dialog).getByText(/Reopen the diagram/)).toBeVisible();

      await act(async () =>
        expect(switchDatabase(qc, connectionId, currentDatabase!)).resolves.toBe(true),
      );
      expect(within(dialog).getByRole("button", { name: "Refresh" })).toBeDisabled();
      act(() => openDiagram({ connectionId, schema: "public", tables: null }));
      const reopened = await screen.findByRole("dialog");
      await waitFor(() => expect(card(reopened, "posts")).toBeInTheDocument());
      expect(within(reopened).getByRole("button", { name: "Refresh" })).toBeEnabled();
      fireEvent.doubleClick(nameOf(reopened, "posts"));
      expect(useTabsStore.getState().tabs.filter(isTableTab)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["match", "different database", "old session", "blocked draft"] as const)(
    "validates the session, database and draft before approving a native table open (%s)",
    async (result) => {
      vi.spyOn(nativeFeature, "supportsNativeFeatureWindows").mockReturnValue(true);
      let resolve!: (result: unknown) => void;
      const reply = new Promise<unknown>((done) => (resolve = done));
      const show = vi.spyOn(nativeFeature, "openNativeFeatureWindow").mockReturnValueOnce(reply);
      info = await ipc.connections.connect("p-local-pg");
      const store = useConnectionsStore.getState();
      store.add(info);
      const stage = vi.fn(() => false);
      const sourceTab =
        result === "blocked draft"
          ? useTabsStore
              .getState()
              .openTable(info.connectionId, { schema: "public", name: "users" })
          : null;
      const stop = sourceTab
        ? registerWindowWork(() => [
            { id: "draft", title: "Unfinished edit", count: 1, tabId: sourceTab, stage },
          ])
        : undefined;
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <DiagramHost />
        </QueryClientProvider>,
      );
      try {
        act(() => openDiagram({ connectionId: info.connectionId, schema: "public", tables: null }));
        await waitFor(() => expect(show).toHaveBeenCalledOnce());
        if (result === "different database")
          act(() => store.setInfo({ ...info, currentDatabase: "archive" }));
        const handle = show.mock.calls[0]![2]!;
        const message = {
          kind: "open-table",
          connectionId: result === "old session" ? "old-id" : info.connectionId,
          database: info.currentDatabase,
          schema: "public",
          name: "posts",
          view: "table",
        };
        await act(async () => expect(handle(message)).resolves.toBe(result === "match"));
        expect(useDiagramStore.getState().request).not.toBeNull();
        expect(show).toHaveBeenCalledOnce();

        if (sourceTab) {
          expect(stage).toHaveBeenCalledOnce();
          expect(useTabsStore.getState().activeId).toBe(sourceTab);
          expect(useTabsStore.getState().tabs).toHaveLength(1);
          stage.mockReturnValue(true);
          await act(async () => expect(handle(message)).resolves.toBe(true));
          expect(stage).toHaveBeenCalledTimes(2);
        }
        const tabs = useTabsStore.getState().tabs.filter(isTableTab);
        expect(tabs.filter((tab) => tab.table.name === "posts")).toHaveLength(
          result === "match" || sourceTab ? 1 : 0,
        );
        await act(async () => resolve(null));
        expect(useDiagramStore.getState().request).toBeNull();
      } finally {
        stop?.();
      }
    },
  );

  it("highlights a selected table's relations and dims the rest", async () => {
    const { dialog } = await setup();
    clickCard(dialog, "posts");
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");
    // Its neighbours stay lit, unrelated tables are dimmed.
    expect(card(dialog, "users")).toHaveAttribute("opacity", "1");
    expect(card(dialog, "post_tags")).toHaveAttribute("opacity", "1");
    expect(card(dialog, "tags")).toHaveAttribute("opacity", "0.65");
    const lines = [...dialog.querySelectorAll<SVGGElement>("[data-relation]")];
    const opacity = (name: string) =>
      lines.find((l) => l.dataset.relation === name)?.getAttribute("opacity");
    expect(opacity("posts_user_id_fkey")).toBe("1");
    expect(opacity("post_tags_tag_id_fkey")).toBe("0.35");
    // ⌘-click adds to the selection; a click on the background clears it.
    clickCard(dialog, "tags", { metaKey: true });
    expect(card(dialog, "tags")).toHaveAttribute("data-selected", "true");
    expect(card(dialog, "posts")).toHaveAttribute("data-selected", "true");
    fireEvent.pointerDown(canvas(), { button: 0, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(window, { clientX: 5, clientY: 5 });
    expect(dialog.querySelectorAll("[data-selected]")).toHaveLength(0);
  });

  it("shows only the selected tables and their neighbours", async () => {
    const user = userEvent.setup();
    const { dialog } = await setup();
    clickCard(dialog, "posts");
    const toggle = within(dialog).getByRole("button", { name: /Selected \+ Neighbors/ });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(cards(dialog).sort()).toEqual(["post_tags", "posts", "users"]);
    expect(within(dialog).getByText("3 of 12 tables · 2 relations")).toBeInTheDocument();
    await user.click(toggle);
    expect(cards(dialog)).toHaveLength(12);
  });

  it("opens the full schema and highlights the connected component from a sidebar table", async () => {
    const { dialog } = await setup([{ schema: "public", name: "tags" }]);
    expect(cards(dialog)).toHaveLength(12);
    expect(card(dialog, "tags")).toHaveAttribute("data-selected", "true");
    expect(card(dialog, "users")).toHaveAttribute("opacity", "1");
    expect(card(dialog, "posts")).toHaveAttribute("opacity", "1");
    expect(card(dialog, "audit_log")).toHaveAttribute("opacity", "0.65");
    expect(within(dialog).getByRole("button", { name: /Selected \+ Neighbors/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    // A background click clears the initial selection.
    fireEvent.pointerDown(canvas(), { button: 0, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(window, { clientX: 5, clientY: 5 });
    expect(cards(dialog)).toHaveLength(12);
    expect(card(dialog, "tags")).not.toHaveAttribute("data-selected");
    clickCard(dialog, "post_tags");
    expect(card(dialog, "post_tags")).toHaveAttribute("data-selected", "true");
    expect(card(dialog, "users")).toHaveAttribute("opacity", "0.65");
  });

  it("starts a multi-table diagram with the requested tables and their neighbours", async () => {
    const { dialog } = await setup([
      { schema: "public", name: "tags" },
      { schema: "public", name: "users" },
    ]);
    expect(cards(dialog).sort()).toEqual(["post_tags", "posts", "tags", "users"]);
    expect(within(dialog).getByRole("button", { name: /Selected \+ Neighbors/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("updates diagram controls and accessible labels with the UI language", async () => {
    const { dialog } = await setup();
    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(within(dialog).getByRole("textbox", { name: "Cari tabel" })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Tata Letak Otomatis" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "Perbesar" })).toBeEnabled();
    expect(within(dialog).getByRole("application", { name: "Kanvas diagram" })).toBeVisible();
    expect(within(dialog).getByText(/12 tabel · \d+ relasi/)).toBeVisible();
  });

  it("selects a card on a click on its name and stays open; double-click opens the table", async () => {
    let { dialog } = await setup();
    // A click on the name is a click on the card: it selects, and the diagram stays.
    fireEvent.pointerDown(nameOf(dialog, "users"), { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    fireEvent.click(nameOf(dialog, "users"));
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(card(dialog, "users")).toHaveAttribute("data-selected", "true");
    expect(useTabsStore.getState().tabs.filter((t) => t.kind !== "query")).toHaveLength(0);

    fireEvent.doubleClick(nameOf(dialog, "users"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    let tab = useTabsStore.getState().tabs[0];
    expect(tab).toMatchObject({ kind: "table", table: { schema: "public", name: "users" } });

    // ⌥ (Alt) + double-click opens the structure.
    act(() => openDiagram({ connectionId: info.connectionId, schema: "public", tables: null }));
    dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(card(dialog, "tags")).not.toBeNull());
    fireEvent.doubleClick(nameOf(dialog, "tags"), { altKey: true });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    tab = useTabsStore.getState().tabs.find((t) => isTableTab(t) && t.table.name === "tags");
    expect(tab).toMatchObject({ kind: "structure" });
    expect(useTabsStore.getState().tabs.filter((t) => t.kind !== "query")).toHaveLength(2);
  });

  it("moves a dragged card and remembers where", async () => {
    const { dialog } = await setup();
    const before = card(dialog, "users")!.getAttribute("transform")!;
    const [, x, y] = before.match(/translate\((-?[\d.]+) (-?[\d.]+)\)/)!.map(Number);
    fireEvent.pointerDown(card(dialog, "users")!, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
    fireEvent.pointerUp(window, { clientX: 160, clientY: 130 });
    expect(card(dialog, "users")).toHaveAttribute("transform", `translate(${x! + 60} ${y! + 30})`);
    // A drag is not a click: no selection.
    expect(card(dialog, "users")).not.toHaveAttribute("data-selected");
    const key = positionsKey(info.profileId, info.currentDatabase, "public");
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(key) ?? "{}").users).toEqual({
        x: x! + 60,
        y: y! + 30,
      }),
    );
    // Auto Layout forgets it, and its message's Undo brings it back.
    fireEvent.click(within(dialog).getByRole("button", { name: /Auto Layout/ }));
    expect(card(dialog, "users")).toHaveAttribute("transform", before);
    expect(localStorage.getItem(key)).toBeNull();
    expect(toast.message).toHaveBeenCalledWith("Tables rearranged", expect.anything());
    const { action } = toast.message.mock.calls[0]![1] as {
      action: { label: string; onClick: () => void };
    };
    expect(action.label).toBe("Undo");
    act(() => action.onClick());
    expect(card(dialog, "users")).toHaveAttribute("transform", `translate(${x! + 60} ${y! + 30})`);
    expect(JSON.parse(localStorage.getItem(key) ?? "{}").users).toEqual({ x: x! + 60, y: y! + 30 });
    // The Undo belongs to this diagram: closing it takes the message away.
    toast.message.mockReturnValue("layout-toast");
    fireEvent.click(within(dialog).getByRole("button", { name: /Auto Layout/ }));
    act(() => closeDiagram());
    expect(toast.dismiss).toHaveBeenCalledWith("layout-toast");
  });

  it.each(["cancelled pointer", "closed diagram"] as const)(
    "keeps the saved layout when a card drag ends with a %s",
    async (ending) => {
      const { dialog } = await setup();
      const original = card(dialog, "users")!.getAttribute("transform");
      const key = positionsKey(info.profileId, info.currentDatabase, "public");
      fireEvent.pointerDown(card(dialog, "users")!, { button: 0, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
      expect(card(dialog, "users")).not.toHaveAttribute("transform", original);

      if (ending === "closed diagram") {
        fireEvent.keyDown(canvas(), { key: "Escape" });
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        fireEvent.pointerUp(window, { clientX: 160, clientY: 130 });
      } else {
        fireEvent.pointerCancel(window);
      }
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(localStorage.getItem(key)).toBeNull();

      if (ending === "closed diagram")
        act(() => openDiagram({ connectionId: info.connectionId, schema: "public", tables: null }));
      const current = await screen.findByRole("dialog");
      await waitFor(() => expect(card(current, "users")).toHaveAttribute("transform", original));
    },
  );

  it.each(["window blur", "lost mouse release", "a new press after a lost release"] as const)(
    "cancels a card drag after %s and accepts the next drag",
    async (interruption) => {
      const { dialog } = await setup();
      const users = card(dialog, "users")!;
      const original = users.getAttribute("transform");
      const key = positionsKey(info.profileId, info.currentDatabase, "public");
      const mouse = { pointerId: 1, pointerType: "mouse" };
      fireEvent.pointerDown(users, { ...mouse, button: 0, buttons: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { ...mouse, buttons: 1, clientX: 160, clientY: 130 });
      expect(users).not.toHaveAttribute("transform", original);

      if (interruption === "window blur") {
        fireEvent.blur(window);
        expect(users).toHaveAttribute("transform", original);
        fireEvent.focus(window);
      }
      if (interruption === "a new press after a lost release") {
        fireEvent.pointerDown(users, {
          ...mouse,
          button: 0,
          buttons: 1,
          clientX: 100,
          clientY: 100,
        });
      } else {
        fireEvent.pointerMove(window, { ...mouse, buttons: 0, clientX: 220, clientY: 170 });
        fireEvent.pointerUp(window, {
          ...mouse,
          button: 0,
          buttons: 0,
          clientX: 220,
          clientY: 170,
        });
      }
      expect(users).toHaveAttribute("transform", original);
      expect(localStorage.getItem(key)).toBeNull();

      if (interruption !== "a new press after a lost release") {
        fireEvent.pointerDown(users, {
          ...mouse,
          button: 0,
          buttons: 1,
          clientX: 100,
          clientY: 100,
        });
      }
      fireEvent.pointerMove(window, { ...mouse, buttons: 1, clientX: 125, clientY: 110 });
      fireEvent.pointerUp(window, { ...mouse, button: 0, buttons: 0, clientX: 125, clientY: 110 });
      const [, x, y] = original!.match(/translate\((-?[\d.]+) (-?[\d.]+)\)/)!.map(Number);
      expect(users).toHaveAttribute("transform", `translate(${x! + 25} ${y! + 10})`);
      expect(JSON.parse(localStorage.getItem(key) ?? "{}").users).toEqual({
        x: x! + 25,
        y: y! + 10,
      });
    },
  );

  it("ignores another pointer during a middle-button pan", async () => {
    const { dialog } = await setup();
    const scene = dialog.querySelector("svg > g");
    const users = card(dialog, "users")!;
    const original = users.getAttribute("transform");
    const mouse = { pointerId: 1, pointerType: "mouse" };
    const otherPointer = { pointerId: 2, pointerType: "touch" };
    fireEvent.pointerDown(canvas(), { ...mouse, button: 1, buttons: 4, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { ...mouse, buttons: 4, clientX: 25, clientY: 30 });
    expect(scene).toHaveAttribute("transform", "translate(15 20) scale(1)");

    fireEvent.pointerDown(users, {
      ...otherPointer,
      button: 0,
      buttons: 1,
      clientX: 20,
      clientY: 20,
    });
    fireEvent.pointerMove(window, { ...otherPointer, buttons: 1, clientX: 70, clientY: 90 });
    fireEvent.pointerCancel(window, otherPointer);
    fireEvent.pointerUp(window, { ...otherPointer, buttons: 0 });
    expect(scene).toHaveAttribute("transform", "translate(15 20) scale(1)");
    fireEvent.pointerMove(window, { ...mouse, buttons: 4, clientX: 40, clientY: 50 });
    fireEvent.pointerUp(window, { ...mouse, button: 1, buttons: 0, clientX: 40, clientY: 50 });
    expect(scene).toHaveAttribute("transform", "translate(30 40) scale(1)");
    expect(users).toHaveAttribute("transform", original);
  });

  it("saves the completed drop without persisting movement in the following drag", async () => {
    const { dialog } = await setup();
    const key = positionsKey(info.profileId, info.currentDatabase, "public");
    const position = (name: string) => {
      const transform = card(dialog, name)!.getAttribute("transform")!;
      const [, x, y] = transform.match(/translate\((-?[\d.]+) (-?[\d.]+)\)/)!.map(Number);
      return { x, y };
    };
    const tagsBefore = position("tags");
    fireEvent.pointerDown(card(dialog, "users")!, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
    fireEvent.pointerUp(window, { clientX: 160, clientY: 130 });
    const usersDropped = position("users");

    fireEvent.pointerDown(card(dialog, "tags")!, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 125 });
    expect(position("tags")).not.toEqual(tagsBefore);
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({
      users: usersDropped,
      tags: tagsBefore,
    });
    fireEvent.pointerCancel(window);
    expect(position("tags")).toEqual(tagsBefore);
  });

  it("pans with the background and the arrow keys, zooms with ⌘+ / ⌘− / ⌘0", async () => {
    const { dialog } = await setup();
    const viewport = () => dialog.querySelector("svg > g")!.getAttribute("transform");
    expect(viewport()).toBe("translate(0 0) scale(1)");
    fireEvent.pointerDown(canvas(), { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(window, { clientX: 30, clientY: 40 });
    fireEvent.pointerUp(window, { clientX: 30, clientY: 40 });
    expect(viewport()).toBe("translate(30 40) scale(1)");
    fireEvent.keyDown(canvas(), { key: "ArrowRight" });
    expect(viewport()).toBe("translate(-18 40) scale(1)");
    fireEvent.keyDown(canvas(), { key: "=", metaKey: true });
    expect(viewport()).toMatch(/scale\(1\.2\)$/);
    expect(within(dialog).getByText("120%")).toBeInTheDocument();
    fireEvent.keyDown(canvas(), { key: "-", metaKey: true });
    fireEvent.keyDown(canvas(), { key: "-", metaKey: true });
    expect(within(dialog).getByText("83%")).toBeInTheDocument();
    fireEvent.keyDown(canvas(), { key: "0", metaKey: true });
    expect(within(dialog).getByText("100%")).toBeInTheDocument();
  });

  it("measures the portalled canvas and fits again after it is panned", async () => {
    const getBounds = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute("aria-label") === "Diagram canvas"
        ? DOMRect.fromRect({ width: 760, height: 530 })
        : getBounds.call(this);
    });
    const { dialog } = await setup();
    const scene = dialog.querySelector("svg > g")!;
    await waitFor(() => expect(scene).not.toHaveAttribute("transform", "translate(0 0) scale(1)"));
    const initialFit = scene.getAttribute("transform");

    fireEvent.keyDown(canvas(), { key: "ArrowRight" });
    expect(scene).not.toHaveAttribute("transform", initialFit);
    fireEvent.click(within(dialog).getByRole("button", { name: "Fit" }));
    expect(scene).toHaveAttribute("transform", initialFit);
  });

  it("pans and zooms by wheel on the mounted canvas", async () => {
    const { dialog } = await setup();
    const scene = dialog.querySelector("svg > g");
    fireEvent.wheel(canvas(), { deltaX: 15, deltaY: 20 });
    expect(scene).toHaveAttribute("transform", "translate(-15 -20) scale(1)");
    fireEvent.wheel(canvas(), { deltaY: -30, ctrlKey: true, clientX: 100, clientY: 100 });
    expect(within(dialog).getByText("135%")).toBeVisible();
  });

  it("⌘F searches, ⌘A selects everything, ⎋ closes", async () => {
    const user = userEvent.setup();
    const { dialog } = await setup();
    fireEvent.keyDown(canvas(), { key: "f", metaKey: true });
    const search = within(dialog).getByRole("textbox", { name: "Search tables" });
    expect(search).toHaveFocus();
    await user.type(search, "post_");
    // post_tags, post_counts, post_counts_mv match; the rest is dimmed.
    expect(card(dialog, "post_tags")).toHaveAttribute("opacity", "1");
    expect(card(dialog, "users")).toHaveAttribute("opacity", "0.65");
    await user.keyboard("{Enter}");
    expect(
      [...dialog.querySelectorAll<SVGGElement>("[data-selected]")].map((g) => g.dataset.table),
    ).toEqual(["post_counts", "post_counts_mv", "post_tags"]);
    // ⎋ in the search clears it first.
    await user.keyboard("{Escape}");
    expect(search).toHaveValue("");
    expect(canvas()).toHaveFocus();
    expect(fireEvent.keyDown(canvas(), { key: "Escape", repeat: true })).toBe(false);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(canvas(), { key: "a", metaKey: true });
    expect(dialog.querySelectorAll("[data-selected]")).toHaveLength(12);
    canvas().focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(useDiagramStore.getState().request).toBeNull();
  });

  it("closes on ⌘W instead of closing the tab behind it", async () => {
    await setup();
    await act(() => actions.run("tab.close"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("exports SVG through the save panel", async () => {
    const user = userEvent.setup();
    const { dialog } = await setup();
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/public-diagram.svg");
    const write = vi.spyOn(ipc.files, "writeText");
    await user.click(within(dialog).getByRole("button", { name: /Export/ }));
    await user.click(await screen.findByRole("menuitem", { name: /SVG…/ }));
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    const [path, svg] = write.mock.calls[0]!;
    expect(path).toBe("/Users/me/Downloads/public-diagram.svg");
    expect(svg).toMatch(/^<\?xml/);
    expect(svg).toContain(">users<");
    expect(toast.success).toHaveBeenCalledWith("Diagram exported", {
      description: "/Users/me/Downloads/public-diagram.svg",
    });
  });

  it("is listed in the palette for the active connection's current schema", async () => {
    info = await ipc.connections.connect("p-local-pg");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <DiagramHost />
      </QueryClientProvider>,
    );
    expect(actions.has("diagram.open")).toBe(false);
    act(() => {
      const store = useConnectionsStore.getState();
      store.add(info);
      store.setActive(info.connectionId);
      store.setCurrentSchema(info.connectionId, "inventory");
    });
    await waitFor(() => expect(actions.has("diagram.open")).toBe(true));
    await act(() => actions.run("diagram.open"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Diagram — inventory")).toBeInTheDocument();
    await waitFor(() => expect(cards(dialog).sort()).toEqual(["items", "stock_movements"]));
  });
});
