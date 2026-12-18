import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GroupCombobox } from "./GroupCombobox";

function renderCombobox(groups: readonly string[]) {
  const onChange = vi.fn();
  render(<GroupCombobox id="connection-group" value="" onChange={onChange} groups={groups} />);
  return { input: screen.getByRole("combobox"), onChange };
}

describe("GroupCombobox empty states", () => {
  it("announces when no groups exist without exposing an empty listbox", async () => {
    const { input } = renderCombobox([]);

    fireEvent.focus(input);

    expect(await screen.findByRole("status")).toHaveTextContent("No groups yet");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-controls");
    expect(input).not.toHaveAttribute("aria-activedescendant");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("status")).toHaveTextContent("No groups yet");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces when a typed group has no matches", async () => {
    const { input } = renderCombobox(["Local"]);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Remote" } });

    expect(await screen.findByRole("status")).toHaveTextContent("No matches");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-controls");
    expect(input).not.toHaveAttribute("aria-activedescendant");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("status")).toHaveTextContent("No matches");
  });
});
