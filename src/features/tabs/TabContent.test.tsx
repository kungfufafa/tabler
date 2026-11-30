import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { TabContent } from "./TabContent";

describe("the empty workspace", () => {
  let unregister: Array<() => void> = [];
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeId: null, splits: {} });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: "c1" });
    useUiStore.setState({ sidebarOpen: true });
  });
  afterEach(() => {
    unregister.forEach((u) => u());
    unregister = [];
  });

  const hint = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-slot="workspace-hint"]');

  it.each([true, false])("is blank, like TablePlus (sidebar open: %s)", (sidebarOpen) => {
    useUiStore.setState({ sidebarOpen });
    const { container } = render(<TabContent />);
    const el = hint(container);
    expect(el).not.toBeNull();
    expect(el!.textContent).toBe("");
    expect(el!.querySelector("button")).toBeNull();
  });

  it("opens a new query on a double-click", () => {
    const newQuery = vi.fn();
    unregister.push(actions.register("tab.new-query", newQuery));
    const { container } = render(<TabContent />);
    fireEvent.doubleClick(hint(container)!);
    expect(newQuery).toHaveBeenCalledTimes(1);
  });
});
