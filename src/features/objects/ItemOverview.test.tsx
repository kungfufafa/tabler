import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyEncoding } from "@/features/connections/encoding";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import * as safety from "@/features/safety/guard";
import { TabContent } from "@/features/tabs/TabContent";
import { ipc, type ConnectionInfo, type DdlPlan, type OverviewItem } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import "./ItemOverview";
import * as apply from "./apply";
import { openItemOverview, overviewParams } from "./store";

const info: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PG",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

const item = (name: string, comment: string | null = null): OverviewItem => ({
  name,
  schema: "public",
  kind: "table",
  estimatedRows: 1200,
  totalSize: 65536,
  dataSize: 49152,
  indexSize: 16384,
  engine: null,
  charset: null,
  collation: null,
  owner: "tabler",
  comment,
});

function renderTab(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={qc}>
      <TabContent />
    </QueryClientProvider>,
  );
}

describe("Item Overview tab", () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null, splits: {} });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(info);
    vi.restoreAllMocks();
  });

  it("opens as a tab of the workspace, once per schema", async () => {
    vi.spyOn(ipc.objects, "overview").mockResolvedValue([
      item("users", "Registered accounts"),
      item("posts"),
    ]);
    openItemOverview({ connectionId: "c1", dialect: "postgres", schema: "public" });
    openItemOverview({ connectionId: "c1", dialect: "postgres", schema: "public" });
    const { tabs } = useTabsStore.getState();
    expect(tabs).toMatchObject([
      { kind: "tool", tool: "overview", title: "Overview: public", params: { schema: "public" } },
    ]);
    renderTab();
    expect(await screen.findByText("Registered accounts")).toBeInTheDocument();
    expect(screen.getAllByText("64 KB").length).toBeGreaterThan(0);
    expect(ipc.objects.overview).toHaveBeenCalledWith("c1", "public");
    // Double-clicking a row opens the item; the overview tab stays.
    fireEvent.doubleClick(screen.getByText("posts"));
    const after = useTabsStore.getState();
    expect(after.tabs.map((t) => t.kind)).toEqual(["tool", "table"]);
    expect(after.tabs.find((t) => t.id === after.activeId)).toMatchObject({
      kind: "table",
      table: { schema: "public", name: "posts" },
    });
  });

  it("opens filtered SQLite rows by keyboard after returning to Item Overview", async () => {
    useConnectionsStore.getState().setInfo({ ...info, driver: "sqlite" });
    vi.spyOn(ipc.objects, "overview").mockResolvedValue([
      { ...item("ledger"), schema: "main" },
      { ...item("invoices"), schema: "main" },
    ]);
    const overview = { connectionId: "c1", dialect: "sqlite", schema: "main" } as const;
    openItemOverview(overview);
    renderTab();
    const user = userEvent.setup();

    const openByKeyboard = async (name: string) => {
      const filter = await screen.findByRole("textbox", { name: "Filter items" });
      await user.clear(filter);
      await user.type(filter, name);
      const row = await screen.findByRole("row", { name: new RegExp(name) });
      act(() => screen.getByRole("button", { name: "comment" }).focus());
      await user.tab();
      expect(row).toHaveFocus();
      const overviewId = useTabsStore.getState().activeId;
      fireEvent.keyDown(row, { key: "Enter", repeat: true });
      fireEvent.keyDown(row, { key: "Enter", isComposing: true });
      expect(useTabsStore.getState().activeId).toBe(overviewId);
      await user.keyboard("{Enter}");
      const { tabs, activeId } = useTabsStore.getState();
      expect(tabs.find((tab) => tab.id === activeId)).toMatchObject({
        kind: "table",
        table: { schema: "main", name },
      });
    };

    await openByKeyboard("ledger");
    act(() => openItemOverview(overview));
    expect(await screen.findByRole("textbox", { name: "Filter items" })).toHaveValue("ledger");
    await openByKeyboard("invoices");
  });

  it("restores only usable params", () => {
    expect(overviewParams({ schema: "public" })).toEqual({ schema: "public" });
    expect(overviewParams({ schema: "" })).toBeNull();
    expect(overviewParams(null)).toBeNull();
  });

  it.each(["postgres", "mysql"] as const)(
    "only offers %s comment editing when the connection can write",
    async (driver) => {
      useConnectionsStore.getState().setInfo({ ...info, driver, readOnly: true });
      vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
      const save = vi.spyOn(apply, "guardedApply").mockResolvedValue({ status: "cancelled" });
      openItemOverview({ connectionId: info.connectionId, dialect: driver, schema: "public" });
      renderTab();

      expect(await screen.findByText("Original comment")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Edit comment of users" })).toBeNull();
      expect(save).not.toHaveBeenCalled();

      const writable = { ...info, driver };
      act(() => useConnectionsStore.getState().setInfo(writable));
      fireEvent.click(screen.getByRole("button", { name: "Edit comment of users" }));
      const input = screen.getByRole("textbox", { name: "Comment of users" });
      fireEvent.change(input, { target: { value: "Updated comment" } });
      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));

      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.any(QueryClient),
        info.connectionId,
        {
          op: "setComment",
          target: { table: { name: "users", schema: "public" }, kind: "table" },
          comment: "Updated comment",
        },
        expect.objectContaining({ info: writable }),
      );
    },
  );

  it("keeps a comment draft when the same connection temporarily becomes read-only", async () => {
    vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
    const plan: DdlPlan = { statements: [], warnings: [], transactional: true };
    const preview = vi.spyOn(ipc.objects, "preview").mockResolvedValue(plan);
    vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
    const save = vi.spyOn(ipc.objects, "apply").mockResolvedValue({
      executed: [],
      failedIndex: null,
      error: null,
      durationMs: 0,
    });
    openItemOverview({ connectionId: info.connectionId, dialect: "postgres", schema: "public" });
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Edit comment of users" }));
    const input = screen.getByRole("textbox", { name: "Comment of users" });
    fireEvent.change(input, { target: { value: "Draft comment" } });

    await act(async () => {
      useConnectionsStore.getState().setInfo({ ...info, readOnly: true });
      fireEvent.blur(input);
    });
    expect(screen.queryByRole("textbox", { name: "Comment of users" })).toBeNull();
    expect(screen.getByText("Original comment")).toBeVisible();
    expect(preview).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    act(() => useConnectionsStore.getState().setInfo(info));
    const resumed = screen.getByRole("textbox", { name: "Comment of users" });
    expect(resumed).toHaveValue("Draft comment");
    fireEvent.keyDown(resumed, { key: "Enter" });
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(
        info.connectionId,
        {
          op: "setComment",
          target: { table: { name: "users", schema: "public" }, kind: "table" },
          comment: "Draft comment",
        },
        { database: "app" },
        plan,
      ),
    );
  });

  it("keeps a comment draft without previewing it while an encoding change is pending", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
    const preview = vi
      .spyOn(ipc.objects, "preview")
      .mockResolvedValue({ statements: [], warnings: [], transactional: true });
    const save = vi.spyOn(ipc.objects, "apply");
    let finishEncoding!: (connection: ConnectionInfo) => void;
    vi.spyOn(ipc.connections, "setEncoding")
      .mockReturnValueOnce(new Promise((resolve) => (finishEncoding = resolve)))
      .mockResolvedValueOnce(info);

    openItemOverview({ connectionId: info.connectionId, dialect: "postgres", schema: "public" });
    renderTab(qc);
    fireEvent.click(await screen.findByRole("button", { name: "Edit comment of users" }));
    const input = screen.getByRole("textbox", { name: "Comment of users" });
    fireEvent.change(input, { target: { value: "Draft while changing encoding" } });

    let change!: Promise<boolean>;
    act(() => {
      change = applyEncoding(qc, info.connectionId, "LATIN1");
    });
    try {
      expect(useConnectionSessionChanges.getState().pending.get(info.connectionId)).toBe(
        "encoding",
      );
      expect(useConnectionsStore.getState().byId[info.connectionId]?.info.readOnly).toBe(false);
      await act(async () => fireEvent.blur(input));
      expect(input).toHaveValue("Draft while changing encoding");
      expect(preview).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        finishEncoding({ ...info, readOnly: true });
        await change;
      });
    }
    expect(screen.queryByRole("textbox", { name: "Comment of users" })).toBeNull();
    expect(screen.getByText("Original comment")).toBeVisible();
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      expect(await applyEncoding(qc, info.connectionId, null)).toBe(true);
    });
    expect(screen.getByRole("textbox", { name: "Comment of users" })).toHaveValue(
      "Draft while changing encoding",
    );
    expect(preview).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["other", "app"] as const)(
    "blocks a pending comment when the database switch sequence ends at %s",
    async (destination) => {
      vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
      const plan: DdlPlan = { statements: [], warnings: [], transactional: true };
      let finishPreview!: (plan: DdlPlan) => void;
      const pendingPreview = new Promise<DdlPlan>((resolve) => {
        finishPreview = resolve;
      });
      const preview = vi
        .spyOn(ipc.objects, "preview")
        .mockReturnValueOnce(pendingPreview)
        .mockResolvedValue(plan);
      const guard = vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
      const save = vi.spyOn(ipc.objects, "apply").mockResolvedValue({
        executed: [],
        failedIndex: null,
        error: null,
        durationMs: 0,
      });
      const switchTo = (database: string) => {
        const { setInfo, setSwitchingDatabase } = useConnectionsStore.getState();
        setSwitchingDatabase(info.connectionId, true);
        setInfo({ ...info, currentDatabase: database });
        setSwitchingDatabase(info.connectionId, false);
      };

      openItemOverview({ connectionId: info.connectionId, dialect: "postgres", schema: "public" });
      renderTab();
      fireEvent.click(await screen.findByRole("button", { name: "Edit comment of users" }));
      const input = screen.getByRole("textbox", { name: "Comment of users" });
      fireEvent.change(input, { target: { value: "First draft" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(preview).toHaveBeenCalledOnce());

      act(() => {
        switchTo("other");
        if (destination === "app") switchTo("app");
      });
      await act(async () => finishPreview(plan));
      expect(guard).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Comment of users" })).toBe(input);
      expect(input).toBeEnabled();
      expect(input).toHaveValue("First draft");

      if (destination === "other") {
        await act(async () => fireEvent.blur(input));
        expect(preview).toHaveBeenCalledOnce();
        expect(guard).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        act(() => switchTo("app"));
      }
      fireEvent.change(input, { target: { value: "Retry on the original database" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(guard).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledExactlyOnceWith(
        info.connectionId,
        {
          op: "setComment",
          target: { table: { name: "users", schema: "public" }, kind: "table" },
          comment: "Retry on the original database",
        },
        { database: "app" },
        plan,
      );
    },
  );

  it("allows a comment to save on blur after the Enter confirmation was canceled", async () => {
    vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
    let cancel!: () => void;
    const pending = new Promise<{ status: "cancelled" }>((resolve) => {
      cancel = () => resolve({ status: "cancelled" });
    });
    const save = vi
      .spyOn(apply, "guardedApply")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({
        status: "done",
        plan: { statements: [], warnings: [], transactional: true },
      });
    openItemOverview({ connectionId: "c1", dialect: "postgres", schema: "public" });
    renderTab();
    const edit = await screen.findByRole("button", { name: "Edit comment of users" });
    fireEvent.click(edit);
    const input = screen.getByRole("textbox", { name: "Comment of users" });
    fireEvent.change(input, { target: { value: "First draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(save).toHaveBeenCalledOnce();

    await act(async () => cancel());
    expect(input).toHaveValue("First draft");
    fireEvent.change(input, { target: { value: "Revised comment" } });
    await act(async () => fireEvent.blur(input));

    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(
      expect.any(QueryClient),
      "c1",
      {
        op: "setComment",
        target: { table: { name: "users", schema: "public" }, kind: "table" },
        comment: "Revised comment",
      },
      expect.objectContaining({ info }),
    );
    expect(screen.queryByRole("textbox", { name: "Comment of users" })).toBeNull();
  });

  it.each(["Enter", "Escape"])(
    "leaves the comment draft in place when IME handles %s",
    async (key) => {
      vi.spyOn(ipc.objects, "overview").mockResolvedValue([item("users", "Original comment")]);
      const save = vi.spyOn(apply, "guardedApply").mockResolvedValue({ status: "cancelled" });
      openItemOverview({ connectionId: "c1", dialect: "postgres", schema: "public" });
      renderTab();
      fireEvent.click(await screen.findByRole("button", { name: "Edit comment of users" }));
      const input = screen.getByRole("textbox", { name: "Comment of users" });
      const comment = "更新したコメント";
      fireEvent.change(input, { target: { value: comment } });

      const allowDefault = fireEvent.keyDown(input, { key, isComposing: true });
      expect(save).not.toHaveBeenCalled();
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue(comment);
      expect(allowDefault).toBe(true);

      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.any(QueryClient),
        "c1",
        expect.objectContaining({ op: "setComment", comment }),
        expect.objectContaining({ info }),
      );
    },
  );
});
