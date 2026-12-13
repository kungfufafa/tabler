import { describe, expect, it, vi } from "vitest";
import { isMac } from "@/lib/keys/combo";
import {
  DELETE_SHORTCUT,
  groupEntries,
  groupHeaderMenu,
  headerMenu,
  objectMenu,
  plusMenu,
  schemaNodeMenu,
  searchMenu,
  searchSettingsEntries,
  settingsEntries,
  tableMenu,
  type MenuEntry,
  type TableMenuHandlers,
  type TableMenuOptions,
} from "./menu";

/** Labels of a menu, submenus as `Label ▸ [..]`, separators as `—`. */
function labels(entries: readonly MenuEntry[]): unknown[] {
  return entries.map((e) => {
    switch (e.kind) {
      case "separator":
        return "—";
      case "sub":
        return { [e.label]: labels(e.items) };
      case "radio":
        return { [`(${e.value})`]: e.options.map((o) => o.label) };
      default:
        return e.label;
    }
  });
}

function find(entries: readonly MenuEntry[], id: string): MenuEntry | undefined {
  for (const e of entries) {
    if (e.id === id) return e;
    if (e.kind === "sub") {
      const inner = find(e.items, id);
      if (inner) return inner;
    }
  }
  return undefined;
}

const disabled = (entries: readonly MenuEntry[], id: string) => {
  const e = find(entries, id);
  return e?.kind === "item" ? (e.disabled ?? false) : undefined;
};

function tableHandlers(): TableMenuHandlers {
  return {
    newItem: vi.fn(),
    openInNewTab: vi.fn(),
    openStructure: vi.fn(),
    itemOverview: vi.fn(),
    copyName: vi.fn(),
    togglePin: vi.fn(),
    exportItems: vi.fn(),
    exportColumns: vi.fn(),
    importCsv: vi.fn(),
    importJson: vi.fn(),
    importSql: vi.fn(),
    clone: vi.fn(),
    truncate: vi.fn(),
    drop: vi.fn(),
    copyScript: vi.fn(),
    generateDiagram: vi.fn(),
  };
}

const TABLE: TableMenuOptions = {
  driver: "postgres",
  readOnly: false,
  count: 1,
  truncatable: 1,
  droppable: 1,
  isTable: true,
  allPinned: false,
};

describe("sidebar menus", () => {
  it("matches the TablePlus Windows 27.2 table menu order and labels", () => {
    const menu = tableMenu(TABLE, tableHandlers());
    expect(labels(menu)).toEqual([
      "Open in new tab",
      "Open structure",
      "Item overview",
      "Show diagram",
      "Copy name",
      "Pin to top",
      { Export: ["Export Tables…", "Export this Table with Column Selection…"] },
      { Import: ["From CSV…", "From JSON…", "From SQL dump…"] },
      {
        New: ["Table", "View", "Materialized View", "Function", "Procedure", "Schema"],
      },
      { "Copy Script As": ["CREATION", "DROP", "TRUNCATE", "Select top 100", "Laravel Migration"] },
      "Clone…",
      "Truncate…",
      "Delete…",
    ]);
    const flatten = (entries: readonly MenuEntry[]): MenuEntry[] =>
      entries.flatMap((entry) =>
        entry.kind === "sub" ? [entry, ...flatten(entry.items)] : [entry],
      );
    expect(
      flatten(menu).some(
        (entry) => (entry.kind === "sub" || entry.kind === "item") && entry.icon !== undefined,
      ),
    ).toBe(false);
  });

  it("shows only Export Tables' shortcut, as the captured TablePlus menu does", () => {
    const menu = tableMenu(TABLE, tableHandlers());
    const keys = Object.fromEntries(
      menu.flatMap((e) => {
        if (e.kind === "item" && e.shortcut) return [[e.id, e.shortcut]];
        if (e.kind === "sub")
          return e.items.flatMap((item) =>
            item.kind === "item" && item.shortcut ? [[item.id, item.shortcut]] : [],
          );
        return [];
      }),
    );
    expect(keys).toEqual({
      "export-tables": "Mod+Shift+E",
    });
    // Keyboard actions remain available even though this menu does not display their keys.
    expect(DELETE_SHORTCUT).toBe(isMac ? "Backspace" : "Delete");
  });

  it("nests export actions and only offers column selection for one target", () => {
    const on = { ...tableHandlers(), exportColumns: vi.fn() };
    const one = tableMenu(TABLE, on);
    const exportSubmenu = find(one, "export");
    expect(exportSubmenu?.kind === "sub" ? labels(exportSubmenu.items) : []).toEqual([
      "Export Tables…",
      "Export this Table with Column Selection…",
    ]);
    const exportTables = find(one, "export-tables");
    if (exportTables?.kind === "item") exportTables.onSelect();
    expect(on.exportItems).toHaveBeenCalledOnce();
    const e = find(one, "export-columns");
    if (e?.kind === "item") e.onSelect();
    expect(on.exportColumns).toHaveBeenCalledOnce();
    expect(find(tableMenu({ ...TABLE, count: 2 }, on), "export-columns")).toBeUndefined();
  });

  it("imports into the table from CSV, JSON or an SQL dump", () => {
    const on = tableHandlers();
    const m = tableMenu(TABLE, on);
    for (const id of ["import-csv", "import-json", "import-sql"]) {
      expect(disabled(m, id), id).toBe(false);
      const e = find(m, id);
      if (e?.kind === "item") e.onSelect();
    }
    expect(on.importCsv).toHaveBeenCalledOnce();
    expect(on.importJson).toHaveBeenCalledOnce();
    expect(on.importSql).toHaveBeenCalledOnce();
    const ro = tableMenu({ ...TABLE, readOnly: true }, tableHandlers());
    expect(disabled(ro, "import-json")).toBe(true);
  });

  it("counts a multi-selection and disables single-item actions", () => {
    const on = tableHandlers();
    const m = tableMenu({ ...TABLE, count: 3, truncatable: 2, droppable: 3, allPinned: true }, on);
    const l = labels(m);
    expect(l).toContain("Copy 3 names");
    expect(l).toContain("Unpin from top");
    const exportSubmenu = find(m, "export");
    expect(exportSubmenu?.kind === "sub" ? labels(exportSubmenu.items) : []).toEqual([
      "Export Tables…",
    ]);
    expect(l).toContain("Truncate 2 Items…");
    expect(l).toContain("Delete 3 Items…");
    expect(disabled(m, "clone")).toBe(true);
    expect(find(m, "rename")).toBeUndefined();
    const del = find(m, "delete");
    if (del?.kind === "item") del.onSelect();
    expect(on.drop).toHaveBeenCalledOnce();
    const script = find(m, "script-truncate");
    if (script?.kind === "item") script.onSelect();
    expect(on.copyScript).toHaveBeenCalledWith("truncate");
    const laravel = find(m, "script-laravel");
    if (laravel?.kind === "item") laravel.onSelect();
    expect(on.copyScript).toHaveBeenCalledWith("laravel");
    const diagram = find(m, "generate-diagram");
    if (diagram?.kind === "item") diagram.onSelect();
    expect(on.generateDiagram).toHaveBeenCalledOnce();
  });

  it("keeps views and read-only connections from changing data", () => {
    const view = tableMenu(
      { ...TABLE, isTable: false, truncatable: 0, allPinned: null },
      tableHandlers(),
    );
    expect(labels(view)).not.toContain("Pin to top");
    expect(disabled(view, "clone")).toBe(true);
    expect(disabled(view, "truncate")).toBe(true);
    expect(disabled(view, "import-csv")).toBe(true);
    expect(disabled(view, "import-json")).toBe(true);
    expect(disabled(view, "script-truncate")).toBe(true);
    expect(disabled(view, "script-laravel")).toBe(true);
    expect(disabled(view, "delete")).toBe(false);

    const ro = tableMenu({ ...TABLE, readOnly: true }, tableHandlers());
    for (const id of ["clone", "truncate", "delete", "new-table", "new-schema"])
      expect(disabled(ro, id), id).toBe(true);
    expect(disabled(ro, "open-new-tab")).toBe(false);
  });

  it("lists supported create actions and TablePlus's disabled SQLite choices", () => {
    const newOf = (driver: "mysql" | "sqlite") => {
      const sub = find(tableMenu({ ...TABLE, driver }, tableHandlers()), "new");
      return sub?.kind === "sub" ? labels(sub.items) : [];
    };
    expect(newOf("mysql")).toEqual(["Table", "View", "Function", "Procedure"]);
    expect(newOf("sqlite")).toEqual([
      "Table",
      "View",
      "Materialized View",
      "Function",
      "Procedure",
    ]);
  });

  it("lists routine / sequence and header menus", () => {
    const on = {
      newItem: vi.fn(),
      open: vi.fn(),
      copyName: vi.fn(),
      copyScript: vi.fn(),
      drop: vi.fn(),
    };
    const m = objectMenu({ driver: "postgres", readOnly: false, count: 2 }, on);
    expect(labels(m)).toEqual([
      "Open in New Tab",
      "Copy 2 Names",
      { "Copy Script As": ["CREATION", "DROP"] },
      "—",
      { New: ["Table", "View", "Materialized View", "Function", "Procedure", "Schema"] },
      "Delete 2 Items…",
    ]);
    const h = headerMenu(
      { driver: "sqlite", readOnly: false, overview: true },
      { newItem: vi.fn(), itemOverview: vi.fn() },
    );
    expect(labels(h)).toEqual([
      "Item Overview",
      "—",
      { New: ["Table", "View", "Materialized View", "Function", "Procedure"] },
    ]);
    const generateDiagram = vi.fn();
    const tables = headerMenu(
      { driver: "sqlite", readOnly: false, overview: true, diagram: true },
      { newItem: vi.fn(), itemOverview: vi.fn(), generateDiagram },
    );
    expect(labels(tables)).toEqual([
      "Item Overview",
      "Generate Diagram…",
      "—",
      { New: ["Table", "View", "Materialized View", "Function", "Procedure"] },
    ]);
    const entry = find(tables, "generate-diagram");
    if (entry?.kind === "item") entry.onSelect();
    expect(generateDiagram).toHaveBeenCalledOnce();
  });

  it("puts the group entries after Pin / Copy Name and lists the manual groups", () => {
    const on = { addToGroup: vi.fn(), removeFromGroup: vi.fn(), newGroup: vi.fn() };
    const items = groupEntries(
      {
        manual: [
          { id: "g1", name: "Archive" },
          { id: "g2", name: "Logs" },
        ],
        current: { id: "g2", name: "Logs" },
      },
      on,
    );
    expect(labels(items)).toEqual([
      { "Add to Group": ["Archive", "—", "New Group…"] },
      "Remove from Logs",
    ]);
    const add = find(items, "group-g1");
    if (add?.kind === "item") add.onSelect();
    expect(on.addToGroup).toHaveBeenCalledWith("g1");
    const remove = find(items, "remove-from-group");
    if (remove?.kind === "item") remove.onSelect();
    expect(on.removeFromGroup).toHaveBeenCalledOnce();

    const none = groupEntries({ manual: [], current: null }, on);
    expect(labels(none)).toEqual([{ "Add to Group": ["New Group…"] }]);

    const table = labels(tableMenu(TABLE, tableHandlers(), none));
    expect(table.slice(5, 8)).toEqual([
      "Pin to top",
      { "Add to Group": ["New Group…"] },
      { Export: ["Export Tables…", "Export this Table with Column Selection…"] },
    ]);
    const routine = labels(
      objectMenu(
        { driver: "postgres", readOnly: false, count: 1 },
        { newItem: vi.fn(), open: vi.fn(), copyName: vi.fn(), copyScript: vi.fn(), drop: vi.fn() },
        none,
      ),
    );
    expect(routine.slice(0, 3)).toEqual([
      "Open in New Tab",
      "Copy Name",
      { "Add to Group": ["New Group…"] },
    ]);

    const header = { edit: vi.fn(), remove: vi.fn() };
    const h = groupHeaderMenu(header);
    expect(labels(h)).toEqual(["Edit Group…", "Delete Group"]);
    const del = find(h, "group-delete");
    if (del?.kind === "item") del.onSelect();
    expect(header.remove).toHaveBeenCalledOnce();
  });

  it("builds the + menu with New… items, New Query and Settings", () => {
    const settings = settingsEntries(
      "postgres",
      {
        showRecent: false,
        showFunctions: true,
        showSequences: false,
        showSystemSchemas: false,
        showRowCounts: true,
        showColumns: false,
        groupByKind: false,
      },
      vi.fn(),
    );
    const newItem = vi.fn();
    const plus = plusMenu("postgres", false, settings, { newItem }, "Mod+T");
    expect(labels(plus)).toEqual([
      "New Table…",
      "New View…",
      "New Materialized View…",
      "New Function…",
      "New Procedure…",
      "New Schema…",
      "New Group…",
      "New Query",
      "—",
      {
        Settings: [
          "Show Recently Section",
          "Show Function Section",
          "Show Sequences",
          "Show System Schemas",
          "Show Row Counts",
          "Show Columns",
          "Group Items by Type",
        ],
      },
    ]);
    const group = find(plus, "new-group");
    if (group?.kind === "item") group.onSelect();
    expect(newItem).toHaveBeenCalledWith("group");
    const mysql = settingsEntries(
      "mysql",
      {
        showRecent: true,
        showFunctions: true,
        showSequences: true,
        showSystemSchemas: true,
        showRowCounts: false,
        showColumns: true,
        groupByKind: false,
      },
      vi.fn(),
    );
    expect(labels(mysql)).toEqual([
      "Show Recently Section",
      "Show Function Section",
      "Show Row Counts",
      "Show Columns",
      "Group Items by Type",
    ]);
    expect(labels(settingsEntries("sqlite", {} as never, vi.fn()))).toEqual([
      "Show Recently Section",
      "Show Row Counts",
      "Show Columns",
      "Group Items by Type",
    ]);
  });

  it("offers Lazy Load Schema Items where the connection can lazy-load", () => {
    const set = vi.fn();
    const base = {
      showRecent: false,
      showFunctions: true,
      showSequences: false,
      showSystemSchemas: false,
      showRowCounts: false,
      showColumns: false,
      groupByKind: false,
    };
    const pg = settingsEntries("postgres", { ...base, lazyLoad: true }, set);
    expect(labels(pg)).toContain("Lazy Load Schema Items");
    const lazy = find(pg, "lazyLoad");
    expect(lazy).toMatchObject({ kind: "check", checked: true });
    if (lazy?.kind === "check") lazy.onChange(false);
    expect(set).toHaveBeenCalledWith("lazyLoad", false);
    // SQLite (null) and callers that do not know it (undefined) have no such entry.
    expect(labels(settingsEntries("sqlite", { ...base, lazyLoad: null }, set))).not.toContain(
      "Lazy Load Schema Items",
    );
    expect(labels(settingsEntries("postgres", base, set))).not.toContain("Lazy Load Schema Items");
  });

  it("builds the search field menu: Search in Database…, Matching Strategy, Settings", () => {
    const set = vi.fn();
    const settings = searchSettingsEntries(
      "postgres",
      { showRecent: true, showSystemSchemas: false, lazyLoad: false },
      set,
    );
    const on = { searchInDatabase: vi.fn(), setStrategy: vi.fn() };
    const m = searchMenu({ strategy: "contains", settings, canSearchDatabase: true }, on);
    expect(labels(m)).toEqual([
      "Search in Database…",
      "—",
      { "Matching Strategy": [{ "(contains)": ["Fuzzy", "Contains", "Prefix", "Regex"] }] },
      {
        Settings: ["Show Recently Section", "Load System Schemas", "Lazy Load Item in Schema"],
      },
    ]);
    const search = find(m, "search-database");
    if (search?.kind === "item") search.onSelect();
    expect(on.searchInDatabase).toHaveBeenCalledOnce();
    const radio = find(m, "strategy");
    if (radio?.kind === "radio") {
      radio.onChange("regex");
      radio.onChange("bogus");
    }
    expect(on.setStrategy).toHaveBeenCalledTimes(1);
    expect(on.setStrategy).toHaveBeenCalledWith("regex");
    const system = find(m, "showSystemSchemas");
    if (system?.kind === "check") system.onChange(true);
    expect(set).toHaveBeenCalledWith("showSystemSchemas", true);
    // MySQL has no system schemas to load; SQLite does not lazy-load.
    expect(
      labels(
        searchSettingsEntries(
          "mysql",
          { showRecent: false, showSystemSchemas: false, lazyLoad: true },
          set,
        ),
      ),
    ).toEqual(["Show Recently Section", "Lazy Load Item in Schema"]);
    expect(
      labels(
        searchSettingsEntries(
          "sqlite",
          { showRecent: false, showSystemSchemas: false, lazyLoad: null },
          set,
        ),
      ),
    ).toEqual(["Show Recently Section"]);
    const offline = searchMenu({ strategy: "fuzzy", settings, canSearchDatabase: false }, on);
    expect(disabled(offline, "search-database")).toBe(true);
  });

  it("puts New group in New ▸ where the sidebar keeps groups", () => {
    const on = tableHandlers();
    const sub = find(tableMenu({ ...TABLE, groups: true }, on), "new");
    expect(sub?.kind === "sub" ? labels(sub.items).at(-1) : null).toBe("New group");
    const group = find(tableMenu({ ...TABLE, groups: true }, on), "new-group");
    if (group?.kind === "item") group.onSelect();
    expect(on.newItem).toHaveBeenCalledWith("group");
    const header = headerMenu(
      { driver: "mysql", readOnly: true, overview: true, groups: true },
      { newItem: vi.fn(), itemOverview: vi.fn() },
    );
    const headerNew = find(header, "new");
    expect(headerNew?.kind === "sub" ? labels(headerNew.items) : []).toEqual([
      "Table",
      "View",
      "Function",
      "Procedure",
      "New group",
    ]);
    // Grouping does not change the schema, so read-only connections keep it.
    expect(disabled(header, "new-group")).toBe(false);
  });

  it("lists a schema node's menu (lazy load)", () => {
    const on = {
      newItem: vi.fn(),
      itemOverview: vi.fn(),
      generateDiagram: vi.fn(),
      copyName: vi.fn(),
      reload: vi.fn(),
      collapseAll: vi.fn(),
    };
    const m = schemaNodeMenu(
      { driver: "postgres", readOnly: false, loaded: false, diagram: true },
      on,
    );
    expect(labels(m)).toEqual([
      "Item Overview",
      "Generate Diagram…",
      "Copy Name",
      "—",
      "Reload Items",
      "Collapse All",
      "—",
      { New: ["Table", "View", "Materialized View", "Function", "Procedure", "Schema"] },
    ]);
    expect(disabled(m, "reload")).toBe(true);
    for (const id of ["item-overview", "generate-diagram", "copy-name", "collapse-all"]) {
      const e = find(m, id);
      if (e?.kind === "item") e.onSelect();
    }
    expect(on.itemOverview).toHaveBeenCalledOnce();
    expect(on.generateDiagram).toHaveBeenCalledOnce();
    expect(on.copyName).toHaveBeenCalledOnce();
    expect(on.collapseAll).toHaveBeenCalledOnce();
    const loaded = schemaNodeMenu(
      { driver: "mysql", readOnly: false, loaded: true, diagram: false },
      on,
    );
    expect(labels(loaded)).not.toContain("Generate Diagram…");
    expect(disabled(loaded, "reload")).toBe(false);
  });
});
