import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEditorState } from "@/features/editor/editorStates";
import { useImportStore } from "@/features/import/store";
import { useGroupDialogStore } from "@/features/sidebar/groups";
import { ipc, type ConnectionInfo, type RoutineSummary, type TableMeta } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { usePinsStore, resetPins } from "@/stores/pins";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import {
  copyLaravelMigrations,
  importInto,
  openNewObject,
  openRoutine,
  runNew,
  scriptOf,
  togglePins,
  type ObjectContext,
} from "./actions";

const CTX: ObjectContext = {
  connectionId: "c1",
  driver: "postgres",
  readOnly: false,
  schema: "public",
  pinScope: "p1|db",
};

const users = { schema: "public", name: "users" };
const posts = { schema: "public", name: "posts" };

describe("object actions", () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    resetPins();
  });
  afterEach(() => vi.restoreAllMocks());

  it("opens New Group… for the sidebar's scope", () => {
    useGroupDialogStore.setState({ request: null });
    runNew({ ...CTX, pinScope: null }, "group");
    expect(useGroupDialogStore.getState().request).toBeNull();
    runNew(CTX, "group");
    expect(useGroupDialogStore.getState().request).toEqual({ scope: "p1|db" });
  });

  it("copies one Laravel migration per table, from its metadata", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const meta = (name: string) =>
      ({
        table: { schema: "public", name },
        kind: "table",
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        comment: null,
      }) as unknown as TableMeta;
    const table = vi.spyOn(ipc.schema, "table").mockImplementation(async (_c, t) => meta(t.name));
    const summary = (name: string) => ({
      schema: "public",
      name,
      kind: "table" as const,
      rowEstimate: null,
      sizeBytes: null,
      comment: null,
    });
    await copyLaravelMigrations(CTX, [summary("users"), summary("posts")]);
    expect(table).toHaveBeenCalledTimes(2);
    const text = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(text).toMatch(/^\/\/ ----- users -----\n<\?php/);
    expect(text).toContain("// ----- posts -----");
    expect(text).toContain("Schema::create('posts'");
    vi.unstubAllGlobals();
  });

  it("opens New View… in a SQL tab with the placeholder name selected", () => {
    const id = openNewObject(CTX, "view");
    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({ id, kind: "query", title: "New View" }),
    ]);
    const state = getEditorState(id)!;
    const { from, to } = state.selection.main;
    expect(state.doc.sliceString(from, to)).toBe("new_view");
    expect(state.doc.toString()).toMatch(/^CREATE VIEW "public"\.new_view AS/);
  });

  it("pins every target, or unpins them when all are pinned", () => {
    const pins = () => usePinsStore.getState().pins["p1|db"] ?? [];
    togglePins("p1|db", [users]);
    expect(pins()).toEqual(["public.users"]);
    togglePins("p1|db", [users, posts]);
    expect(pins()).toEqual(["public.users", "public.posts"]);
    togglePins("p1|db", [users, posts]);
    expect(pins()).toEqual([]);
  });

  it("imports CSV into the clicked table, SQL dumps into the connection", () => {
    importInto(CTX, "csv", {
      ...users,
      kind: "table",
      rowEstimate: null,
      sizeBytes: null,
      comment: null,
    });
    expect(useImportStore.getState().request).toEqual({
      connectionId: "c1",
      kind: "csv",
      table: users,
    });
    importInto(CTX, "sql", null);
    expect(useImportStore.getState().request).toMatchObject({ kind: "sql", table: null });
  });

  it("joins statements into a script", () => {
    expect(scriptOf(["DROP TABLE a", "DROP TABLE b;"])).toBe("DROP TABLE a;\nDROP TABLE b;");
  });
});

describe("opening a routine definition", () => {
  const connection: ConnectionInfo = {
    connectionId: CTX.connectionId,
    profileId: "p1",
    name: "Local",
    color: null,
    driver: "postgres",
    serverVersion: "17.6",
    currentDatabase: "original",
    currentUser: "tabler",
    tunnel: null,
    readOnly: false,
  };
  const routine: RoutineSummary = {
    schema: "public",
    name: "format_label",
    kind: "function",
    arguments: "value text",
    identityArguments: "value text",
    returnType: "text",
    language: "sql",
    comment: null,
  };

  beforeEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    useUiStore.setState({ view: "workspace" });
  });
  afterEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useUiStore.setState({ view: "launcher" });
    vi.restoreAllMocks();
  });

  it("opens a fresh same-name definition after switching databases while the old read is pending", async () => {
    let finishOriginal!: (sql: string) => void;
    let finishCurrent!: (sql: string) => void;
    const define = vi
      .spyOn(ipc.objects, "routineDefinition")
      .mockReturnValueOnce(new Promise((resolve) => (finishOriginal = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (finishCurrent = resolve)));
    const openingOriginal = openRoutine(CTX, routine);
    const { setInfo, setSwitchingDatabase } = useConnectionsStore.getState();
    setSwitchingDatabase(CTX.connectionId, true);
    setInfo({ ...connection, currentDatabase: "current" });
    setSwitchingDatabase(CTX.connectionId, false);
    const openingCurrent = openRoutine(CTX, routine);
    finishOriginal("SELECT 'old definition';");
    await openingOriginal;

    expect(useTabsStore.getState().tabs).toHaveLength(0);
    expect(define).toHaveBeenCalledTimes(2);
    const repeated = openRoutine(CTX, routine);
    expect(define).toHaveBeenCalledTimes(2);

    finishCurrent("SELECT 'current definition';");
    await Promise.all([openingCurrent, repeated]);
    const tabs = useTabsStore.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(getEditorState(tabs[0]!.id)?.doc.toString()).toBe("SELECT 'current definition';");
  });

  it("keeps the current inspector when a definition tab is reused or opened anew", async () => {
    const define = vi.spyOn(ipc.objects, "routineDefinition").mockResolvedValue("SELECT 1;");
    await openRoutine(CTX, routine);
    const tabs = useTabsStore.getState();
    const existing = tabs.activeId;
    const current = tabs.openTable(CTX.connectionId, users);
    const stage = vi.fn(() => false);
    const stop = registerWindowWork(() => [
      {
        id: "draft",
        title: "Edit of field",
        tabId: current,
        count: 1,
        surface: "inspector",
        stage,
      },
    ]);
    try {
      await openRoutine(CTX, routine);
      expect(useTabsStore.getState().activeId).toBe(current);
      expect(define).toHaveBeenCalledOnce();
      await openRoutine(CTX, routine, true);
      expect(useTabsStore.getState().activeId).toBe(current);
      expect(useTabsStore.getState().tabs).toHaveLength(2);
      expect(stage).toHaveBeenCalledTimes(2);

      stage.mockReturnValue(true);
      await openRoutine(CTX, routine);
      expect(useTabsStore.getState().activeId).toBe(existing);
      expect(useTabsStore.getState().tabs).toHaveLength(2);
      expect(define).toHaveBeenCalledTimes(2);
      expect(stage).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it.each(["older first", "newer first"] as const)(
    "opens the latest sidebar definition when reads finish %s",
    async (order) => {
      let finishFirst!: (sql: string) => void;
      let finishSecond!: (sql: string) => void;
      vi.spyOn(ipc.objects, "routineDefinition")
        .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
        .mockReturnValueOnce(new Promise((resolve) => (finishSecond = resolve)));
      const other = { ...routine, name: "other_label" };
      const first = openRoutine(CTX, routine);
      const second = openRoutine(CTX, other);
      if (order === "older first") {
        finishFirst("SELECT 'older definition';");
        await first;
        finishSecond("SELECT 'selected definition';");
      } else {
        finishSecond("SELECT 'selected definition';");
        await second;
        finishFirst("SELECT 'older definition';");
      }
      await Promise.all([first, second]);

      const { tabs, activeId } = useTabsStore.getState();
      expect(tabs).toEqual([expect.objectContaining({ id: activeId, title: other.name })]);
      expect(getEditorState(activeId!)?.doc.toString()).toBe("SELECT 'selected definition';");
    },
  );

  it.each(["launcher", "other workspace", "another tab in the same workspace"] as const)(
    "keeps focus after leaving for the %s while a definition is read",
    async (destination) => {
      let finish!: (sql: string) => void;
      vi.spyOn(ipc.objects, "routineDefinition").mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
      );
      const opening = openRoutine(CTX, routine);
      let nextTab: string | null = null;
      if (destination === "launcher") useUiStore.setState({ view: "launcher" });
      else if (destination === "other workspace") {
        useConnectionsStore.getState().add({ ...connection, connectionId: "c2", profileId: "p2" });
        nextTab = useTabsStore.getState().newQuery("c2");
      } else {
        nextTab = useTabsStore.getState().newQuery(CTX.connectionId);
      }
      finish("SELECT 'superseded definition';");
      await opening;

      expect(useTabsStore.getState().activeId).toBe(nextTab);
      expect(useTabsStore.getState().tabs.filter((tab) => tab.title === routine.name)).toEqual([]);
      expect(useUiStore.getState().view).toBe(
        destination === "launcher" ? "launcher" : "workspace",
      );
    },
  );
});
