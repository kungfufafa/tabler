import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { profileKeys } from "@/features/connections/useConnections";
import { emptyStaging, insertRow } from "@/features/staging/model";
import type { ConnectionInfo } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { installQueryTabLifecycle } from "@/features/editor/lifecycle";
import { updateQueryTab } from "@/stores/queryTabs";
import { unsavedCount, useTabsStore } from "@/stores/tabs";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

const info = (connectionId: string, name: string, database: string): ConnectionInfo => ({
  connectionId,
  profileId: `p-${connectionId}`,
  name,
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: database,
  currentUser: "me",
  tunnel: null,
  readOnly: false,
});

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
});

describe("UnsavedChangesDialog", () => {
  it("tells equal titles apart by connection, database and environment tag", () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("c1", "Staging PG", "app"));
    conns.add(info("c2", "Prod PG", "billing"));
    const qc = new QueryClient();
    qc.setQueryData(profileKeys.all, [
      profile({ id: "p-c2", name: "Prod PG", driver: "postgres" }, "production"),
    ]);
    const tabs = useTabsStore.getState();
    for (const c of ["c1", "c2"]) {
      const id = tabs.openTable(c, { schema: "public", name: "users" });
      useTableTabsStore.getState().update(id, { staging: insertRow(emptyStaging(), "n", []) });
    }
    render(
      <QueryClientProvider client={qc}>
        <UnsavedChangesDialog />
      </QueryClientProvider>,
    );
    act(
      () =>
        void useTabsStore.getState().requestClose(useTabsStore.getState().tabs.map((t) => t.id)),
    );
    const owners = [...document.querySelectorAll('[data-slot="dirty-owner"]')].map(
      (el) => el.textContent,
    );
    expect(owners[0]).toContain("Staging PG · app");
    expect(owners[1]).toContain("Prod PG · billing");
    expect(owners[1]?.toLowerCase()).toContain("production");
    expect(screen.getAllByText("users")).toHaveLength(2);
  });

  it("asks before closing a tab whose query is still running, and labels it so", () => {
    installQueryTabLifecycle();
    const q = useTabsStore.getState().newQuery("c1");
    updateQueryTab(q, { plan: { status: "running" } as never });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UnsavedChangesDialog />
      </QueryClientProvider>,
    );
    act(() => void useTabsStore.getState().requestClose([q]));
    expect(screen.getByText("Stop 1 running query?")).toBeInTheDocument();
    expect(screen.getByText(/is still running; this stops it/)).toBeInTheDocument();
    // Finishing the run clears it: the same close now goes through.
    act(() => useTabsStore.getState().cancelClose());
    act(() => updateQueryTab(q, { plan: null }));
    expect(unsavedCount(useTabsStore.getState().tabs[0]!)).toBe(0);
  });
});
