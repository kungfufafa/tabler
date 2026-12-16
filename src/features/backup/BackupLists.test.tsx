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

it("removes the database options list while showing an error and retry control", () => {
  render(
    <DatabaseList
      databases={[]}
      selected={null}
      current={null}
      loading={false}
      fetching={false}
      error="Database inventory unavailable"
      onSelect={vi.fn()}
      onRetry={async () => {}}
    />,
  );
  expect(screen.queryByRole("listbox", { name: "Databases" })).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Database inventory unavailable");
  expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
});

it("keeps empty and no-match database messages outside the options list", () => {
  render(
    <DatabaseList
      databases={[]}
      selected={null}
      current={null}
      loading={false}
      fetching={false}
      error={null}
      onSelect={vi.fn()}
      onRetry={async () => {}}
    />,
  );
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("No databases");
  expect(screen.queryByRole("listbox", { name: "Databases" })).not.toBeInTheDocument();

  fireEvent.change(screen.getByRole("textbox", { name: "Search databases" }), {
    target: { value: "missing" },
  });
  expect(status).toHaveTextContent("No matches");
  expect(screen.queryByRole("listbox", { name: "Databases" })).not.toBeInTheDocument();
});

it("announces empty database loading without an empty options list", () => {
  render(
    <DatabaseList
      databases={[]}
      selected={null}
      current={null}
      loading={true}
      fetching={true}
      error={null}
      onSelect={vi.fn()}
      onRetry={async () => {}}
    />,
  );
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("Loading databases");
  expect(screen.queryByRole("listbox", { name: "Databases" })).not.toBeInTheDocument();
});

it("keeps visible database options in a busy list while refreshing", () => {
  render(
    <DatabaseList
      databases={names}
      selected={names[0]!}
      current={null}
      loading={false}
      fetching={true}
      error={null}
      onSelect={vi.fn()}
      onRetry={async () => {}}
    />,
  );
  expect(screen.getByRole("listbox", { name: "Databases" })).toHaveAttribute("aria-busy", "true");
  expect(screen.getByRole("option", { name: names[0]! })).toBeInTheDocument();
});

it("removes the connection options list when there are no connections", () => {
  render(<ConnectionList profiles={[]} selectedId={null} onSelect={vi.fn()} />);
  const empty = screen.getByRole("status");
  expect(empty).toHaveTextContent("No PostgreSQL or MySQL connections yet");
  expect(screen.queryByRole("listbox", { name: "Connections" })).not.toBeInTheDocument();
});

it("does not change the selected connection through a disabled list", async () => {
  const profile = await ipc.profiles.get("p-local-pg");
  const onSelect = vi.fn();
  render(
    <ConnectionList profiles={[profile]} selectedId={profile.id} onSelect={onSelect} disabled />,
  );
  const list = screen.getByRole("listbox", { name: "Connections" });
  expect(list).toHaveAttribute("aria-disabled", "true");
  list.focus();
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(onSelect).not.toHaveBeenCalled();
});

it("does not change the selected database through a disabled list", () => {
  const onSelect = vi.fn();
  render(
    <DatabaseList
      databases={names}
      selected={names[0]!}
      current={null}
      loading={false}
      fetching={false}
      error={null}
      onSelect={onSelect}
      onRetry={async () => {}}
      disabled
    />,
  );
  const list = screen.getByRole("listbox", { name: "Databases" });
  expect(list).toHaveAttribute("aria-disabled", "true");
  list.focus();
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(onSelect).not.toHaveBeenCalled();
});
