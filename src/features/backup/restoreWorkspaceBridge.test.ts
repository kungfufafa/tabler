import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CellDraftTabContext, hasCellDraft } from "@/features/datagrid/useDraftWork";
import { useLockStore } from "@/features/lock/store";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { TableTab } from "@/features/table-tab/TableTab";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import {
  handleLocalRestoreWorkspaceRequest,
  handleRestoreWorkspaceRequest,
  otherRestoreWorkspaces,
  restoreWorkspaceClient,
} from "./restoreWorkspaceBridge";

const target = {
  id: "p-local-pg",
  driver: "postgres" as const,
  connectionIds: ["target", "alias", "other-db"],
};
const reports = { profileId: target.id, database: "reports", connectionIds: target.connectionIds };
const customers = { name: "customers", schema: "public" };

function addConnection(connectionId: string, currentDatabase: string, profileId = target.id) {
  const info: ConnectionInfo = {
    connectionId,
    profileId,
    name: "Workspace Postgres",
    color: null,
    driver: "postgres",
    serverVersion: "17",
    currentDatabase,
    currentUser: null,
    tunnel: null,
    readOnly: false,
  };
  useConnectionsStore.getState().add(info);
}

function stageRow(connectionId: string, table = customers) {
  const tabId = useTabsStore.getState().openTable(connectionId, table);
  useTableTabsStore.getState().update(tabId, {
    staging: insertRow(emptyStaging(), "new:0", []),
  });
  return tabId;
}

afterEach(() => {
  vi.restoreAllMocks();
  useLockStore.setState({ status: "unlocked" });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
});

describe("Restore workspace owner", () => {
  it("carries the whole-profile scope to the owner and peers for checking and refresh", async () => {
    const peerRequest = vi
      .spyOn(ipc.windows, "requestRestoreWorkspacePeers")
      .mockImplementation(async (request) => {
        const { op } = request as { op: string };
        return [{ ok: true, value: op === "pending-edits" ? [] : null }];
      });
    const qc = new QueryClient();
    const scope = { ...target, wholeProfile: true as const };
    const client = restoreWorkspaceClient((request) => handleRestoreWorkspaceRequest(qc, request));
    await expect(
      client.checkPendingEdits(scope, "reports", undefined, "held-target"),
    ).resolves.toEqual([]);
    await client.refreshRestoredDatabase(scope, "reports");
    expect(peerRequest.mock.calls).toEqual([
      [{ ...reports, op: "pending-edits", wholeProfile: true, reservationId: "held-target" }],
      [{ ...reports, op: "refresh-target", wholeProfile: true }],
    ]);
  });

  it("reads only the authority-selected connections showing the target database, including an alias", async () => {
    addConnection("target", "reports");
    addConnection("alias", "reports", "alias-profile");
    addConnection("other-db", "warehouse");
    addConnection("same-profile-other-route", "reports");
    const tabId = stageRow("target");
    const aliasId = stageRow("alias", { ...customers, name: "alias_orders" });
    stageRow("other-db");
    stageRow("same-profile-other-route");
    const get = vi.spyOn(ipc.profiles, "get").mockRejectedValue(new Error("Profile edited"));
    const qc = new QueryClient();
    const client = restoreWorkspaceClient((request) => handleRestoreWorkspaceRequest(qc, request));

    await expect(client.checkPendingEdits(target, "reports")).resolves.toEqual([
      "customers",
      "alias_orders",
    ]);
    useTableTabsStore.getState().update(tabId, { staging: emptyStaging() });
    useTableTabsStore.getState().update(aliasId, { staging: emptyStaging() });
    await expect(client.checkPendingEdits(target, "reports")).resolves.toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  it("invalidates the owner's backend and queries while retaining staged rows", async () => {
    addConnection("target", "reports");
    addConnection("alias", "reports", "alias-profile");
    addConnection("other-db", "warehouse");
    addConnection("other-profile", "reports", "p-prod-pg");
    stageRow("target");
    const qc = new QueryClient();
    const targetKey = schemaKeys.schemas("target");
    const aliasKey = schemaKeys.schemas("alias");
    const otherDbKey = schemaKeys.schemas("other-db");
    const otherProfileKey = schemaKeys.schemas("other-profile");
    const stagedRowsKey = rowKeys.count("target", customers, null, 0);
    for (const key of [targetKey, aliasKey, otherDbKey, otherProfileKey, stagedRowsKey])
      qc.setQueryData(key, []);
    const invalidate = vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
    const client = restoreWorkspaceClient((request) => handleRestoreWorkspaceRequest(qc, request));

    await client.refreshRestoredDatabase(target, "reports");

    expect(invalidate.mock.calls).toEqual([["target"], ["alias"]]);
    expect(qc.getQueryState(targetKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(aliasKey)?.isInvalidated).toBe(true);
    for (const key of [otherDbKey, otherProfileKey, stagedRowsKey])
      expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it("holds a dirty table editor and its loaded rows when a peer refreshes after restore", async () => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    for (const property of ["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const)
      vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800);
    const info = await ipc.connections.connect("p-local-pg");
    const { connectionId } = info;
    const users = { name: "users", schema: "public" };
    useConnectionsStore.getState().add(info);
    const id = useTabsStore.getState().openTable(connectionId, users);
    const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === id);
    if (tab?.kind !== "table") throw new Error("Expected the users table");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      createElement(
        KeyboardProvider,
        null,
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            TooltipProvider,
            null,
            createElement(
              CellDraftTabContext.Provider,
              { value: id },
              createElement(TableTab, { tab }),
            ),
          ),
        ),
      ),
    );
    const request = {
      profileId: info.profileId,
      database: info.currentDatabase,
      connectionIds: [connectionId],
    };
    type Page = Awaited<ReturnType<typeof ipc.browse.rows>>;
    let resolvePage!: (page: Page) => void;
    const heldPage = new Promise<Page>((resolve) => (resolvePage = resolve));
    let reloading: Promise<void> | undefined;
    let original: Page | undefined;
    try {
      const email = await screen.findByText("ayu0@example.com");
      const rowQuery = qc
        .getQueryCache()
        .find({ queryKey: ["rows", connectionId], exact: false, type: "active" })!;
      original = rowQuery.state.data as Page;
      const fetchRows = vi.spyOn(ipc.browse, "rows").mockReturnValueOnce(heldPage);
      act(() => {
        reloading = qc.invalidateQueries({ queryKey: rowQuery.queryKey, exact: true });
      });
      await waitFor(() => expect(fetchRows).toHaveBeenCalledOnce());
      const signal = fetchRows.mock.calls[0]?.[2]?.signal;
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      fireEvent.change(editor, { target: { value: "216" } });
      expect(hasCellDraft(id)).toBe(true);
      await expect(
        handleLocalRestoreWorkspaceRequest(qc, { ...request, op: "pending-edits" }),
      ).resolves.toEqual(["users"]);
      expect(signal?.aborted).toBe(false);

      vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
      await act(async () => {
        await handleLocalRestoreWorkspaceRequest(qc, { ...request, op: "refresh-target" });
        resolvePage({ ...original!, rows: [] });
        await reloading;
      });
      expect(qc.getQueryData<Page>(rowQuery.queryKey)?.rows.length).toBe(original.rows.length);
      expect(signal?.aborted).toBe(true);
      expect(editor).toHaveFocus();
      expect(editor).toHaveValue("216");

      fireEvent.keyDown(editor, { key: "Escape" });
      expect(hasCellDraft(id)).toBe(false);
      fetchRows.mockResolvedValueOnce({ ...original, rows: [] });
      await act(async () => {
        await qc.invalidateQueries({ queryKey: rowQuery.queryKey, exact: true });
      });
      expect(qc.getQueryData<Page>(rowQuery.queryKey)?.rows).toEqual([]);
    } finally {
      if (original) resolvePage(original);
      await reloading;
      view.unmount();
      qc.clear();
      await ipc.connections.disconnect(connectionId);
    }
  });

  it("rejects bad requests and a locked workspace without looking up the profile", async () => {
    const get = vi.spyOn(ipc.profiles, "get");
    const qc = new QueryClient();
    for (const request of [
      { ...reports, op: "unsupported" },
      { ...reports, op: "pending-edits", connectionIds: undefined },
      { ...reports, op: "pending-edits", connectionIds: [""] },
      { ...reports, op: "pending-edits", connectionIds: Array(1) },
      { ...reports, op: "pending-edits", connectionIds: [7] },
    ])
      await expect(handleRestoreWorkspaceRequest(qc, request)).rejects.toThrow(
        "Invalid Restore workspace request",
      );
    await expect(
      handleRestoreWorkspaceRequest(qc, { ...reports, op: "pending-edits", connectionIds: [] }),
    ).resolves.toEqual([]);
    useLockStore.setState({ status: "locked" });
    await expect(
      handleRestoreWorkspaceRequest(qc, {
        op: "pending-edits",
        ...reports,
      }),
    ).rejects.toThrow("Unlock Tabler");
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects invalid or missing owner replies and forwards cancellation", async () => {
    const signal = new AbortController().signal;
    const requestOwner = vi.fn().mockResolvedValue(undefined);
    const client = restoreWorkspaceClient(requestOwner);

    await expect(client.checkPendingEdits(target, "reports", signal)).rejects.toThrow(
      "invalid staged edits response",
    );
    expect(requestOwner).toHaveBeenCalledExactlyOnceWith(
      { op: "pending-edits", ...reports },
      signal,
    );
    await expect(client.refreshRestoredDatabase(target, "reports")).rejects.toThrow(
      "could not confirm the schema refresh",
    );
  });

  it("takes the owner's latest staged edits after all peers reply", async () => {
    addConnection("target", "reports");
    let started!: () => void;
    let respond!: (values: unknown[]) => void;
    const checking = new Promise<void>((resolve) => (started = resolve));
    const reply = new Promise<unknown[]>((resolve) => (respond = resolve));
    vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers").mockImplementation(() => {
      started();
      return reply;
    });
    const qc = new QueryClient();
    const pending = handleRestoreWorkspaceRequest(qc, {
      op: "pending-edits",
      ...reports,
    });
    await checking;
    stageRow("target");
    respond([
      { ok: true, value: ["orders", "customers"] },
      { ok: true, value: [] },
    ]);

    await expect(pending).resolves.toEqual(["customers", "orders"]);
  });

  it("stops an inline wait as soon as the operator cancels", async () => {
    let respond!: (values: unknown[]) => void;
    const reply = new Promise<unknown[]>((resolve) => (respond = resolve));
    vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers").mockReturnValue(reply);
    const controller = new AbortController();
    const reason = new Error("Restore stopped");
    const pending = otherRestoreWorkspaces.checkPendingEdits(target, "reports", controller.signal);
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    respond([{ ok: true, value: [] }]);
  });

  it("still asks peers to refresh after a local refresh failure", async () => {
    addConnection("target", "reports");
    const qc = new QueryClient();
    vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
    vi.spyOn(qc, "invalidateQueries").mockImplementationOnce(() => {
      throw new Error("Could not invalidate local queries.");
    });
    const peers = vi
      .spyOn(ipc.windows, "requestRestoreWorkspacePeers")
      .mockResolvedValue([{ ok: true, value: null }]);
    const request = { op: "refresh-target", ...reports };

    await expect(handleRestoreWorkspaceRequest(qc, request)).rejects.toThrow(
      "Could not invalidate local queries.",
    );
    expect(peers).toHaveBeenCalledExactlyOnceWith(request);
  });
});
