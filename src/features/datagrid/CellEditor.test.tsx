import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdRestoreEdits, releaseRestoreEdits, resetCommitStore } from "@/features/commit/store";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { DEFAULT_PREFS, resetPrefsForTests, setPref } from "@/stores/prefs";
import { stageTabDrafts, useTabsStore, windowWork, type TableDraftTarget } from "@/stores/tabs";
import type { Value, ValueKind } from "@/lib/ipc";
import { CellEditor } from "./CellEditor";
import type { GridColumn } from "./types";
import { CellDraftTabContext, CellDraftTableContext } from "./useDraftWork";

const col = (kind: ValueKind, extra: Partial<GridColumn> = {}): GridColumn => ({
  id: "c",
  name: "c",
  kind,
  dataType: kind,
  nullable: true,
  isPk: false,
  hasDefault: false,
  isAutoInc: false,
  editable: true,
  align: "left",
  ...extra,
});

function renderEditor(
  column: GridColumn,
  previous: Value,
  initialText: string,
  typed = false,
  target: TableDraftTarget | null = null,
  tabId: string | null = null,
) {
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  render(
    <CellDraftTabContext.Provider value={tabId}>
      <CellDraftTableContext.Provider value={target}>
        <CellEditor
          col={column}
          previous={previous}
          initialText={initialText}
          typed={typed}
          left={0}
          top={0}
          width={120}
          height={28}
          onCommit={onCommit}
          onCancel={onCancel}
        />
      </CellDraftTableContext.Provider>
    </CellDraftTabContext.Provider>,
  );
  return { onCommit, onCancel };
}

describe("CellEditor", () => {
  it.each(["before", "saved draft"])(
    "blocks edits in the same task as a Restore hold without clearing %s",
    (text) => {
      const target = {
        connectionId: "reports",
        database: "reports",
        table: { schema: "public", name: "records" },
      };
      const { onCommit, onCancel } = renderEditor(
        col("text"),
        { t: "text", v: "before" },
        text,
        false,
        target,
      );
      const input = screen.getByRole("textbox", { name: "Edit c" });
      try {
        act(() => {
          holdRestoreEdits("restore", [target.connectionId]);
          expect(input).not.toHaveAttribute("readonly");
          fireEvent.change(input, { target: { value: "late input" } });
          fireEvent.keyDown(input, { key: "Enter" });
        });
        expect(input).toHaveValue(text);
        expect(input).toHaveAttribute("readonly");
        expect(onCommit).not.toHaveBeenCalled();
        expect(onCancel).not.toHaveBeenCalled();

        act(() => releaseRestoreEdits("restore"));
        fireEvent.change(input, { target: { value: "after Restore" } });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(onCommit).toHaveBeenCalledExactlyOnceWith(
          { t: "text", v: "after Restore" },
          "enter",
        );
      } finally {
        act(resetCommitStore);
      }
    },
  );

  it("keeps the draft available to retry when staging refuses an edit", () => {
    const { onCommit } = renderEditor(col("text"), { t: "text", v: "before" }, "before");
    onCommit.mockReturnValueOnce(false);
    const input = screen.getByRole("textbox", { name: "Edit c" });
    fireEvent.change(input, { target: { value: "keep me" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("keep me");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith({ t: "text", v: "keep me" }, "enter");
  });
  it("edits multi-line text in a textarea and keeps the line break on ↩", () => {
    const { onCommit } = renderEditor(col("text"), { t: "text", v: "a\nb" }, "a\nb");
    const area = screen.getByRole("textbox", { name: "Edit c" });
    expect(area.tagName).toBe("TEXTAREA");
    expect((area as HTMLTextAreaElement).value).toBe("a\nb");
    expect(screen.getByText("save · new line · cancel")).toHaveTextContent(
      "Enter save · Alt+Enter new line · Escape cancel",
    );
    fireEvent.keyDown(area, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith({ t: "text", v: "a\nb" }, "enter");
  });

  it("switches the single-line input to multi-line with ⌥↩", () => {
    const { onCommit } = renderEditor(col("text"), { t: "text", v: "ab" }, "ab");
    const input = screen.getByRole("textbox", { name: "Edit c" }) as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    const area = screen.getByRole("textbox", { name: "Edit c" }) as HTMLTextAreaElement;
    expect(area.tagName).toBe("TEXTAREA");
    expect(area.value).toBe("a\nb");
    fireEvent.keyDown(area, { key: "Escape" });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it.each([
    ["inline", "draft"],
    ["multiline", "draft\nwith a second line"],
  ])("keeps the %s draft when the native window loses focus", (_mode, text) => {
    const { onCommit, onCancel } = renderEditor(col("text"), { t: "text", v: "before" }, text);
    const editor = screen.getByRole("textbox", { name: "Edit c" });
    const documentFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      fireEvent.blur(editor, { relatedTarget: null });
      expect(onCommit).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
      expect(editor).toHaveValue(text);
    } finally {
      documentFocus.mockRestore();
    }

    // Clicking a non-focusable part of the same page also has no relatedTarget.
    expect(document.hasFocus()).toBe(true);
    fireEvent.blur(editor, { relatedTarget: null });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "text", v: text }, "blur");
  });

  it("does not commit after ⎋ even when the input then blurs", () => {
    const { onCommit, onCancel } = renderEditor(col("text"), { t: "text", v: "x" }, "y", true);
    const input = screen.getByRole("textbox", { name: "Edit c" });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("opens JSON in a dialog that disables Save while the text is invalid", () => {
    const { onCommit } = renderEditor(
      col("json", { dataType: "jsonb" }),
      { t: "json", v: '{"a":1}' },
      '{"a":1}',
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Edit JSON — c (jsonb)")).toBeInTheDocument();
    const area = within(dialog).getByRole("textbox") as HTMLTextAreaElement;
    expect(area.value).toBe('{\n  "a": 1\n}');
    const save = within(dialog).getByRole("button", { name: /Save/ });
    expect(save).toBeEnabled();
    fireEvent.change(area, { target: { value: '{"a":' } });
    expect(save).toBeDisabled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/JSON/);
    fireEvent.change(area, { target: { value: '{"a": 2}' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(onCommit).toHaveBeenCalledWith({ t: "json", v: '{"a": 2}' }, "enter");
  });

  it("saving the JSON dialog unchanged keeps the stored text", () => {
    const { onCommit } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onCommit).toHaveBeenCalledWith({ t: "json", v: '{"a":1}' }, "enter");
  });

  it("offers NULL for a nullable bool and commits it", () => {
    const { onCommit } = renderEditor(col("bool"), { t: "bool", v: true }, "true");
    const select = screen.getByRole("combobox", { name: "Edit c" }) as HTMLSelectElement;
    const options = within(select)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["true", "false", "NULL"]);
    fireEvent.change(select, { target: { value: select.options[2]!.value } });
    expect(onCommit).toHaveBeenCalledWith({ t: "null" }, "enter");
  });

  it("keeps a pending keyboard choice when the native window loses focus", () => {
    const { onCommit, onCancel } = renderEditor(col("bool"), { t: "bool", v: true }, "true");
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Edit c" });
    const next = within(select).getByRole<HTMLOptionElement>("option", { name: "false" });
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.change(select, { target: { value: next.value } });
    const documentFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      fireEvent.blur(select, { relatedTarget: null });
      expect(onCancel).not.toHaveBeenCalled();
      expect(onCommit).not.toHaveBeenCalled();
      expect(select).toHaveDisplayValue("false");
    } finally {
      documentFocus.mockRestore();
    }

    fireEvent.keyDown(select, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "bool", v: false }, "enter");
  });

  it("guards closing a keyboard choice and stages it before switching to Structure", () => {
    const tabs = useTabsStore.getState();
    const id = tabs.openTable("choice-qa", { schema: "public", name: "records" });
    try {
      const { onCommit, onCancel } = renderEditor(
        col("bool"),
        { t: "bool", v: true },
        "true",
        false,
        null,
        id,
      );
      const select = screen.getByRole("combobox", { name: "Edit c" });
      fireEvent.keyDown(select, { key: "ArrowDown" });
      fireEvent.change(select, { target: { value: "false" } });
      expect(onCommit).not.toHaveBeenCalled();

      act(() => expect(tabs.requestClose([id])).toBe(false));
      expect(useTabsStore.getState().closeRequest).toMatchObject({ ids: [id] });
      expect(windowWork()).toContainEqual(expect.objectContaining({ tabId: id, count: 1 }));
      act(tabs.cancelClose);
      expect(select).toHaveDisplayValue("false");

      onCommit.mockReturnValueOnce(false);
      act(() => tabs.setView(id, "structure"));
      expect(useTabsStore.getState().tabs.find((tab) => tab.id === id)?.kind).toBe("table");
      expect(select).toHaveDisplayValue("false");

      act(() => tabs.setView(id, "structure"));
      expect(onCommit.mock.calls).toEqual([
        [{ t: "bool", v: false }, "blur"],
        [{ t: "bool", v: false }, "blur"],
      ]);
      expect(useTabsStore.getState().tabs.find((tab) => tab.id === id)?.kind).toBe("structure");
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      act(() => tabs.forceClose([id], { keepHistory: false }));
    }
  });

  it("stages the chosen enum value when navigating from a type-to-select editor", () => {
    const tabId = "typed-choice-tab";
    const { onCommit } = renderEditor(
      col("enum", { enumValues: ["admin", "viewer"] }),
      { t: "enum", v: "viewer" },
      "a",
      true,
      null,
      tabId,
    );
    expect(screen.getByRole("combobox", { name: "Edit c" })).toHaveDisplayValue("admin");
    expect(windowWork().filter((work) => work.tabId === tabId)).toHaveLength(1);
    expect(stageTabDrafts([tabId])).toBe(true);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "enum", v: "admin" }, "blur");
  });

  it("has no NULL option for a NOT NULL enum", () => {
    renderEditor(
      col("enum", { nullable: false, enumValues: ["admin", "viewer"] }),
      { t: "enum", v: "viewer" },
      "viewer",
    );
    const select = screen.getByRole("combobox", { name: "Edit c" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["admin", "viewer"]);
  });

  it("stages the empty enum member from the DEFAULT placeholder", () => {
    const { onCommit, onCancel } = renderEditor(
      col("enum", { enumValues: ["", "viewer"] }),
      { t: "default" },
      "DEFAULT",
    );
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Edit c" });
    expect(select.selectedOptions[0]).toBe(within(select).getByRole("option", { name: "DEFAULT" }));
    expect(select.selectedOptions[0]).toBeDisabled();

    fireEvent.change(select, { target: { value: "" } });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "enum", v: "" }, "enter");
    expect(onCancel).not.toHaveBeenCalled();
    expect(within(select).getByRole("option", { name: "Empty string" })).toBeEnabled();
  });

  it("keeps the stored empty enum selected when the cell editor reopens", () => {
    const { onCommit, onCancel } = renderEditor(
      col("enum", { enumValues: ["viewer", ""] }),
      { t: "enum", v: "" },
      "",
    );
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Edit c" });
    expect(select).toHaveValue("");
    fireEvent.keyDown(select, { key: "Tab" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "enum", v: "" }, "tab");
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("CellEditor ▸ Auto convert empty Numeric, UUID, JSON or Array to NULL", () => {
  afterEach(() => resetPrefsForTests());

  it("commits NULL for an emptied number in a nullable column", () => {
    const { onCommit } = renderEditor(col("int"), { t: "int", v: 3 }, "");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith({ t: "null" }, "enter");
  });

  it("leaves NOT NULL columns and a disabled preference to the type's own check", () => {
    const strict = renderEditor(col("uuid", { nullable: false }), { t: "null" }, "");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Enter" });
    expect(strict.onCommit).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a UUID")).toBeInTheDocument();
  });

  it("is off when the preference is", () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, gridAutoNullEmpty: false });
    const { onCommit } = renderEditor(col("int"), { t: "int", v: 3 }, "");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a whole number")).toBeInTheDocument();
  });

  it("stores the text NULL in a text column as text", () => {
    const { onCommit } = renderEditor(col("text"), { t: "null" }, "NULL");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith({ t: "text", v: "NULL" }, "enter");
  });
});

describe("CellEditor ▸ ⌘S stages the edit and commits the tab", () => {
  const offs: Array<() => void> = [];
  afterEach(() => {
    offs.splice(0).forEach((off) => off());
    resetPrefsForTests();
  });
  const ctrlS = { key: "s", code: "KeyS", ctrlKey: true };

  /** Registers `grid.commit` and records the order of the editor's commit and the tab's. */
  function watch(onCommit: ReturnType<typeof vi.fn>) {
    const order: string[] = [];
    onCommit.mockImplementation(() => void order.push("stage"));
    const commit = vi.fn(() => void order.push("commit"));
    offs.push(actions.register("grid.commit", commit));
    return { commit, order };
  }

  it("inline input: stages the typed value where the cell is, then runs grid.commit once", async () => {
    const { onCommit, onCancel } = renderEditor(col("int"), { t: "int", v: 3 }, "7");
    const { commit, order } = watch(onCommit);
    const input = screen.getByRole("textbox", { name: "Edit c" });
    expect(fireEvent.keyDown(input, ctrlS)).toBe(false); // preventDefault: no browser "save page"
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ t: "int", v: 7 }, "blur");
    // Not in the same tick: the tab has to render the staged edit first.
    expect(commit).not.toHaveBeenCalled();
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["stage", "commit"]);
    // The blur that follows the editor closing stages nothing twice.
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("inline input: uses the current Commit Changes shortcut in an open editor", async () => {
    const { onCommit } = renderEditor(col("int"), { t: "int", v: 3 }, "7");
    const { commit } = watch(onCommit);
    const input = screen.getByRole("textbox", { name: "Edit c" });
    act(() => setPref("keymapOverrides", { "grid.commit": ["Mod+Alt+S"] }));

    expect(fireEvent.keyDown(input, { ...ctrlS, altKey: true })).toBe(false);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 7 }, "blur");
    expect(fireEvent.keyDown(input, ctrlS)).toBe(true);
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());
  });

  it("inline input: the former chord leaves the draft open when Commit Changes is unbound", () => {
    setPref("keymapOverrides", { "grid.commit": [""] });
    const { onCommit } = renderEditor(col("int"), { t: "int", v: 3 }, "7");
    const input = screen.getByRole("textbox", { name: "Edit c" });

    expect(fireEvent.keyDown(input, ctrlS)).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("7");
  });

  it("inline input: a value that does not parse is neither staged nor committed, and stays open", async () => {
    const { onCommit, onCancel } = renderEditor(col("int"), { t: "int", v: 3 }, "abc");
    const { commit } = watch(onCommit);
    const input = screen.getByRole("textbox", { name: "Edit c" });
    fireEvent.keyDown(input, ctrlS);
    await new Promise((r) => setTimeout(r, 10));
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a whole number")).toBeInTheDocument();
    expect(input).toBeInTheDocument();
    // Fixing it and pressing ⌘S again works.
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.keyDown(input, ctrlS);
    expect(onCommit).toHaveBeenCalledWith({ t: "int", v: 8 }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
  });

  it("inline input: an emptied number follows the auto-NULL preference", async () => {
    const { onCommit } = renderEditor(col("int"), { t: "int", v: 3 }, "");
    const { commit } = watch(onCommit);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), ctrlS);
    expect(onCommit).toHaveBeenCalledWith({ t: "null" }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
  });

  it.each([
    {
      kind: "boolean",
      column: col("bool"),
      previous: { t: "bool", v: true } as const,
      option: "false",
      value: { t: "bool", v: false },
    },
    {
      kind: "enum",
      column: col("enum", { enumValues: ["viewer", "admin"] }),
      previous: { t: "enum", v: "viewer" } as const,
      option: "admin",
      value: { t: "enum", v: "admin" },
    },
    {
      kind: "empty enum",
      column: col("enum", { enumValues: ["viewer", ""] }),
      previous: { t: "enum", v: "viewer" } as const,
      option: "Empty string",
      value: { t: "enum", v: "" },
    },
  ])(
    "choice: Ctrl+S commits the pending $kind selection",
    async ({ column, previous, option, value }) => {
      const { onCommit, onCancel } = renderEditor(column, previous, String(previous.v));
      const { commit, order } = watch(onCommit);
      const select = screen.getByRole("combobox", { name: "Edit c" });
      const next = within(select).getByRole<HTMLOptionElement>("option", { name: option });
      fireEvent.keyDown(select, { key: "ArrowDown" });
      fireEvent.change(select, { target: { value: next.value } });
      expect(onCommit).not.toHaveBeenCalled();

      expect(fireEvent.keyDown(select, ctrlS)).toBe(false);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(value, "blur");
      expect(onCancel).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      await waitFor(() => expect(commit).toHaveBeenCalledOnce());
      expect(order).toEqual(["stage", "commit"]);
    },
  );

  it("multi-line panel: the same", async () => {
    const { onCommit, onCancel } = renderEditor(col("text"), { t: "text", v: "a\nb" }, "a\nb");
    const { commit, order } = watch(onCommit);
    const area = screen.getByRole("textbox", { name: "Edit c" });
    expect(area.tagName).toBe("TEXTAREA");
    fireEvent.change(area, { target: { value: "a\nb\nc" } });
    expect(fireEvent.keyDown(area, ctrlS)).toBe(false);
    expect(onCommit).toHaveBeenCalledWith({ t: "text", v: "a\nb\nc" }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["stage", "commit"]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("multi-line panel: an invalid value stays in the editor and nothing is committed", async () => {
    // Text with a line break opens the panel whatever the column's kind; a number cannot hold it.
    const { onCommit, onCancel } = renderEditor(col("int"), { t: "int", v: 1 }, "1\n2");
    const { commit } = watch(onCommit);
    const area = screen.getByRole("textbox", { name: "Edit c" });
    expect(area.tagName).toBe("TEXTAREA");
    fireEvent.keyDown(area, ctrlS);
    await new Promise((r) => setTimeout(r, 10));
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a whole number")).toBeInTheDocument();
    fireEvent.change(area, { target: { value: "12" } });
    fireEvent.keyDown(area, ctrlS);
    expect(onCommit).toHaveBeenCalledWith({ t: "int", v: 12 }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
  });

  it("JSON dialog: stages the valid text and commits; invalid JSON does neither", async () => {
    const { onCommit } = renderEditor(
      col("json", { dataType: "jsonb" }),
      { t: "json", v: '{"a":1}' },
      '{"a":1}',
    );
    const { commit, order } = watch(onCommit);
    const dialog = screen.getByRole("dialog");
    const area = within(dialog).getByRole("textbox");
    fireEvent.change(area, { target: { value: '{"a":' } });
    fireEvent.keyDown(area, ctrlS);
    await new Promise((r) => setTimeout(r, 10));
    expect(onCommit).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/JSON/);

    fireEvent.change(area, { target: { value: '{"a": 2}' } });
    expect(fireEvent.keyDown(area, ctrlS)).toBe(false);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ t: "json", v: '{"a": 2}' }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["stage", "commit"]);
  });

  it("JSON dialog: ⌘S on the unchanged text keeps the stored value and commits the tab", async () => {
    const { onCommit } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    const { commit } = watch(onCommit);
    fireEvent.keyDown(within(screen.getByRole("dialog")).getByRole("textbox"), ctrlS);
    expect(onCommit).toHaveBeenCalledWith({ t: "json", v: '{"a":1}' }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
  });

  it("JSON dialog: a remapped Commit Changes takes precedence for Ctrl+Shift+Enter", async () => {
    setPref("keymapOverrides", { "grid.commit": ["Mod+Shift+Enter"] });
    const { onCommit } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    const { commit } = watch(onCommit);
    const area = within(screen.getByRole("dialog")).getByRole("textbox");
    fireEvent.change(area, { target: { value: '{"a":2}' } });

    expect(
      fireEvent.keyDown(area, { code: "Enter", key: "Enter", ctrlKey: true, shiftKey: true }),
    ).toBe(false);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "json", v: '{"a":2}' }, "blur");
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());
  });

  it("leaves Enter, Tab and Escape as they were (they never commit the tab)", async () => {
    const commitTab = vi.fn();
    offs.push(actions.register("grid.commit", commitTab));
    const enter = renderEditor(col("text"), { t: "text", v: "a" }, "b");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Enter" });
    expect(enter.onCommit).toHaveBeenCalledWith({ t: "text", v: "b" }, "enter");
    document.body.innerHTML = "";
    const tab = renderEditor(col("text"), { t: "text", v: "a" }, "b");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Tab" });
    expect(tab.onCommit).toHaveBeenCalledWith({ t: "text", v: "b" }, "tab");
    document.body.innerHTML = "";
    const esc = renderEditor(col("text"), { t: "text", v: "a" }, "b");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), { key: "Escape" });
    expect(esc.onCancel).toHaveBeenCalledOnce();
    expect(esc.onCommit).not.toHaveBeenCalled();
    // Plain "s" and ⌘⇧S are not the commit key.
    document.body.innerHTML = "";
    const other = renderEditor(col("text"), { t: "text", v: "a" }, "b");
    const input = screen.getByRole("textbox", { name: "Edit c" });
    fireEvent.keyDown(input, { key: "s", code: "KeyS" });
    fireEvent.keyDown(input, { key: "s", code: "KeyS", ctrlKey: true, shiftKey: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(other.onCommit).not.toHaveBeenCalled();
    expect(commitTab).not.toHaveBeenCalled();
  });
});

describe("CellEditor: leaving an edit that does not parse", () => {
  const mount = (onDropInvalid: (text: string, error: string) => void) => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    render(
      <CellEditor
        col={col("int")}
        previous={{ t: "int", v: 3 }}
        initialText="12a"
        left={0}
        top={0}
        width={120}
        height={28}
        onCommit={onCommit}
        onCancel={onCancel}
        onDropInvalid={onDropInvalid}
      />,
    );
    return { onCommit, onCancel, input: screen.getByRole("textbox", { name: "Edit c" }) };
  };

  it("a blur closes the editor and hands over the typed text and the error", () => {
    const onDropInvalid = vi.fn();
    const { onCommit, onCancel, input } = mount(onDropInvalid);
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onDropInvalid).toHaveBeenCalledOnce();
    expect(onDropInvalid).toHaveBeenCalledWith("12a", expect.any(String));
  });

  it("⎋ throws the text away on purpose: nothing is handed over", () => {
    const onDropInvalid = vi.fn();
    const { input } = mount(onDropInvalid);
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(onDropInvalid).not.toHaveBeenCalled();
  });
});

describe("CellEditor: JSON dialog dirty guard", () => {
  it("keeps one unsaved draft and confirms Cancel after promoting typed JSON", async () => {
    const { onCancel } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":2}', true);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Edit c" }), {
      key: "Enter",
      altKey: true,
    });
    const area = within(screen.getByRole("dialog")).getByRole("textbox");
    const drafts = () => windowWork().filter((work) => work.title === "Edit of c");
    expect(area).toHaveValue('{"a":2}');
    expect(drafts()).toHaveLength(1);
    fireEvent.change(area, { target: { value: '{"a":3}' } });
    expect(drafts()).toHaveLength(1);

    fireEvent.change(area, { target: { value: '{"a":2}' } });
    fireEvent.keyDown(area, { key: "Escape" });
    const prompt = await screen.findByRole("alertdialog");
    expect(prompt).toHaveTextContent("Discard unsaved changes?");
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole("button", { name: "Discard" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("⎋ closes an unchanged dialog at once, but asks before dropping edited JSON", async () => {
    const { onCancel } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    const dialog = screen.getByRole("dialog");
    const area = within(dialog).getByRole("textbox");
    fireEvent.change(area, { target: { value: '{"a": 2}' } });
    fireEvent.keyDown(area, { key: "Escape" });
    const prompt = await screen.findByRole("alertdialog");
    expect(prompt).toHaveTextContent("Discard unsaved changes?");
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole("button", { name: "Discard" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("Cancel on an unchanged dialog closes without asking", () => {
    const { onCancel } = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("CellEditor: native JSON dialog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetPrefsForTests();
  });

  function openJson() {
    const prompts: {
      spec: nativePrompt.NativePromptSpec;
      handlers: nativePrompt.NativePromptHandlers | undefined;
      finish: (result: nativePrompt.NativePromptResult | null) => void;
    }[] = [];
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, _signal, handlers) =>
        new Promise((finish) => prompts.push({ spec, handlers, finish })),
    );
    const editor = renderEditor(col("json"), { t: "json", v: '{"a":1}' }, '{"a":1}');
    return { prompts, ...editor };
  }

  it("updates the open native editor when Commit Changes is remapped or unbound", () => {
    const { prompts } = openJson();
    const edit = prompts[0]!;
    const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
    act(() => edit.handlers?.onSession?.({ update }));
    const commitKeys = () =>
      update.mock.lastCall?.[0].shortcuts?.filter(({ buttonId }) => buttonId === "save-commit");
    expect(commitKeys()).toEqual([{ combo: "Mod+S", buttonId: "save-commit" }]);

    act(() => setPref("keymapOverrides", { "grid.commit": ["Mod+Alt+S"] }));
    expect(commitKeys()).toEqual([{ combo: "Mod+Alt+S", buttonId: "save-commit" }]);

    act(() => setPref("keymapOverrides", { "grid.commit": [""] }));
    expect(commitKeys()).toEqual([]);
    expect(update.mock.lastCall?.[0].shortcuts).toContainEqual({
      combo: "Mod+Enter",
      buttonId: "save",
    });
  });

  it("reopens the JSON editor with its latest draft after Keep Editing", async () => {
    const { prompts, onCommit, onCancel } = openJson();
    const edit = prompts[0]!;
    expect(edit.spec.title).toBe("Edit JSON — c (json)");
    expect(edit.spec.fields?.[0]?.preserveEditedValue).toBe(true);
    act(() => edit.handlers?.onValuesChange?.({ json: '{"a":2}' }));
    const lastDraft = '{"a":3}';
    await act(async () => edit.finish({ buttonId: "cancel", values: { json: lastDraft } }));
    expect(prompts[1]?.spec.title).toBe("Discard unsaved changes?");
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => prompts[1]!.finish({ buttonId: "keep", values: {} }));
    expect(prompts[2]?.spec.title).toBe("Edit JSON — c (json)");
    expect(prompts[2]?.spec.fields?.[0]?.value).toBe(lastDraft);
    await act(async () => prompts[2]!.finish({ buttonId: "save", values: { json: lastDraft } }));
    expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "json", v: lastDraft }, "enter");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("asks before discarding a draft first received in the native close result", async () => {
    const { prompts, onCommit, onCancel } = openJson();
    await act(async () => prompts[0]!.finish({ buttonId: null, values: { json: '{"a":' } }));
    expect(prompts[1]?.spec.title).toBe("Discard unsaved changes?");
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => prompts[1]!.finish({ buttonId: "discard", values: {} }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it.each([
    ["save", { t: "json", v: '{"a":2}' }],
    ["set-null", { t: "null" }],
  ] as const)(
    "reopens the native JSON editor when %s cannot stage the value",
    async (buttonId, value) => {
      const { prompts, onCommit, onCancel } = openJson();
      const draft = '{"a":2}';
      onCommit.mockReturnValueOnce(false);

      await act(async () => prompts[0]!.finish({ buttonId, values: { json: draft } }));
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(value, "enter");
      expect(onCancel).not.toHaveBeenCalled();
      expect(prompts[1]?.spec.title).toBe("Edit JSON — c (json)");
      expect(prompts[1]?.spec.fields?.[0]?.value).toBe(draft);

      await act(async () => prompts[1]!.finish({ buttonId: "save", values: { json: draft } }));
      expect(onCommit).toHaveBeenCalledTimes(2);
      expect(onCommit).toHaveBeenLastCalledWith({ t: "json", v: draft }, "enter");
      expect(prompts).toHaveLength(2);
    },
  );

  it.each(["save", "save-commit"])(
    "reopens the native JSON editor when the latest text is invalid at %s",
    async (buttonId) => {
      const { prompts, onCommit, onCancel } = openJson();
      const invalid = '{"a":';
      expect(prompts[0]?.spec.buttons.find((button) => button.id === buttonId)?.disabled).toBe(
        false,
      );

      await act(async () => prompts[0]!.finish({ buttonId, values: { json: invalid } }));
      expect(onCommit).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
      expect(prompts[1]?.spec.fields?.[0]?.value).toBe(invalid);
      expect(prompts[1]?.spec.buttons.find((button) => button.id === buttonId)?.disabled).toBe(
        true,
      );
    },
  );
});
