import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { ConnectionsSection, QUERY_TIMEOUT_DESCRIPTION } from "./sections";

beforeEach(() => {
  localStorage.clear();
  resetMockSettings();
  resetPrefsForTests();
});

describe("Settings ▸ Connections ▸ Query time out", () => {
  it("says it applies to every query, not only the SQL editor's", () => {
    render(<ConnectionsSection />);
    expect(QUERY_TIMEOUT_DESCRIPTION).toBe(
      "Applies to every query: the SQL editor, table data, row counts and Explain. 0 = no limit.",
    );
    expect(screen.getByText(QUERY_TIMEOUT_DESCRIPTION)).toBeInTheDocument();
    expect(screen.queryByText(/SQL editor queries running longer/)).toBeNull();
  });

  it("defaults to 300 seconds and keeps what is typed (0 = no limit)", () => {
    render(<ConnectionsSection />);
    expect(DEFAULT_PREFS.queryTimeout).toBe(300);
    expect(screen.getByRole("spinbutton", { name: "Query time out" })).toHaveValue(300);
    setPref("queryTimeout", 0);
    expect(getPrefs().queryTimeout).toBe(0);
  });

  it.each(["Enter", "blur", "close"])("saves the displayed whole timeout on %s", (method) => {
    const { unmount } = render(<ConnectionsSection />);
    const timeout = screen.getByRole("spinbutton", { name: "Query time out" });
    fireEvent.change(timeout, { target: { value: "1e2" } });
    expect(timeout).toHaveValue(100);

    if (method === "Enter") fireEvent.keyDown(timeout, { key: "Enter" });
    else if (method === "blur") fireEvent.blur(timeout);
    else unmount();

    expect(getPrefs().queryTimeout).toBe(100);
  });

  it("keeps the timeout for fractional or empty drafts and accepts zero", () => {
    render(<ConnectionsSection />);
    const timeout = screen.getByRole("spinbutton", { name: "Query time out" });
    fireEvent.change(timeout, { target: { value: "0.5" } });
    expect(timeout).toHaveValue(0.5);
    fireEvent.blur(timeout);

    expect(getPrefs().queryTimeout).toBe(DEFAULT_PREFS.queryTimeout);
    expect(timeout).toHaveValue(DEFAULT_PREFS.queryTimeout);

    fireEvent.change(timeout, { target: { value: "" } });
    fireEvent.keyDown(timeout, { key: "Enter" });
    expect(getPrefs().queryTimeout).toBe(DEFAULT_PREFS.queryTimeout);

    fireEvent.change(timeout, { target: { value: "0" } });
    fireEvent.keyDown(timeout, { key: "Enter" });
    expect(getPrefs().queryTimeout).toBe(0);
  });
});
