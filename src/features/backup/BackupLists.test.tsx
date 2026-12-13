import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { ConnectionList } from "./ConnectionList";
import { DatabaseList } from "./DatabaseList";

const originalScrollIntoView = Element.prototype.scrollIntoView;
const reveal = vi.fn();

beforeEach(() => {
  reveal.mockClear();
  Element.prototype.scrollIntoView = reveal;
});

afterEach(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

const names = Array.from({ length: 30 }, (_, i) => `Warehouse ${String(i + 1).padStart(2, "0")}`);

function checkArrowNavigation(list: HTMLElement, focused: HTMLElement) {
  focused.focus();
  reveal.mockClear();
  fireEvent.keyDown(focused, { key: "ArrowDown" });
  fireEvent.keyDown(focused, { key: "ArrowDown", repeat: true });

  const selected = within(list).getByRole("option", { selected: true });
  expect(selected).toHaveTextContent(names[26]!);
  expect(list).toHaveAttribute("aria-activedescendant", selected.id);
  expect(reveal).toHaveBeenCalledTimes(2);
  expect(reveal).toHaveBeenLastCalledWith({ block: "nearest" });
  expect(reveal.mock.contexts.at(-1)).toBe(selected);
  expect(focused).toHaveFocus();
}

it("reveals each connection selected by repeated ArrowDown while focus stays on the list", async () => {
  const profile = await ipc.profiles.get("p-local-pg");
  const profiles = names.map((name, index) => ({ ...profile, name, id: `backup-${index}` }));
  function Connections() {
    const [selected, setSelected] = useState(profiles[24]!.id);
    return <ConnectionList profiles={profiles} selectedId={selected} onSelect={setSelected} />;
  }
  render(<Connections />);
  const list = screen.getByRole("listbox", { name: "Connections" });
  checkArrowNavigation(list, list);
});

it("reveals each database selected by repeated ArrowDown from the search field", () => {
  function Databases() {
    const [selected, setSelected] = useState(names[24]!);
    return (
      <DatabaseList
        databases={names}
        selected={selected}
        current={null}
        loading={false}
        fetching={false}
        error={null}
        onSelect={setSelected}
        onRetry={async () => {}}
      />
    );
  }
  render(<Databases />);
  checkArrowNavigation(
    screen.getByRole("listbox", { name: "Databases" }),
    screen.getByRole("textbox", { name: "Search databases" }),
  );
});
