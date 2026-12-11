import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isRestoreSessionSwitchHeld,
  releaseRestoreEdits,
  setCommitting,
  workspaceBusyReason,
} from "@/features/commit/store";
import { beginConnectionSessionChange } from "@/features/connections/sessionChange";
import * as quickLook from "@/features/datagrid/quicklook/QuickLookWindowHost";
import type { QuickLookWindowContext } from "@/features/datagrid/quicklook/windowContext";
import { setResultStaging, useResultsStore } from "@/features/results/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { emptyStaging, insertRow, undo } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import {
  cancelHeldRestoreReads,
  checkLocalRestoreEdits,
  holdLocalRestoreEdits,
  pendingRestoreEdits,
  resolveRestoreTarget,
  type RestoreWorkspaceTarget,
} from "./restoreWorkspaceState";

function open(
  connectionId: string,
  profile: { id: string; driver: ConnectionInfo["driver"] },
  currentDatabase: string | null,
) {
  useConnectionsStore.getState().add({
    connectionId,
    profileId: profile.id,
    name: profile.id,
    color: null,
    driver: profile.driver,
    serverVersion: "1",
    currentDatabase,
    currentUser: null,
    tunnel: null,
    readOnly: false,
  });
}

function stage(connectionId: string, schema: string | null, name: string) {
  const tabId = useTabsStore.getState().openTable(connectionId, { schema, name });
  useTableTabsStore.getState().update(tabId, { staging: insertRow(emptyStaging(), "new:0", []) });
  return tabId;
}

function stageResult(connectionId: string, schema: string | null, name: string) {
  const tabId = useTabsStore.getState().newQuery(connectionId);
  const resultId = `result:${tabId}`;
  const table = { schema, name };
  setResultStaging(tabId, resultId, (s) => insertRow(s, "new:0", []), {
    table,
    meta: {
      table,
      kind: "table",
      columns: [],
      primaryKey: [],
      indexes: [],
      foreignKeys: [],
      triggers: [],
      comment: null,
      rowEstimate: null,
      ddl: null,
      checks: [],
      options: null,
    },
    columns: [],
    keyIndexes: [],
  });
  return { tabId, resultId };
}

afterEach(() => {
  vi.restoreAllMocks();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useResultsStore.setState({ edits: {} });
  useStructureStore.setState({ byTab: {} });
});

it("stops waiting on an aborted endpoint lookup before the IPC reply arrives", async () => {
  let sendReply!: (ids: string[]) => void;
  const pending = new Promise<string[]>((resolve) => (sendReply = resolve));
  const lookup = vi.spyOn(ipc.backup, "restoreConnections").mockReturnValueOnce(pending);
  const controller = new AbortController();
  const cancel = new Error("Restore canceled");
  const target = { id: "target", driver: "postgres" } as const;
  const waiting = resolveRestoreTarget(target, "reports", "reservation", controller.signal);
  const canceled = expect(waiting).rejects.toBe(cancel);

  try {
    expect(lookup).toHaveBeenCalledExactlyOnceWith(target.id, "reports", "reservation");
    controller.abort(cancel);
    await canceled;
  } finally {
    sendReply(["late-connection"]);
  }
});

it("carries the whole-profile scope from the reviewed target without changing native lookup", async () => {
  const lookup = vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue(["target-session"]);
  const profile = { id: "target", driver: "postgres" } as const;
  await expect(resolveRestoreTarget(profile, "reports")).resolves.toEqual({
    ...profile,
    connectionIds: ["target-session"],
  });
  await expect(
    resolveRestoreTarget({ ...profile, wholeProfile: true }, "reports", "reserved"),
  ).resolves.toEqual({ ...profile, connectionIds: ["target-session"], wholeProfile: true });
  expect(lookup.mock.calls).toEqual([
    ["target", "reports"],
    ["target", "reports", "reserved"],
  ]);
});

describe("holdLocalRestoreEdits", () => {
  const profile = { id: "target", driver: "postgres" } as const;

  it("includes other databases in a whole-profile hold and waits for their active commit", () => {
    open("reports", profile, "reports");
    open("warehouse", { ...profile, id: "alias" }, "warehouse");
    open("unrelated", profile, "warehouse");
    const reservation = crypto.randomUUID();
    const hold = () =>
      holdLocalRestoreEdits(reservation, ["reports", "warehouse"], "reports", true);
    try {
      setCommitting("warehouse", true);
      expect(hold).toThrow("Wait for the target workspace's commit to finish");
      expect(workspaceBusyReason("reports")).toBeNull();
      setCommitting("warehouse", false);
      hold();
      expect(workspaceBusyReason("reports")).toBe("Wait for Restore to finish");
      expect(workspaceBusyReason("warehouse")).toBe("Wait for Restore to finish");
      expect(workspaceBusyReason("unrelated")).toBeNull();
      expect(isRestoreSessionSwitchHeld("unrelated")).toBe(false);
    } finally {
      setCommitting("warehouse", false);
      releaseRestoreEdits(reservation);
    }
  });

  it("blocks a same-ID database switch after a clean check and releases it with the reservation", async () => {
    open("reports-primary", profile, "reports");
    open("same-endpoint", { ...profile, id: "alias" }, "warehouse");
    open("other-endpoint", { ...profile, id: "other" }, "warehouse");
    const qc = new QueryClient();
    const native = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementation(async (connectionId, database) => ({
        ...useConnectionsStore.getState().byId[connectionId]!.info,
        currentDatabase: database,
      }));
    const reservation = crypto.randomUUID();
    try {
      holdLocalRestoreEdits(reservation, ["reports-primary", "same-endpoint"], "reports");
      expect(workspaceBusyReason("reports-primary")).toBe("Wait for Restore to finish");
      expect(workspaceBusyReason("same-endpoint")).toBeNull();
      expect(isRestoreSessionSwitchHeld("same-endpoint")).toBe(true);
      await expect(switchDatabase(qc, "same-endpoint", "reports")).resolves.toBe(false);
      expect(native).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().byId["same-endpoint"]?.info.currentDatabase).toBe(
        "warehouse",
      );
      await expect(switchDatabase(qc, "other-endpoint", "reports")).resolves.toBe(true);
      releaseRestoreEdits(reservation);
      await expect(switchDatabase(qc, "same-endpoint", "reports")).resolves.toBe(true);
      expect(native.mock.calls).toEqual([
        ["other-endpoint", "reports"],
        ["same-endpoint", "reports"],
      ]);
    } finally {
      releaseRestoreEdits(reservation);
      qc.clear();
    }
  });

  it.each(["awaiting confirmation", "running"] as const)(
    "refuses a clean hold while a same-endpoint database switch is %s",
    (phase) => {
      open("reports-primary", profile, "reports");
      open("same-endpoint", { ...profile, id: "alias" }, "warehouse");
      const reservation = crypto.randomUUID();
      const hold = () =>
        holdLocalRestoreEdits(reservation, ["reports-primary", "same-endpoint"], "reports");
      const finish =
        phase === "awaiting confirmation"
          ? beginConnectionSessionChange("same-endpoint", "database")
          : undefined;
      const markSwitch = (value: boolean) =>
        useConnectionsStore.getState().setSwitchingDatabase("same-endpoint", value);
      if (phase === "running") markSwitch(true);
      try {
        expect(hold).toThrow("Wait for the database switch to finish");
        expect(workspaceBusyReason("reports-primary")).toBeNull();
        expect(isRestoreSessionSwitchHeld("same-endpoint")).toBe(false);
      } finally {
        finish?.();
        markSwitch(false);
        releaseRestoreEdits(reservation);
      }
    },
  );
});

it.each([
  { driver: "mysql", scope: undefined, unaffectedDatabase: true },
  { driver: "mysql", scope: true, unaffectedDatabase: false },
  { driver: "postgres", scope: true, unaffectedDatabase: false },
] as const)(
  "keeps held $driver metadata and counts within Restore scope $scope",
  async ({ driver, scope, unaffectedDatabase }) => {
    const profile = { id: "target", driver } as const;
    open("alias", profile, "audit");
    open("other-connection", profile, "shop");
    stage("alias", "SHOP", "orders");
    stage("alias", "audit", "orders");
    stage("other-connection", "SHOP", "orders");
    const orders = { schema: "SHOP", name: "orders" };
    const qc = new QueryClient();
    let finish!: (value: string) => void;
    const response = new Promise<string>((resolve) => (finish = resolve));
    const reload = (queryKey: QueryKey) => {
      const controller: { signal?: AbortSignal } = {};
      qc.setQueryData(queryKey, "loaded");
      const pending = qc
        .fetchQuery({
          queryKey,
          queryFn: ({ signal }) => {
            controller.signal = signal;
            return response;
          },
        })
        .catch(() => undefined);
      return { queryKey, controller, pending };
    };
    const meta = reload(rowKeys.meta("alias", orders));
    const count = reload(rowKeys.count("alias", orders, null, 0));
    const otherDb = reload(rowKeys.meta("alias", { ...orders, schema: "audit" }));
    const otherConnection = reload(rowKeys.count("other-connection", orders, null, 0));
    const loads = [meta, count, otherDb, otherConnection];
    try {
      cancelHeldRestoreReads(qc, "alias", "shop", scope);
      expect(loads.map(({ controller }) => controller.signal?.aborted)).toEqual([
        true,
        true,
        !unaffectedDatabase,
        false,
      ]);
      finish("late");
      await Promise.all(loads.map(({ pending }) => pending));
      expect(loads.map(({ queryKey }) => qc.getQueryData(queryKey))).toEqual([
        "loaded",
        "loaded",
        unaffectedDatabase ? "late" : "loaded",
        "late",
      ]);
    } finally {
      finish("late");
      await Promise.all(loads.map(({ pending }) => pending));
      qc.clear();
    }
  },
);

it("checks and qualifies detached Quick Look drafts in other databases of the resolved profile", async () => {
  const profile = { id: "target", driver: "postgres" } as const;
  open("reports", profile, "reports");
  open("warehouse", { ...profile, id: "alias" }, "warehouse");
  open("unrelated", profile, "warehouse");
  const column: QuickLookWindowContext["column"] = {
    id: "notes",
    name: "notes",
    kind: "text",
    dataType: "text",
    nullable: true,
    isPk: false,
    hasDefault: false,
    isAutoInc: false,
    align: "left",
    editable: true,
  };
  const cell: QuickLookWindowContext = {
    tabId: "query",
    connectionId: "warehouse",
    database: "warehouse",
    table: { schema: "audit", name: "events" },
    rowKey: "row:1",
    backendKey: null,
    columnIndex: 0,
    rowNumber: 1,
    columns: [column],
    column,
    value: { t: "null" },
    rowCells: [{ t: "null" }],
    original: null,
    editable: true,
  };
  const candidates = [
    cell,
    { ...cell, connectionId: "unrelated", table: { ...cell.table, name: "otherEndpoint" } },
    { ...cell, database: "previous", table: { ...cell.table, name: "staleDestination" } },
  ];
  const check = vi
    .spyOn(quickLook, "checkQuickLookRestoreEdits")
    .mockImplementation(async (_, matches, _signal, label) =>
      candidates.filter(matches).map((context) => label?.(context) ?? context.table.name),
    );
  const narrow: RestoreWorkspaceTarget = { connectionIds: ["reports", "warehouse"] };
  const narrowReservation = crypto.randomUUID();
  const wideReservation = crypto.randomUUID();
  try {
    await expect(checkLocalRestoreEdits(narrow, "reports", narrowReservation)).resolves.toEqual([]);
    expect(workspaceBusyReason("warehouse")).toBeNull();
    releaseRestoreEdits(narrowReservation);
    await expect(
      checkLocalRestoreEdits({ ...narrow, wholeProfile: true }, "reports", wideReservation),
    ).resolves.toEqual(["warehouse.audit.events"]);
    expect(workspaceBusyReason("warehouse")).toBe("Wait for Restore to finish");
    expect(workspaceBusyReason("unrelated")).toBeNull();
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    releaseRestoreEdits(narrowReservation);
    releaseRestoreEdits(wideReservation);
  }
});

describe("pendingRestoreEdits", () => {
  it("reports qualified PostgreSQL rows, Structure and results across the resolved profile", () => {
    const profile = { id: "target", driver: "postgres" } as const;
    open("reports", profile, "reports");
    open("warehouse", { ...profile, id: "alias" }, "warehouse");
    open("unrelated", profile, "warehouse");
    stage("reports", "public", "orders");
    stage("warehouse", "public", "orders");
    stage("unrelated", "private", "unrelatedOrders");
    stageResult("warehouse", "analytics", "aliasedResult");
    const table = { schema: "private", name: "audit" };
    const structure = useTabsStore.getState().openTable("warehouse", table);
    useTabsStore.getState().setView(structure, "structure");
    useStructureStore
      .getState()
      .stage(structure, () => [{ op: "dropColumn", table, name: "legacy" }]);

    const connectionIds = ["reports", "warehouse"];
    expect(pendingRestoreEdits({ connectionIds }, "reports")).toEqual(["orders"]);
    expect(pendingRestoreEdits({ connectionIds, wholeProfile: true }, "reports")).toEqual([
      "reports.public.orders",
      "warehouse.public.orders",
      "warehouse.analytics.aliasedResult",
      "warehouse.private.audit",
    ]);
  });

  it("uses each qualified MySQL database name rather than the connection's default", () => {
    const profile = { id: "target", driver: "mysql" } as const;
    open("mysql", profile, "shop");
    stage("mysql", null, "orders");
    stage("mysql", "audit", "orders");
    stageResult("mysql", "warehouse", "inventory");
    const connectionIds = ["mysql"];
    expect(pendingRestoreEdits({ connectionIds }, "shop")).toEqual(["orders"]);
    expect(pendingRestoreEdits({ connectionIds, wholeProfile: true }, "shop")).toEqual([
      "shop.orders",
      "audit.orders",
      "warehouse.inventory",
    ]);
  });
  it("checks unstaged result edits against the qualified MySQL target and original connection", () => {
    const profile = { id: "target", driver: "mysql" } as const;
    open("active", profile, "shop");
    open("other-connection", profile, "shop");
    const stop = registerWindowWork(() => [
      {
        id: "qualified",
        title: "Edit of note",
        count: 1,
        tableTarget: {
          connectionId: "active",
          database: "shop",
          table: { schema: "Audit", name: "orders" },
        },
      },
      {
        id: "stale-database",
        title: "Edit of note",
        count: 1,
        tableTarget: {
          connectionId: "active",
          database: "old",
          table: { schema: "Audit", name: "oldOrders" },
        },
      },
      {
        id: "other-connection",
        title: "Edit of note",
        count: 1,
        tableTarget: {
          connectionId: "other-connection",
          database: "shop",
          table: { schema: "Audit", name: "otherOrders" },
        },
      },
    ]);
    try {
      const target = { connectionIds: ["active"] };
      expect(pendingRestoreEdits(target, "AUDIT")).toEqual(["orders"]);
      expect(pendingRestoreEdits(target, "shop")).toEqual([]);
    } finally {
      stop();
    }
  });

  it("matches PostgreSQL's exact database across resolved connections, schemas and views", () => {
    const profile = { id: "target", driver: "postgres" } as const;
    open("reports-primary", profile, "reports");
    open("reports-secondary", { ...profile, id: "alias" }, "reports");
    open("reports-other-case", profile, "Reports");
    open("reports-other-endpoint", profile, "reports");
    const orders = stage("reports-primary", "sales", "orders");
    useTabsStore.getState().setView(orders, "structure");
    stage("reports-secondary", "sales", "orders");
    stage("reports-secondary", "public", "users");
    stage("reports-other-case", "public", "wrongDatabase");
    stage("reports-other-endpoint", "public", "wrongEndpoint");
    useTabsStore.getState().openTable("reports-primary", { schema: "public", name: "clean" });

    const target = {
      connectionIds: ["reports-primary", "reports-secondary", "reports-other-case"],
    };
    expect(pendingRestoreEdits(target, "reports")).toEqual(["orders", "users"]);
    expect(pendingRestoreEdits(target, "Reports")).toEqual(["wrongDatabase"]);
  });

  it("includes staged result rows on an alias and ignores history and unrelated connections", () => {
    const profile = { id: "target", driver: "postgres" } as const;
    open("reports", profile, "reports");
    open("other-db", profile, "Reports");
    open("other-profile", { ...profile, id: "source" }, "reports");
    stageResult("reports", "sales", "orders");
    stageResult("other-db", "public", "wrongDatabase");
    stageResult("other-profile", "public", "wrongProfile");
    open("reports-alias", { ...profile, id: "alias" }, "reports");
    stageResult("reports-alias", "public", "aliasedResult");
    const undone = stageResult("reports", "sales", "undone");
    setResultStaging(undone.tabId, undone.resultId, undo);

    const target = { connectionIds: ["reports", "reports-alias", "other-db"] };
    expect(pendingRestoreEdits(target, "reports")).toEqual(["orders", "aliasedResult"]);
    expect(pendingRestoreEdits(target, "Reports")).toEqual(["wrongDatabase"]);

    stage("reports", "sales", "orders");
    expect(pendingRestoreEdits(target, "reports")).toEqual(["orders", "aliasedResult"]);
  });

  it("follows qualified MySQL tabs across databases and matches database names case-insensitively", () => {
    const profile = { id: "target", driver: "mysql" } as const;
    open("mysql-audit", profile, "audit");
    open("mysql-shop", profile, "Shop");
    open("mysql-no-default", profile, null);
    open("mysql-other-profile", { ...profile, id: "source" }, "shop");
    stage("mysql-audit", "SHOP", "orders");
    stage("mysql-audit", null, "auditDefault");
    stage("mysql-shop", "audit", "auditQualified");
    stage("mysql-shop", "shop", "orders");
    stage("mysql-shop", null, "customers");
    stage("mysql-no-default", "shop", "products");
    stage("mysql-no-default", null, "unqualifiedWithoutDatabase");
    stage("mysql-other-profile", "shop", "wrongProfile");
    stageResult("mysql-audit", "SHOP", "inventory");

    const target = { connectionIds: ["mysql-audit", "mysql-shop", "mysql-no-default"] };
    expect(pendingRestoreEdits(target, "shop")).toEqual([
      "orders",
      "inventory",
      "customers",
      "products",
    ]);
    expect(pendingRestoreEdits(target, "AUDIT")).toEqual(["auditDefault", "auditQualified"]);
  });

  it("includes staged Structure changes on matching aliases and excludes other databases", () => {
    const original = { id: "target", driver: "mysql" } as const;
    open("target", original, "shop");
    open("same-endpoint", { ...original, id: "alias" }, "audit");
    open("other-endpoint", original, "shop");
    const tabs = useTabsStore.getState();
    const structure = useStructureStore.getState();
    for (const [connectionId, schema, name] of [
      ["same-endpoint", "SHOP", "orders"],
      ["same-endpoint", "audit", "events"],
      ["other-endpoint", "shop", "wrongEndpoint"],
    ] as const) {
      const table = { schema, name };
      const tabId = tabs.openTable(connectionId, table);
      tabs.setView(tabId, "structure");
      structure.stage(tabId, () => [{ op: "dropColumn", table, name: "legacy" }]);
    }

    const target = { connectionIds: ["target", "same-endpoint"] };
    expect(pendingRestoreEdits(target, "shop")).toEqual(["orders"]);
    expect(pendingRestoreEdits(target, "AUDIT")).toEqual(["events"]);
  });
});
