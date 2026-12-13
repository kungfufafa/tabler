import { beforeEach, describe, expect, it, vi } from "vitest";
import { setCommitting } from "@/features/commit/store";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import type { DdlOp } from "@/lib/ipc";
import {
  canGoBack,
  canGoForward,
  dirtyTabs,
  focusedGroup,
  groupTabs,
  isTableTab,
  maxQueryNumber,
  onConfirmedClose,
  pickNeighbour,
  registerConnectionWork,
  registerRunningSource,
  registerUnsavedSource,
  registerWindowWork,
  setWindowCloseHooks,
  unsavedCount,
  useTabsStore,
  workspaceTabs,
  type Tab,
} from "./tabs";
import { newFilterRow, useTableTabsStore } from "./tableTabs";

const users = { schema: "public", name: "users" };
const posts = { schema: "public", name: "posts" };
const orders = { schema: "public", name: "orders" };

const ids = () => useTabsStore.getState().tabs.map((t) => t.id);
const state = () => useTabsStore.getState();
const tabOf = (id: string) => state().tabs.find((t) => t.id === id)!;
const previewOf = (id: string) => {
  const tab = tabOf(id);
  return tab.kind === "query" ? undefined : tab.preview;
};

/** Stages `n` DDL ops (table renames, enough for counting) on a table's tab. */
function stageDdl(tabId: string, n: number) {
  for (let i = 0; i < n; i++)
    useStructureStore
      .getState()
      .stage(tabId, (ops): DdlOp[] => [
        ...ops,
        { op: "renameTable", table: users, newName: `u${i}` },
      ]);
}

/** Stages `n` inserted rows on a table tab. */
function stage(tabId: string, n: number) {
  let staging = emptyStaging();
  for (let i = 0; i < n; i++) staging = insertRow(staging, `new:${i}`, []);
  useTableTabsStore.getState().update(tabId, { staging });
}

describe("tabs store", () => {
  beforeEach(() => {
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      queryCounter: 0,
      closeRequest: null,
      history: [],
      historyIndex: -1,
      splits: {},
    });
    useTableTabsStore.setState({ slices: {} });
    useStructureStore.setState({ byTab: {} });
  });

  it("keeps one tab per table and connection, switching its view in place", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", users);
    const c = s.openTable("c1", users, "structure");
    const d = s.openTable("c2", users);
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(tabOf(a).kind).toBe("structure");
    expect(d).not.toBe(a);
    expect(state().tabs).toHaveLength(2);
    expect(state().activeId).toBe(d);
    expect(s.openTable("c1", users)).toBe(a);
    expect(tabOf(a).kind).toBe("table");
    expect(state().activeId).toBe(a);
  });

  it("openTable with newTab opens several tabs of one table, each with its own state", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", users, "table", { newTab: true });
    const c = s.openTable("c1", users, "table", { newTab: true });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(ids()).toEqual([a, b, c]);
    for (const id of [a, b, c])
      expect(tabOf(id)).toMatchObject({ kind: "table", table: users, connectionId: "c1" });
    expect(previewOf(b)).toBeUndefined();
    expect(state().activeId).toBe(c);
    // Per-tab state is keyed by the tab: filtering one leaves the others alone.
    useTableTabsStore.getState().update(b, { filters: [newFilterRow("id", "eq", "1")] });
    expect(useTableTabsStore.getState().slices[a]?.filters ?? []).toEqual([]);
    expect(useTableTabsStore.getState().slices[c]?.filters ?? []).toEqual([]);
    // Without newTab the default call still reuses (the first of) them and re-activates it.
    expect(s.openTable("c1", users)).toBe(a);
    expect(ids()).toHaveLength(3);
    expect(state().activeId).toBe(a);
    // Another connection is its own world.
    expect(s.openTable("c2", users, "table", { newTab: true })).not.toBe(a);
    expect(ids()).toHaveLength(4);
  });

  it("newTab never reuses or replaces a preview tab, and is never a preview itself", () => {
    const s = state();
    const p = s.openTable("c1", users, "table", { preview: true });
    expect(previewOf(p)).toBe(true);
    const b = s.openTable("c1", users, "table", { newTab: true });
    expect(b).not.toBe(p);
    expect(ids()).toEqual([p, b]);
    expect(previewOf(p)).toBe(true);
    expect(previewOf(b)).toBeUndefined();
    // newTab wins over preview: still a pinned tab of its own, the preview tab stays.
    const c = s.openTable("c1", posts, "table", { newTab: true, preview: true });
    expect(ids()).toEqual([p, b, c]);
    expect(previewOf(c)).toBeUndefined();
    expect(previewOf(p)).toBe(true);
    // The next preview open still replaces the preview tab in place.
    const d = s.openTable("c1", orders, "table", { preview: true });
    expect(ids()).toEqual([d, b, c]);
  });

  it("in a split workspace a new tab of the table joins the focused group, beside its twin", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const copy = s.splitRight(a)!;
    expect(groupTabs(state(), "c1", 0).map((t) => t.id)).toEqual([a]);
    expect(groupTabs(state(), "c1", 1).map((t) => t.id)).toEqual([copy]);
    // The right group has the focus: the new tab opens there; the left group's table stays put.
    const b = s.openTable("c1", users, "table", { newTab: true });
    expect(groupTabs(state(), "c1", 0).map((t) => t.id)).toEqual([a]);
    expect(groupTabs(state(), "c1", 1).map((t) => t.id)).toEqual([copy, b]);
    expect(state().activeId).toBe(b);
    // Three tabs of one table, each with its own state.
    for (const id of [a, copy, b]) expect(tabOf(id)).toMatchObject({ kind: "table", table: users });
  });

  it("closes, reopens and restores each tab of one table on its own", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", users, "table", { newTab: true });
    stage(b, 1);
    s.forceClose([a]);
    expect(ids()).toEqual([b]);
    expect(useTableTabsStore.getState().slices[b]?.staging.changes.size).toBe(1);
    s.reopenClosed();
    expect(ids()).toEqual([b, a]);
    expect(state().activeId).toBe(a);
  });

  it("switches a table's tab between data and structure, keeping both views' work", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const q = s.newQuery("c1");
    stage(a, 2);
    s.setView(a, "structure");
    expect(tabOf(a)).toMatchObject({ id: a, kind: "structure", title: "users" });
    expect(ids()).toEqual([a, q]);
    // Switching does not activate the tab.
    expect(state().activeId).toBe(q);
    stageDdl(a, 1);
    s.setView(a, "table");
    expect(tabOf(a).kind).toBe("table");
    expect(useTableTabsStore.getState().slices[a]?.staging.changes.size).toBe(2);
    expect(useStructureStore.getState().byTab[a]?.ops).toHaveLength(1);
    // Same view, query tabs and unknown ids leave the state alone.
    const before = state().tabs;
    s.setView(a, "table");
    s.setView(q, "structure");
    s.setView("nope", "structure");
    expect(state().tabs).toBe(before);
    expect(tabOf(q).kind).toBe("query");
  });

  describe("preview tabs", () => {
    it("replaces the connection's preview tab in place", () => {
      const s = state();
      const q = s.newQuery("c1");
      const a = s.openTable("c1", users, "table", { preview: true });
      const n = s.newQuery("c1");
      expect(previewOf(a)).toBe(true);
      const b = s.openTable("c1", posts, "table", { preview: true });
      expect(b).not.toBe(a);
      expect(ids()).toEqual([q, b, n]);
      expect(tabOf(b)).toMatchObject({ kind: "table", title: "posts", preview: true });
      expect(state().activeId).toBe(b);
      // A replaced preview is not a closed tab (⌘⇧T does not bring it back).
      expect(state().closed).toHaveLength(0);
      // Another connection gets its own preview tab.
      const c = s.openTable("c2", users, "table", { preview: true });
      expect(ids()).toEqual([q, b, n, c]);
    });

    it("drops the replaced preview tab's per-tab state", () => {
      const s = state();
      const a = s.openTable("c1", users, "table", { preview: true });
      useTableTabsStore.getState().update(a, { staging: emptyStaging() });
      s.openTable("c1", posts, "table", { preview: true });
      expect(useTableTabsStore.getState().slices[a]).toBeUndefined();
    });

    it("pins a preview tab that holds unsaved work instead of replacing it", () => {
      const s = state();
      const a = s.openTable("c1", users, "table", { preview: true });
      stage(a, 1);
      const b = s.openTable("c1", posts, "table", { preview: true });
      expect(ids()).toEqual([a, b]);
      expect(previewOf(a)).toBeUndefined();
      expect(previewOf(b)).toBe(true);

      // Staged DDL counts too.
      stageDdl(b, 1);
      const c = s.openTable("c1", orders, "table", { preview: true });
      expect(ids()).toEqual([a, b, c]);
      expect(previewOf(b)).toBeUndefined();
    });

    it("keeps a table's open tab: a preview open activates it, a regular open pins it", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const p = s.openTable("c1", posts, "table", { preview: true });
      expect(s.openTable("c1", users, "table", { preview: true })).toBe(a);
      expect(previewOf(a)).toBeUndefined();
      expect(ids()).toEqual([a, p]);
      // Clicking the preview's own table again keeps it a preview…
      expect(s.openTable("c1", posts, "table", { preview: true })).toBe(p);
      expect(previewOf(p)).toBe(true);
      // …a double-click (regular open) or the structure view from the menu pins it.
      expect(s.openTable("c1", posts, "structure")).toBe(p);
      expect(tabOf(p)).toMatchObject({ kind: "structure" });
      expect(previewOf(p)).toBeUndefined();
    });

    it("pin turns a preview tab into a regular one", () => {
      const s = state();
      const a = s.openTable("c1", users, "table", { preview: true });
      const q = s.newQuery("c1");
      s.pin(a);
      expect(tabOf(a)).not.toHaveProperty("preview");
      const b = s.openTable("c1", posts, "table", { preview: true });
      expect(ids()).toEqual([a, q, b]);
      // Pinning a regular or query tab changes nothing.
      const before = state().tabs;
      s.pin(a);
      s.pin(q);
      expect(state().tabs).toBe(before);
    });

    it("reopens a closed preview tab as a regular one", () => {
      const s = state();
      const a = s.openTable("c1", users, "table", { preview: true });
      s.close(a);
      expect(state().closed[0]?.id).toBe(a);
      s.reopenClosed();
      expect(ids()).toEqual([a]);
      expect(tabOf(a)).not.toHaveProperty("preview");
      // So the next preview open does not replace it.
      const b = s.openTable("c1", posts, "table", { preview: true });
      expect(ids()).toEqual([a, b]);
    });
  });

  it("adds registered unsaved sources (e.g. staged result edits) to a tab's count", () => {
    const s = state();
    const q = s.newQuery("c1");
    expect(unsavedCount(tabOf(q))).toBe(0);
    const remove = registerUnsavedSource((tab) => (tab.id === q ? 3 : 0));
    expect(unsavedCount(tabOf(q))).toBe(3);
    expect(dirtyTabs(state().tabs)).toEqual([
      { id: q, kind: "query", title: "Query 1", count: 3, workspaceId: "c1" },
    ]);
    remove();
    expect(unsavedCount(tabOf(q))).toBe(0);
  });

  it("counts a running tab as work flagged running, without marking the tab dirty", () => {
    const s = state();
    const q = s.newQuery("c1");
    let running = true;
    const remove = registerRunningSource((tab) => tab.id === q && running);
    expect(unsavedCount(tabOf(q))).toBe(1);
    expect((tabOf(q) as { dirty?: boolean }).dirty).toBeFalsy();
    expect(dirtyTabs(state().tabs)).toEqual([
      { id: q, kind: "query", title: "Query 1", count: 1, workspaceId: "c1", running: true },
    ]);
    running = false;
    expect(unsavedCount(tabOf(q))).toBe(0);
    expect(dirtyTabs(state().tabs)).toEqual([]);
    running = true;
    remove();
    expect(unsavedCount(tabOf(q))).toBe(0);
  });

  it("counts staged rows and staged DDL of a table's tab together, in either view", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const q = s.newQuery("c1");
    stage(a, 2);
    stageDdl(a, 3);
    expect(unsavedCount(tabOf(a))).toBe(5);
    s.setView(a, "structure");
    expect(unsavedCount(tabOf(a))).toBe(5);
    expect(unsavedCount(tabOf(q))).toBe(0);
    s.setDirty(q, true);
    expect(dirtyTabs(state().tabs)).toEqual([
      { id: a, kind: "structure", title: "users", count: 5, workspaceId: "c1" },
      { id: q, kind: "query", title: "Query 1", count: 1, workspaceId: "c1" },
    ]);
    s.closeAll();
    expect(state().closeRequest?.total).toBe(6);
    state().confirmClose();
    expect(useTableTabsStore.getState().slices[a]).toBeUndefined();
    expect(useStructureStore.getState().byTab[a]).toBeUndefined();
  });

  it("activates the right-hand neighbour when closing the active tab, else the left", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    const q = s.newQuery("c1");
    s.activate(b);
    s.close(b);
    expect(state().activeId).toBe(q);
    s.close(q);
    expect(state().activeId).toBe(a);
    s.reopenClosed();
    expect(ids()).toEqual([a, q]);
    expect(state().activeId).toBe(q);
  });

  it("keeps the active tab when closing an inactive one", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    s.activate(a);
    s.close(b);
    expect(state().activeId).toBe(a);
  });

  it("navigates and reorders", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    const c = s.newQuery("c1");
    s.activateIndex(0);
    expect(state().activeId).toBe(a);
    s.prev();
    expect(state().activeId).toBe(c);
    s.next();
    expect(state().activeId).toBe(a);
    s.activateIndex(8);
    expect(state().activeId).toBe(c);
    s.move(0, 2);
    expect(ids()).toEqual([b, c, a]);
    expect(state().tabs[1]?.title).toBe("Query 1");
  });

  describe("pickNeighbour", () => {
    const tabs = ["a", "b", "c", "d", "e"].map((id): Tab => ({
      id,
      kind: "query",
      connectionId: "c1",
      title: id,
    }));
    it("prefers the nearest surviving tab to the right", () => {
      expect(pickNeighbour(tabs, "b", new Set(["b", "c"]))).toBe("d");
    });
    it("falls back to the left when nothing survives on the right", () => {
      expect(pickNeighbour(tabs, "d", new Set(["d", "e"]))).toBe("c");
    });
    it("keeps a surviving active tab and returns null when everything closes", () => {
      expect(pickNeighbour(tabs, "a", new Set(["b"]))).toBe("a");
      expect(pickNeighbour(tabs, "a", new Set(tabs.map((t) => t.id)))).toBeNull();
    });
    it("returns null when nothing was active", () => {
      expect(pickNeighbour(tabs, null, new Set(["b"]))).toBeNull();
      expect(pickNeighbour(tabs, "gone", new Set(["b"]))).toBeNull();
    });

    describe("with several connections", () => {
      const mixed = (
        [
          ["a1", "A"],
          ["b1", "B"],
          ["a2", "A"],
          ["b2", "B"],
          ["a3", "A"],
        ] as const
      ).map(([id, connectionId]): Tab => ({ id, kind: "query", connectionId, title: id }));
      it("prefers a surviving tab of the same connection, right then left", () => {
        expect(pickNeighbour(mixed, "a2", new Set(["a2"]))).toBe("a3");
        expect(pickNeighbour(mixed, "a3", new Set(["a3"]))).toBe("a2");
        expect(pickNeighbour(mixed, "a2", new Set(["a2", "a3"]))).toBe("a1");
        expect(pickNeighbour(mixed, "b1", new Set(["b1"]))).toBe("b2");
      });
      it("never jumps to another connection's tab", () => {
        expect(pickNeighbour(mixed, "a2", new Set(["a1", "a2", "a3"]))).toBeNull();
        expect(pickNeighbour(mixed, "b2", new Set(["b1", "b2"]))).toBeNull();
      });
    });
  });

  describe("close guard", () => {
    it("keeps a tab and its submitted edits open while its workspace is committing", () => {
      const tabs = state();
      const writing = tabs.openTable("c1", users);
      const other = tabs.openTable("c2", posts);
      stage(writing, 1);
      setCommitting("c1", true);
      try {
        expect(tabs.requestClose([writing])).toBe(false);
        expect(state().closeRequest).toBeNull();
        expect(unsavedCount(tabOf(writing))).toBe(1);
        expect(tabs.requestClose([other])).toBe(true);
        expect(ids()).toEqual([writing]);
      } finally {
        setCommitting("c1", false);
        tabs.cancelClose();
      }
      expect(tabs.requestClose([writing])).toBe(false);
      expect(state().closeRequest?.ids).toEqual([writing]);
    });

    it("closes clean tabs immediately", () => {
      const s = state();
      const a = s.openTable("c1", users);
      expect(s.requestClose([a])).toBe(true);
      expect(state().tabs).toHaveLength(0);
      expect(state().closeRequest).toBeNull();
    });

    it("asks before closing a table tab with pending edits and discards them on confirm", () => {
      const s = state();
      const a = s.openTable("c1", users);
      stage(a, 3);
      expect(s.requestClose([a])).toBe(false);
      expect(ids()).toEqual([a]);
      expect(state().closeRequest).toMatchObject({
        kind: "tabs",
        ids: [a],
        total: 3,
        dirty: [{ id: a, kind: "table", title: "users", count: 3 }],
      });
      state().confirmClose();
      expect(state().tabs).toHaveLength(0);
      expect(state().closeRequest).toBeNull();
      expect(useTableTabsStore.getState().slices[a]).toBeUndefined();
    });

    it("asks before closing a structure tab with staged DDL and drops it on confirm", () => {
      const s = state();
      const a = s.openTable("c1", users, "structure");
      stageDdl(a, 2);
      expect(s.requestClose([a])).toBe(false);
      expect(state().closeRequest).toMatchObject({
        total: 2,
        dirty: [{ id: a, kind: "structure", title: "users", count: 2 }],
      });
      expect(s.requestWindowClose()).toBe(false);
      state().cancelClose();
      state().forceClose([a]);
      expect(useStructureStore.getState().byTab[a]).toBeUndefined();
    });

    it("keeps everything on cancel", () => {
      const s = state();
      const q = s.newQuery("c1");
      s.setDirty(q, true);
      s.close(q);
      expect(state().closeRequest?.total).toBe(1);
      state().cancelClose();
      expect(ids()).toEqual([q]);
      expect(state().closeRequest).toBeNull();
    });

    it("guards close-all and sums the pending count across tabs", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const q = s.newQuery("c1");
      stage(a, 2);
      s.setDirty(q, true);
      s.closeAll();
      const req = state().closeRequest!;
      expect(req.ids).toEqual([a, b, q]);
      expect(req.dirty.map((d) => d.id)).toEqual([a, q]);
      expect(req.total).toBe(3);
      // A second request while the dialog is up is ignored.
      expect(state().requestClose([b])).toBe(false);
      expect(state().closeRequest).toBe(req);
      state().confirmClose();
      expect(state().tabs).toHaveLength(0);
      expect(state().activeId).toBeNull();
    });

    it("closes others and tabs to the right, guarding only when needed", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const c = s.openTable("c1", orders);
      s.newQuery("c1");
      s.activate(a);
      s.closeToRight(b);
      expect(ids()).toEqual([a, b]);
      expect(state().activeId).toBe(a);

      const c2 = s.openTable("c1", orders);
      expect(c2).not.toBe(c);
      stage(c2, 1);
      s.activate(a);
      s.closeOthers(b);
      expect(state().closeRequest?.ids).toEqual([a, c2]);
      state().confirmClose();
      expect(ids()).toEqual([b]);
      expect(state().activeId).toBe(b);
    });

    it("Close Others closes only the kept tab's workspace and shows the kept tab", () => {
      const s = state();
      const a1 = s.openTable("A", users);
      const b1 = s.openTable("B", posts);
      const b2 = s.newQuery("B");
      // Right-clicking b1 does not activate it.
      s.activate(a1);
      s.closeOthers(b1);
      expect(ids()).toEqual([a1, b1]);
      expect(ids()).not.toContain(b2);
      expect(state().activeId).toBe(b1);
    });

    it("Close Others asks about the workspace's unsaved tabs, then shows the kept tab", () => {
      const s = state();
      const a1 = s.openTable("A", users);
      const a2 = s.openTable("A", orders);
      const b1 = s.openTable("B", posts);
      stage(a2, 1);
      s.activate(b1);
      s.closeOthers(a1);
      expect(state().closeRequest).toMatchObject({ ids: [a2], activateAfter: a1 });
      expect(state().activeId).toBe(b1);
      state().confirmClose();
      expect(ids()).toEqual([a1, b1]);
      expect(state().activeId).toBe(a1);
    });

    it("Close Others leaves the active tab alone when the dialog is cancelled", () => {
      const s = state();
      const a1 = s.openTable("A", users);
      const a2 = s.openTable("A", orders);
      stage(a2, 1);
      s.activate(a2);
      s.closeOthers(a1);
      state().cancelClose();
      expect(ids()).toEqual([a1, a2]);
      expect(state().activeId).toBe(a2);
      // A later, unrelated close does not inherit the kept tab.
      stage(a2, 0);
      expect(state().requestClose([a2])).toBe(true);
      expect(state().activeId).toBe(a1);
    });

    it("keeps tab navigation and Close All inside one workspace", () => {
      const s = state();
      const a1 = s.openTable("A", users);
      const a2 = s.openTable("A", orders);
      const b1 = s.openTable("B", posts);
      s.activate(a2);
      state().next();
      expect(state().activeId).toBe(a1);
      state().prev();
      expect(state().activeId).toBe(a2);
      state().activateIndex(0, "B");
      expect(state().activeId).toBe(b1);
      state().activateIndex(8, "A");
      expect(state().activeId).toBe(a2);
      state().closeAll("A");
      expect(ids()).toEqual([b1]);
      // Without a workspace (nothing scoped) the tab actions see every tab.
      expect(workspaceTabs(state().tabs, null).map((t) => t.id)).toEqual([b1]);
    });

    it("guards the window only when something is unsaved", () => {
      const s = state();
      const a = s.openTable("c1", users);
      expect(s.requestWindowClose()).toBe(true);
      stage(a, 1);
      expect(s.requestWindowClose()).toBe(false);
      expect(state().closeRequest).toMatchObject({ kind: "window", total: 1 });
      // Confirming a window close does not touch the tabs; the window goes away instead.
      expect(state().confirmClose()?.kind).toBe("window");
      expect(ids()).toEqual([a]);
    });

    describe.each(["c1", "c2"])("window close while %s commits", (writingConnection) => {
      function openWorkspaces() {
        const tabs = state();
        const visible = tabs.openTable("c1", users);
        const other = tabs.openTable("c2", posts);
        tabs.activate(visible);
        return { tabs, visible, other, writing: writingConnection === "c1" ? visible : other };
      }

      it("refuses new approval before saving drafts or opening a discard prompt", () => {
        const { tabs, visible, other } = openWorkspaces();
        setCommitting(writingConnection, true);
        const hasDraftsToSave = vi.fn(() => false);
        const save = vi.fn();
        const uninstall = setWindowCloseHooks({
          hasDraftsToSave,
          save,
          closeAfterSave: save,
        });
        try {
          expect(tabs.requestWindowClose()).toBe(false);
          expect(state().closeRequest).toBeNull();
          expect(hasDraftsToSave).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          expect(ids()).toEqual([visible, other]);
        } finally {
          uninstall();
          setCommitting(writingConnection, false);
        }
        expect(tabs.requestWindowClose()).toBe(true);
      });

      it("dismisses a discard answer if a commit started after the prompt opened", () => {
        const { tabs, writing } = openWorkspaces();
        stage(writing, 1);
        expect(tabs.requestWindowClose()).toBe(false);
        const original = state().closeRequest;
        const discard = vi.fn();
        const unregister = onConfirmedClose(discard);
        try {
          setCommitting(writingConnection, true);
          expect(tabs.confirmClose()).toBeNull();
          expect(state().closeRequest).toBeNull();
          expect(unsavedCount(tabOf(writing))).toBe(1);
          expect(discard).not.toHaveBeenCalled();

          setCommitting(writingConnection, false);
          expect(tabs.requestWindowClose()).toBe(false);
          expect(state().closeRequest).not.toBe(original);
          expect(state().closeRequest?.dirty.map(({ id }) => id)).toEqual([writing]);
        } finally {
          unregister();
          setCommitting(writingConnection, false);
          tabs.cancelClose();
        }
      });

      it("vetoes a replay after approved Discard and permits a fresh close after the commit", () => {
        const { tabs, visible, other, writing } = openWorkspaces();
        stage(writing, 1);
        expect(tabs.requestWindowClose()).toBe(false);
        const approved = tabs.confirmClose()!;
        expect(approved.kind).toBe("window");
        const discard = vi.fn();
        const unregister = onConfirmedClose(discard);
        try {
          setCommitting(writingConnection, true);
          expect(tabs.completeWindowClose(approved)).toBe(false);
          expect(state().closeRequest).toBeNull();
          expect(ids()).toEqual([visible, other]);
          expect(unsavedCount(tabOf(writing))).toBe(1);
          expect(discard).not.toHaveBeenCalled();

          setCommitting(writingConnection, false);
          expect(tabs.requestWindowClose()).toBe(false);
          const retry = tabs.confirmClose()!;
          expect(retry).not.toBe(approved);
          expect(tabs.completeWindowClose(retry)).toBe(true);
          expect(discard).toHaveBeenCalledOnce();
        } finally {
          unregister();
          setCommitting(writingConnection, false);
          tabs.cancelClose();
        }
      });
    });

    it("guards the window during a commit owned by a workspace without tabs", () => {
      setCommitting("tabless", true);
      try {
        expect(state().requestWindowClose()).toBe(false);
        expect(state().closeRequest).toBeNull();
      } finally {
        setCommitting("tabless", false);
      }
      expect(state().requestWindowClose()).toBe(true);
    });

    it("scopes an open editor draft to its tab and connection and counts it once for the window", () => {
      const tabs = state();
      const edited = tabs.openTable("c1", users);
      const other = tabs.openTable("c2", posts);
      const remove = registerWindowWork(() => [
        { id: "cell-editor", title: "Edit of email", count: 1, tabId: edited },
      ]);
      try {
        expect(tabs.requestClose([other])).toBe(true);
        expect(ids()).toEqual([edited]);

        expect(tabs.requestCloseConnection("c1", { keepTabs: true })).toBe(false);
        expect(state().closeRequest?.dirty).toMatchObject([
          { id: "window:cell-editor", tabId: edited, workspaceId: "c1", count: 1 },
        ]);
        tabs.cancelClose();
        expect(tabs.requestWindowClose()).toBe(false);
        expect(state().closeRequest?.total).toBe(1);
        expect(state().closeRequest?.dirty).toHaveLength(1);
        tabs.cancelClose();
      } finally {
        remove();
      }
    });

    it("asks again when another tab becomes dirty while a window close is pending", () => {
      const s = state();
      const table = s.openTable("c1", users);
      const query = s.newQuery("c2");
      stage(table, 1);
      expect(s.requestWindowClose()).toBe(false);
      const original = state().closeRequest;
      const discard = vi.fn();
      const unsubscribe = onConfirmedClose(discard);
      try {
        s.setDirty(query, true);
        expect(s.confirmClose()).toBeNull();
        expect(state().closeRequest).not.toBe(original);
        expect(state().closeRequest?.dirty.map((item) => item.id)).toEqual([table, query]);
        expect(discard).not.toHaveBeenCalled();
        const approved = s.confirmClose()!;
        expect(approved.kind).toBe("window");
        expect(discard).not.toHaveBeenCalled();
        expect(s.completeWindowClose(approved)).toBe(true);
        expect(discard).toHaveBeenCalledOnce();
      } finally {
        unsubscribe();
      }
    });

    it("asks about new staged edits before closing a connection and leaves other connections alone", () => {
      const s = state();
      const table = s.openTable("c1", users);
      const other = s.openTable("c2", posts);
      stage(table, 1);
      const confirmed = vi.fn();
      expect(s.requestCloseConnection("c1", { onConfirm: confirmed })).toBe(false);
      const newTab = s.openTable("c1", orders);
      stage(newTab, 2);
      stage(other, 3);

      expect(s.confirmClose()).toBeNull();
      expect(confirmed).not.toHaveBeenCalled();
      expect(state().closeRequest).toMatchObject({
        ids: [table, newTab],
        total: 3,
      });
      expect(s.confirmClose()?.ids).toEqual([table, newTab]);
      expect(confirmed).toHaveBeenCalledOnce();
      expect(ids()).toEqual([other]);
    });

    it("asks again when a staged schema change is replaced while the connection close is pending", () => {
      const tabs = state();
      const tab = tabs.openTable("c1", users, "structure");
      stageDdl(tab, 1);
      const confirmed = vi.fn();
      expect(tabs.requestCloseConnection("c1", { onConfirm: confirmed })).toBe(false);
      useStructureStore
        .getState()
        .replace(tab, [{ op: "renameTable", table: users, newName: "archived_users" }]);

      expect(tabs.confirmClose()).toBeNull();
      expect(confirmed).not.toHaveBeenCalled();
      expect(state().closeRequest).toMatchObject({ ids: [tab], total: 1 });
      expect(tabs.confirmClose()?.ids).toEqual([tab]);
      expect(confirmed).toHaveBeenCalledOnce();
      expect(ids()).toEqual([]);
    });

    it.each([
      ["field name", "country", "original"],
      ["field value", "region", "replacement"],
    ])("asks again when the staged document %s changes during close", (_, field, value) => {
      const tabs = state();
      const document = tabs.openTable("c1", { schema: null, name: "documents" });
      const stageField = (name: string, text: string) =>
        useTableTabsStore.getState().update(document, {
          staging: {
            ...emptyStaging(),
            changes: new Map([
              [
                "document:1",
                {
                  status: "updated",
                  original: [],
                  patch: new Map(),
                  documentPatch: new Map([[name, { t: "text", v: text }]]),
                },
              ],
            ]),
          },
        });
      stageField("region", "original");
      tabs.close(document);
      expect(state().closeRequest?.total).toBe(1);
      stageField(field, value);

      expect(tabs.confirmClose()).toBeNull();
      expect(ids()).toEqual([document]);
      expect(state().closeRequest).toMatchObject({ ids: [document], total: 1, reconfirm: true });
      expect(tabs.confirmClose()?.ids).toEqual([document]);
      expect(ids()).toEqual([]);
    });
  });

  it("closing the last tab of a connection leaves no tab active, even if others remain", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c2", posts);
    s.activate(a);
    s.close(a);
    expect(ids()).toEqual([b]);
    expect(state().activeId).toBeNull();
  });

  it("clears the active tab", () => {
    const s = state();
    const a = s.openTable("c1", users);
    s.clearActive();
    expect(state().activeId).toBeNull();
    expect(ids()).toEqual([a]);
    const before = state();
    s.clearActive();
    expect(state()).toBe(before);
  });

  it("tracks the dirty flag on query tabs only", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const q = s.newQuery("c1");
    s.setDirty(q, true);
    s.setDirty(a, true);
    expect(state().tabs.find((t) => t.id === q)).toMatchObject({ dirty: true });
    expect(state().tabs.find((t) => t.id === a)).not.toHaveProperty("dirty");
    const before = state().tabs;
    s.setDirty(q, true);
    expect(state().tabs).toBe(before);
  });

  it("duplicates query tabs next to the source", () => {
    const s = state();
    const q1 = s.newQuery("c1");
    const a = s.openTable("c1", users);
    const q2 = s.duplicate(q1)!;
    expect(ids()).toEqual([q1, q2, a]);
    expect(state().activeId).toBe(q2);
    expect(state().tabs[1]).toMatchObject({ kind: "query", connectionId: "c1", title: "Query 2" });
    expect(s.duplicate("nope")).toBeNull();
    // Table tabs duplicate too (their own test); tool tabs and unknown ids do not.
    const tool = "tool-1";
    s.open({ id: tool, kind: "tool", connectionId: "c1", tool: "metrics", title: "Metrics" });
    expect(s.duplicate(tool)).toBeNull();
    expect(state().tabs.find((t) => t.id === a)).toBeDefined();
  });

  it("duplicates a table tab next to the source: same table and view, filters and sort copied", () => {
    const s = state();
    const a = s.openTable("c1", users, "structure");
    const q = s.newQuery("c1");
    useTableTabsStore.getState().update(a, {
      filters: [newFilterRow("id", "eq", "5")],
      filtersVisible: true,
      conjunction: "or",
      limit: 50,
      offset: 100,
      sort: [{ column: "id", dir: "desc", nulls: null }],
      columnState: { widths: { id: 70 }, order: ["id"], hidden: [] },
      page: { rows: 1, durationMs: 1, sql: "select" },
      count: { count: 1, exact: true },
      stagedOn: "id",
    });
    stage(a, 2);
    const copy = s.duplicate(a)!;
    expect(ids()).toEqual([a, copy, q]);
    expect(state().activeId).toBe(copy);
    expect(tabOf(copy)).toMatchObject({ kind: "structure", connectionId: "c1", table: users });
    expect(previewOf(copy)).toBeUndefined();
    const from = useTableTabsStore.getState().slices[a]!;
    const to = useTableTabsStore.getState().slices[copy]!;
    expect(to).toMatchObject({
      conjunction: "or",
      filtersVisible: true,
      limit: 50,
      offset: 100,
      sort: [{ column: "id", dir: "desc", nulls: null }],
      columnState: { widths: { id: 70 }, order: ["id"], hidden: [] },
      page: null,
      count: null,
      stagedOn: null,
    });
    expect(to.filters).toMatchObject([{ column: "id", op: "eq", value: "5", enabled: true }]);
    expect(to.filters[0]!.id).not.toBe(from.filters[0]!.id);
    // Staged edits stay with the source.
    expect(to.staging.changes.size).toBe(0);
    expect(from.staging.changes.size).toBe(2);
    // The copies are independent.
    useTableTabsStore.getState().update(copy, (c) => ({
      columnState: { ...c.columnState, widths: { id: 99 } },
    }));
    expect(useTableTabsStore.getState().slices[a]!.columnState.widths).toEqual({ id: 70 });
  });

  it("duplicates a table tab that has no state yet", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const copy = s.duplicate(a)!;
    expect(tabOf(copy)).toMatchObject({ kind: "table", table: users });
    expect(copy).not.toBe(a);
  });

  it("retargets open and recently closed tabs to a new connection id", () => {
    const s = state();
    const a = s.openTable("old", users);
    const b = s.openTable("other", posts);
    const q = s.newQuery("old");
    stage(a, 2);
    s.close(q);
    s.retargetConnection("old", "new");
    expect(state().tabs.map((t) => t.connectionId)).toEqual(["new", "other"]);
    expect(state().closed.map((t) => t.connectionId)).toEqual(["new"]);
    // Tab ids are stable, so per-tab state (staged edits, filters) survives the reconnect.
    expect(ids()).toEqual([a, b]);
    expect(useTableTabsStore.getState().slices[a]?.staging.changes.size).toBe(2);
  });

  it("drops a connection's tabs, history and per-tab state without asking", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c2", posts);
    const q = s.newQuery("c1");
    s.close(q);
    const st = s.openTable("c1", orders, "structure");
    stage(a, 1);
    stageDdl(st, 1);
    s.activate(a);
    s.closeForConnection("c1");
    expect(ids()).toEqual([b]);
    // c2's tab is not picked here: the connection switch (activeSync) restores c2's own last tab.
    expect(state().activeId).toBeNull();
    expect(state().closed).toHaveLength(0);
    expect(useTableTabsStore.getState().slices[a]).toBeUndefined();
    expect(useStructureStore.getState().byTab[st]).toBeUndefined();
  });

  it("keeps another connection's tabless close request when a background connection closes", () => {
    const s = state();
    s.openTable("c1", users);
    const remove = registerConnectionWork(() => [
      { connectionId: "c2", title: "Pending sidebar operations", count: 1 },
    ]);
    const confirmed = vi.fn();
    try {
      expect(s.requestCloseConnection("c2", { onConfirm: confirmed })).toBe(false);
      const request = state().closeRequest;
      expect(request).toMatchObject({ connectionId: "c2", ids: [], total: 1 });

      s.closeForConnection("c1");

      expect(state().closeRequest).toBe(request);
      expect(confirmed).not.toHaveBeenCalled();
      expect(s.confirmClose()?.connectionId).toBe("c2");
      expect(confirmed).toHaveBeenCalledOnce();
    } finally {
      remove();
    }
  });

  it("keeps window-level work in the close prompt after the last connection's tabs close", () => {
    const s = state();
    const tab = s.openTable("c1", users);
    stage(tab, 1);
    const remove = registerWindowWork(() => [
      { id: "cell", title: "Cell draft", tabId: tab, count: 1 },
      { id: "viewer", title: "SQL Viewer draft", count: 1 },
    ]);
    try {
      expect(s.requestWindowClose()).toBe(false);
      expect(state().closeRequest?.total).toBe(3);

      s.closeForConnection("c1");

      expect(state().closeRequest).toMatchObject({
        kind: "window",
        ids: [],
        dirty: [{ id: "window:viewer" }],
        total: 1,
      });
    } finally {
      remove();
    }
  });

  describe("back / forward history", () => {
    it("walks back and forward through previously active tabs", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const q = s.newQuery("c1");
      s.activate(a);
      expect(state().history).toEqual([a, b, q, a]);
      expect(canGoForward(state())).toBe(false);
      s.back();
      expect(state().activeId).toBe(q);
      s.back();
      expect(state().activeId).toBe(b);
      expect(canGoForward(state())).toBe(true);
      s.forward();
      expect(state().activeId).toBe(q);
      s.forward();
      expect(state().activeId).toBe(a);
      expect(canGoForward(state())).toBe(false);
      // Nothing further either way is a no-op.
      s.forward();
      expect(state().activeId).toBe(a);
    });

    it("drops the forward entries on a new activation, like a browser", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const q = s.newQuery("c1");
      s.back();
      s.back();
      expect(state().activeId).toBe(a);
      s.activate(q);
      expect(state().history).toEqual([a, q]);
      expect(canGoForward(state())).toBe(false);
      s.back();
      expect(state().activeId).toBe(a);
      expect(ids()).toContain(b);
    });

    it("records ⌘[ / ⌘] / ⌘1…9 and does not repeat the visible tab", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      s.activate(b);
      s.openTable("c1", posts);
      expect(state().history).toEqual([a, b]);
      s.prev();
      s.activateIndex(1);
      expect(state().history).toEqual([a, b, a, b]);
    });

    it("skips closed tabs and leaves no trace of them", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      const q = s.newQuery("c1");
      s.activate(a);
      s.close(q);
      expect(state().history).toEqual([a, b, a]);
      s.back();
      expect(state().activeId).toBe(b);
      s.back();
      expect(state().activeId).toBe(a);
      expect(canGoBack(state())).toBe(false);
    });

    it("goes back to the last tab after its connection's last tab closed", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c2", posts);
      s.close(b);
      expect(state().activeId).toBeNull();
      expect(canGoBack(state())).toBe(true);
      s.back();
      expect(state().activeId).toBe(a);
      expect(canGoBack(state())).toBe(false);
    });

    it("keeps at most 50 entries", () => {
      const s = state();
      const a = s.openTable("c1", users);
      const b = s.openTable("c1", posts);
      for (let i = 0; i < 40; i++) {
        s.activate(a);
        s.activate(b);
      }
      expect(state().history).toHaveLength(50);
      expect(state().historyIndex).toBe(49);
      expect(state().history.at(-1)).toBe(b);
    });
  });
  describe("rename and restore", () => {
    it("renames with a trimmed title and ignores blank names", () => {
      const s = state();
      const q = s.newQuery("c1");
      s.rename(q, "  Daily report ");
      expect(tabOf(q).title).toBe("Daily report");
      s.rename(q, "   ");
      expect(tabOf(q).title).toBe("Daily report");
      const t = s.openTable("c1", users);
      s.rename(t, "People");
      expect(tabOf(t).title).toBe("People");
    });

    it("appends restored tabs without activating them and continues the query numbering", () => {
      const s = state();
      const a = s.openTable("c1", users);
      s.restoreTabs([
        { id: "r1", kind: "query", connectionId: "c2", title: "Query 12" },
        { id: "r2", kind: "structure", connectionId: "c2", table: posts, title: "posts" },
        { id: a, kind: "table", connectionId: "c1", table: users, title: "dup" },
      ]);
      expect(ids()).toEqual([a, "r1", "r2"]);
      expect(state().activeId).toBe(a);
      expect(tabOf(a).title).toBe("users");
      s.newQuery("c2");
      expect(state().tabs.at(-1)?.title).toBe("Query 13");
      expect(
        maxQueryNumber([
          { kind: "query", title: "Query 4" },
          { kind: "table", title: "Query 9" },
        ]),
      ).toBe(4);
    });

    it("lets the session keep auto-saved query drafts out of the window-close prompt", () => {
      const s = state();
      const q = s.newQuery("c1");
      const f = s.newQuery("c1");
      s.setDirty(q, true);
      const save = vi.fn();
      const closeAfterSave = vi.fn();
      const uninstall = setWindowCloseHooks({
        hasDraftsToSave: (tabs) => tabs.some((tab) => tab.id === q),
        save,
        closeAfterSave,
      });
      expect(s.requestWindowClose()).toBe(false);
      expect(closeAfterSave).toHaveBeenCalledTimes(1);
      expect(state().closeRequest).toBeNull();
      s.setDirty(f, true);
      expect(s.requestWindowClose()).toBe(false);
      expect(closeAfterSave).toHaveBeenCalledTimes(2);
      expect(s.requestWindowClose(new Map([[q, { main: () => true }]]))).toBe(false);
      expect(save).not.toHaveBeenCalled();
      expect(state().closeRequest?.dirty.map((d) => d.id)).toEqual([f]);
      s.cancelClose();
      uninstall();
      expect(s.requestWindowClose()).toBe(false);
      expect(state().closeRequest?.dirty.map((d) => d.id)).toEqual([q, f]);
    });
  });
});

describe("tool tabs", () => {
  beforeEach(() => {
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      queryCounter: 0,
      closeRequest: null,
      history: [],
      historyIndex: -1,
      splits: {},
    });
  });

  const tool = (id: string, connectionId = "c1"): Tab => ({
    id,
    kind: "tool",
    connectionId,
    tool: "overview",
    title: "Overview: public",
    params: { schema: "public" },
  });

  it("are tabs like any other: no unsaved work of their own, reopened as they were", () => {
    const s = state();
    s.open(tool("o1"));
    expect(isTableTab(tabOf("o1"))).toBe(false);
    expect(unsavedCount(tabOf("o1"))).toBe(0);
    const remove = registerUnsavedSource((t) => (t.kind === "tool" ? 2 : 0));
    expect(unsavedCount(tabOf("o1"))).toBe(2);
    remove();
    // Not table tabs: a table open never reuses them, Data / Structure never touch them.
    const t = s.openTable("c1", users);
    expect(t).not.toBe("o1");
    s.setView("o1", "structure");
    s.pin("o1");
    expect(tabOf("o1")).toEqual(tool("o1"));
    s.close("o1");
    s.reopenClosed();
    expect(tabOf("o1")).toEqual(tool("o1"));
    expect(state().activeId).toBe("o1");
  });
});

describe("split workspace", () => {
  beforeEach(() => {
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      queryCounter: 0,
      closeRequest: null,
      history: [],
      historyIndex: -1,
      splits: {},
    });
    useTableTabsStore.setState({ slices: {} });
    useStructureStore.setState({ byTab: {} });
  });

  const group = (g: 0 | 1, connectionId = "c1") =>
    groupTabs(state(), connectionId, g).map((t) => t.id);

  it("Split Right opens a copy of the active tab in a new right group", () => {
    const s = state();
    const a = s.openTable("c1", users, "structure");
    const q = s.newQuery("c1");
    s.activate(a);
    const copy = s.splitRight()!;
    expect(tabOf(copy)).toMatchObject({ kind: "structure", table: users, title: "users" });
    expect(group(0)).toEqual([a, q]);
    expect(group(1)).toEqual([copy]);
    expect(state().splits.c1!.shown).toEqual([a, copy]);
    expect(state().activeId).toBe(copy);
    expect(focusedGroup(state(), "c1")).toBe(1);
    // A query tab's copy is a fresh query.
    s.activate(q);
    const q2 = s.splitRight(q)!;
    expect(tabOf(q2)).toMatchObject({ kind: "query", title: "Query 2" });
    expect(group(1)).toEqual([copy, q2]);
    // Nothing to split without a tab.
    useTabsStore.setState({ activeId: null });
    expect(s.splitRight()).toBeNull();
  });

  it("opens new tabs in the focused group and shows each group's own tab", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const right = s.splitRight()!;
    const q = s.newQuery("c1");
    expect(group(1)).toEqual([right, q]);
    s.activate(a);
    const p = s.openTable("c1", posts);
    expect(group(0)).toEqual([a, p]);
    expect(state().splits.c1!.shown).toEqual([p, q]);
    // ⌘] / ⌘1…9 stay in the focused group.
    s.next();
    expect(state().activeId).toBe(a);
    s.activateIndex(9);
    expect(state().activeId).toBe(p);
    // Opening a table that is open in the other group shows it there.
    s.openTable("c1", users);
    expect(state().activeId).toBe(a);
  });

  it("stages only the tab being replaced during navigation between split panes", () => {
    const s = state();
    const left = s.openTable("c1", users);
    const replacement = s.openTable("c1", posts);
    s.activate(left);
    const right = s.splitRight()!;
    const stageLeft = vi.fn(() => true);
    const stageRight = vi.fn(() => true);
    const unregister = registerWindowWork(() => [
      { id: "left", title: "Edit of name", tabId: left, count: 1, stage: stageLeft },
      { id: "right", title: "Edit of email", tabId: right, count: 1, stage: stageRight },
    ]);
    try {
      expect(s.navigate(left)).toBe(true);
      expect(s.navigate(right)).toBe(true);
      expect(stageLeft).not.toHaveBeenCalled();
      expect(stageRight).not.toHaveBeenCalled();

      expect(s.navigate(replacement)).toBe(true);
      expect(state().splits.c1!.shown).toEqual([replacement, right]);
      expect(stageLeft).toHaveBeenCalledOnce();
      expect(stageRight).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("stages the outgoing inspector even while its split tab stays visible", () => {
    const tabs = state();
    const left = tabs.openTable("c1", users);
    const right = tabs.splitRight()!;
    const stageInspector = vi.fn(() => false);
    const stageGrid = vi.fn(() => true);
    const unregister = registerWindowWork(() => [
      {
        id: "inspector",
        title: "Edit of document",
        tabId: right,
        count: 1,
        surface: "inspector",
        stage: stageInspector,
      },
      { id: "grid", title: "Edit of name", tabId: right, count: 1, stage: stageGrid },
    ]);
    try {
      expect(tabs.navigate(left)).toBe(false);
      expect(state().activeId).toBe(right);
      expect(stageInspector).toHaveBeenCalledOnce();
      expect(stageGrid).not.toHaveBeenCalled();

      stageInspector.mockReturnValue(true);
      expect(tabs.navigate(left)).toBe(true);
      expect(state().splits.c1!.shown).toEqual([left, right]);
      expect(stageInspector).toHaveBeenCalledTimes(2);
      expect(stageGrid).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("keeps the current layout when opening a split would abandon an inspector draft", () => {
    const tabs = state();
    const left = tabs.openTable("c1", users);
    const other = tabs.openTable("c1", posts);
    tabs.activate(left);
    const stage = vi.fn(() => false);
    const unregister = registerWindowWork(() => [
      {
        id: "draft",
        title: "Edit of document",
        tabId: left,
        count: 1,
        surface: "inspector",
        stage,
      },
    ]);
    try {
      expect(tabs.splitRight()).toBeNull();
      expect(state().splits).toEqual({});
      expect(ids()).toEqual([left, other]);
      tabs.moveToGroup(other, 1);
      expect(state().splits).toEqual({});
      expect(state().activeId).toBe(left);
      expect(stage).toHaveBeenCalledTimes(2);

      stage.mockReturnValue(true);
      tabs.moveToGroup(other, 1);
      expect(state().splits.c1!.shown).toEqual([left, other]);
      expect(state().activeId).toBe(other);
      expect(stage).toHaveBeenCalledTimes(3);
    } finally {
      unregister();
    }
  });

  it("keeps the tab history in place when a draft blocks Back", () => {
    const s = state();
    const first = s.openTable("c1", users);
    const second = s.openTable("c1", posts);
    const stageDraft = vi.fn(() => false);
    const unregister = registerWindowWork(() => [
      { id: "draft", title: "Edit of name", tabId: second, count: 1, stage: stageDraft },
    ]);
    try {
      const initialIndex = state().historyIndex;
      s.back();
      expect(state().activeId).toBe(second);
      expect(state().historyIndex).toBe(initialIndex);

      stageDraft.mockReturnValue(true);
      s.back();
      expect(state().activeId).toBe(first);
      s.forward();
      expect(state().activeId).toBe(second);
      expect(stageDraft).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });

  it("keeps a preview tab per group", () => {
    const s = state();
    const a = s.openTable("c1", users, "table", { preview: true });
    const copy = s.splitRight()!;
    const b = s.openTable("c1", posts, "table", { preview: true });
    // The copy is a pinned tab: the right group's first preview is a new tab.
    expect(group(1)).toEqual([copy, b]);
    const c = s.openTable("c1", orders, "table", { preview: true });
    expect(group(1)).toEqual([copy, c]);
    expect(group(0)).toEqual([a]);
  });

  it("moves tabs between the groups and closes the split when a group empties", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    const c = s.openTable("c1", orders);
    s.moveToGroup(b, 1);
    expect(group(0)).toEqual([a, c]);
    expect(group(1)).toEqual([b]);
    expect(state().activeId).toBe(b);
    expect(state().splits.c1!.shown).toEqual([c, b]);
    // In front of a tab of the other group.
    s.moveToGroup(c, 1, b);
    expect(group(1)).toEqual([c, b]);
    expect(group(0)).toEqual([a]);
    s.moveToGroup(a, 1);
    expect(state().splits.c1).toBeUndefined();
    expect(group(0)).toEqual([c, b, a]);
    // The only tab of a workspace cannot leave it alone.
    const d = s.openTable("c2", users);
    s.moveToGroup(d, 1);
    expect(state().splits.c2).toBeUndefined();
  });

  it("closing the active tab shows its group's neighbour; the split closes with its last tab", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    const copy = s.splitRight(b)!;
    const q = s.newQuery("c1");
    s.close(q);
    expect(state().activeId).toBe(copy);
    s.close(copy);
    expect(state().splits.c1).toBeUndefined();
    expect(state().activeId).toBe(b);
    expect(ids()).toEqual([a, b]);
  });

  it("Close Others / to the Right stay inside the tab's group", () => {
    const s = state();
    const a = s.openTable("c1", users);
    const b = s.openTable("c1", posts);
    const r1 = s.splitRight(b)!;
    const r2 = s.newQuery("c1");
    s.closeOthers(r2);
    expect(ids()).toEqual([a, b, r2]);
    s.activate(a);
    s.closeToRight(a);
    expect(ids()).toEqual([a, r2]);
    expect(r1).toBeTruthy();
  });

  it("follows a reconnect and goes with the connection", () => {
    const s = state();
    s.openTable("c1", users);
    s.openTable("c1", posts);
    s.splitRight();
    s.retargetConnection("c1", "c9");
    expect(state().splits.c9).toBeDefined();
    expect(state().splits.c1).toBeUndefined();
    s.closeForConnection("c9");
    expect(state().splits).toEqual({});
    // unsplit puts everything back in one group.
    const x = s.openTable("c1", users);
    s.openTable("c1", posts);
    s.splitRight(x);
    s.unsplit("c1");
    expect(state().splits.c1).toBeUndefined();
  });
});
