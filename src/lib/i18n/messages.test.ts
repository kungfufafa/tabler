import { describe, expect, it } from "vitest";
import type { UiLocale } from "./languages";
import { uiText } from "./messages";

describe("console and file manager labels", () => {
  it.each(["id", "vi", "zh-CN", "ja", "fr", "de"] as const)(
    "localizes console controls and preserves dynamic values in %s",
    (locale) => {
      for (const message of [
        "Console filter",
        "Copy SQL",
        "No meta queries",
        "Show in File Explorer",
      ]) {
        expect(uiText(message, locale)).not.toBe(message);
      }
      expect(uiText("{count} rows", locale, { count: "42" })).toContain("42");
      expect(uiText("Close console ({shortcut})", locale, { shortcut: "Ctrl+Shift+C" })).toContain(
        "Ctrl+Shift+C",
      );
      expect(
        uiText("Show the queries folder in {fileManager}", locale, {
          fileManager: "File Explorer",
        }),
      ).toContain("File Explorer");
    },
  );
});

const NO_TAG_LABELS = [
  ["en-US", "No tag"],
  ["id", "Tanpa tag"],
  ["vi", "Không có nhãn"],
  ["zh-CN", "无标签"],
  ["ja", "タグなし"],
  ["fr", "Aucun tag"],
  ["de", "Kein Tag"],
] as const satisfies readonly (readonly [UiLocale, string])[];

const GROUP_EMPTY_STATES = [
  ["en-US", "Groups", "No groups yet", "Show groups"],
  ["id", "Grup", "Belum ada grup", "Tampilkan grup"],
  ["vi", "Nhóm", "Chưa có nhóm nào", "Hiển thị nhóm"],
  ["zh-CN", "分组", "暂无分组", "显示分组"],
  ["ja", "グループ", "グループはまだありません", "グループを表示"],
  ["fr", "Groupes", "Aucun groupe pour l’instant", "Afficher les groupes"],
  ["de", "Gruppen", "Noch keine Gruppen", "Gruppen anzeigen"],
] as const satisfies readonly (readonly [UiLocale, string, string, string])[];

describe("No tag label", () => {
  it.each(NO_TAG_LABELS)("uses the $1 label", (locale, expected) => {
    expect(uiText("No tag", locale)).toBe(expected);
  });
});

describe("group combobox labels and empty state", () => {
  it.each(GROUP_EMPTY_STATES)("uses localized labels in $1", (locale, groups, empty, show) => {
    expect(uiText("Groups", locale)).toBe(groups);
    expect(uiText("No groups yet", locale)).toBe(empty);
    expect(uiText("Show groups", locale)).toBe(show);
  });
});

describe("chart export labels", () => {
  it.each(["id", "vi", "zh-CN", "ja", "fr", "de"] as const)(
    "provides chart actions and feedback in %s",
    (locale) => {
      for (const message of [
        "Copy as SVG",
        "Export PNG…",
        "Export Chart",
        "Could not export the chart",
      ])
        expect(uiText(message, locale)).not.toBe(message);
      expect(uiText("Exported {name}", locale, { name: "sales.png" })).toContain("sales.png");
    },
  );
});

describe("SQL import labels", () => {
  it.each(["id", "vi", "zh-CN", "ja", "fr", "de"] as const)(
    "localizes controls and preserves report values in %s",
    (locale) => {
      for (const message of [
        "Import SQL Dump",
        "SQL Import Report",
        "Cancel Import",
        "Retry Preview",
        "Ignore errors and continue",
        "The import was canceled.",
        "Encoding",
      ]) {
        expect(uiText(message, locale)).not.toBe(message);
      }
      expect(uiText("{statements} ran", locale, { statements: "42" })).toContain("42");
      expect(uiText("Line {line}", locale, { line: "17" })).toContain("17");
      expect(uiText("Into {name}", locale, { name: "Local" })).toContain("Local");
    },
  );
});

describe("export labels", () => {
  it.each(["id", "vi", "zh-CN", "ja", "fr", "de"] as const)(
    "localizes export controls and preserves table names in %s",
    (locale) => {
      for (const message of [
        "Search tables",
        "Select all tables",
        "Loading selected tables",
        "Retry remaining",
        "Convert line break to space",
        "Customize file name",
        "Nothing to export: include the table structure or its content.",
      ]) {
        expect(uiText(message, locale)).not.toBe(message);
      }
      expect(uiText("{part} of {table}", locale, { part: "Data", table: "users" })).toContain(
        "users",
      );
      const summary = uiText(
        "{tables} tables of {databases} databases into a folder, a file per database",
        locale,
        { tables: "12", databases: "3" },
      );
      expect(summary).toContain("12");
      expect(summary).toContain("3");
      expect(summary).not.toMatch(/\{\w+\}/);
    },
  );
});
