import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { radioGroupKeyDown } from "./radioKeys";

function RadioHarness() {
  const [selected, setSelected] = useState("one");
  return (
    <div role="radiogroup" aria-label="Test choices">
      {["one", "two", "three"].map((value) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={selected === value}
          tabIndex={selected === value ? 0 : -1}
          disabled={value === "two"}
          onClick={() => setSelected(value)}
          onKeyDown={radioGroupKeyDown}
        >
          {value}
        </button>
      ))}
    </div>
  );
}

it("moves, selects, wraps, and skips disabled radio buttons", async () => {
  const user = userEvent.setup();
  render(<RadioHarness />);
  const one = screen.getByRole("radio", { name: "one" });
  const three = screen.getByRole("radio", { name: "three" });

  one.focus();
  await user.keyboard("{ArrowRight}");
  expect(three).toHaveFocus();
  expect(three).toHaveAttribute("aria-checked", "true");

  await user.keyboard("{ArrowRight}");
  expect(one).toHaveFocus();
  expect(one).toHaveAttribute("aria-checked", "true");

  fireEvent.keyDown(one, { key: "End" });
  expect(three).toHaveFocus();
  expect(three).toHaveAttribute("aria-checked", "true");
});
