import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CellEditor, type CellEditorProps } from "@/features/datagrid/CellEditor";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { isTableTab, useTabsStore } from "@/stores/tabs";
import { ViewSwitch } from "./ViewSwitch";

const kind = (id: string) => useTabsStore.getState().tabs.find((t) => t.id === id)?.kind;

function EditableView({ id, stage }: { id: string; stage: CellEditorProps["onCommit"] }) {
  const [editing, setEditing] = useState(true);
  const tab = useTabsStore((s) => s.tabs.find((entry) => entry.id === id));
  if (!isTableTab(tab)) return null;
  return (
    <>
      {tab.kind === "table" && editing && (
        <CellDraftTabContext.Provider value={id}>
          <CellEditor
            col={{
              id: "quantity",
              name: "quantity",
              kind: "int",
              dataType: "integer",
              nullable: false,
              isPk: false,
              hasDefault: false,
              isAutoInc: false,
              editable: true,
              align: "right",
            }}
            previous={{ t: "int", v: 5 }}
            initialText="5"
            left={0}
            top={0}
            width={120}
            height={28}
            onCommit={stage}
            onCancel={() => setEditing(false)}
          />
        </CellDraftTabContext.Provider>
      )}
      <ViewSwitch
        tabId={id}
        view={tab.kind}
        section={tab.kind === "structure" ? tab.section : undefined}
      />
    </>
  );
}

describe("ViewSwitch", () => {
  beforeEach(() => {
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      queryCounter: 0,
      closeRequest: null,
      history: [],
      historyIndex: -1,
    });
  });

  it("is a segmented control: one bordered group, the selected segment filled with the accent", () => {
    const id = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
    render(<ViewSwitch tabId={id} view="table" />);
    const group = screen.getByRole("radiogroup", { name: "Table view" });
    expect(group).toHaveClass("border", "rounded-md", "h-5.5", "divide-x");

    const data = screen.getByRole("radio", { name: "Data" });
    const structure = screen.getByRole("radio", { name: "Structure" });
    expect(data).toHaveAttribute("aria-checked", "true");
    expect(data).toHaveClass("bg-primary", "text-primary-foreground");
    expect(structure).toHaveAttribute("aria-checked", "false");
    expect(structure).toHaveClass("text-muted-foreground");
    expect(structure).not.toHaveClass("bg-primary");
  });

  it("switches the tab's view and names the shortcuts", () => {
    const id = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
    render(<ViewSwitch tabId={id} view="table" />);
    const structure = screen.getByRole("radio", { name: "Structure" });
    expect(structure).toHaveAttribute(
      "title",
      `Structure (${formatCombo(shortcutFor("view.structure")!)})`,
    );
    expect(screen.getByRole("radio", { name: "Data" })).toHaveAttribute(
      "title",
      `Data (${formatCombo(shortcutFor("view.data")!)})`,
    );
    fireEvent.click(structure);
    expect(kind(id)).toBe("structure");
  });

  it.each(["Structure", "Index"] as const)(
    "keeps an invalid data cell focused before opening %s and stages a correction",
    async (target) => {
      const id = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
      const stage = vi.fn();
      const user = userEvent.setup();
      render(<EditableView id={id} stage={stage} />);
      const editor = screen.getByRole("textbox", { name: "Edit quantity" });
      const view = screen.getByRole("radio", { name: target });
      fireEvent.change(editor, { target: { value: "invalid quantity" } });

      await user.click(view);
      expect(kind(id)).toBe("table");
      expect(editor).toHaveFocus();
      expect(editor).toHaveValue("invalid quantity");
      expect(editor).toHaveAttribute("aria-invalid", "true");
      expect(stage).not.toHaveBeenCalled();

      fireEvent.change(editor, { target: { value: "21" } });
      await user.click(view);
      expect(stage).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 21 }, "blur");
      expect(useTabsStore.getState().activeId).toBe(id);
      expect(kind(id)).toBe("structure");
      expect(screen.getByRole("radio", { name: target })).toBeChecked();
    },
  );

  it("has TablePlus's Index segment: the structure view showing the indexes alone", () => {
    const id = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
    const tab = () => useTabsStore.getState().tabs.find((t) => t.id === id)!;
    const { rerender } = render(<ViewSwitch tabId={id} view="table" />);
    fireEvent.click(screen.getByRole("radio", { name: "Index" }));
    expect(tab()).toMatchObject({ kind: "structure", section: "indexes" });
    rerender(<ViewSwitch tabId={id} view="structure" section="indexes" />);
    expect(screen.getByRole("radio", { name: "Index" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Structure" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    // Structure shows everything again; Data drops the section.
    fireEvent.click(screen.getByRole("radio", { name: "Structure" }));
    expect(tab()).toMatchObject({ kind: "structure" });
    expect(tab()).not.toHaveProperty("section");
    fireEvent.click(screen.getByRole("radio", { name: "Index" }));
    fireEvent.click(screen.getByRole("radio", { name: "Data" }));
    expect(tab()).toMatchObject({ kind: "table" });
    expect(tab()).not.toHaveProperty("section");
  });
});
