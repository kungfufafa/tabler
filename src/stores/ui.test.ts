import { afterEach, describe, expect, it, vi } from "vitest";
import { setLauncherElsewhere, useUiStore } from "./ui";

afterEach(() => {
  setLauncherElsewhere(null);
  useUiStore.setState({ view: "launcher" });
});

describe("the connection list of a window", () => {
  it("shows in the window by default", () => {
    useUiStore.setState({ view: "workspace" });
    useUiStore.getState().setView("launcher");
    expect(useUiStore.getState().view).toBe("launcher");
  });

  it("leaves the window as it is when it showed elsewhere (the macOS Welcome window)", () => {
    const elsewhere = vi.fn(() => true);
    setLauncherElsewhere(elsewhere);
    useUiStore.setState({ view: "workspace" });
    useUiStore.getState().setView("launcher");
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().view).toBe("workspace");
    // Only the list is asked about: the workspace always shows.
    useUiStore.getState().setView("workspace");
    expect(elsewhere).toHaveBeenCalledTimes(1);
  });

  it("shows in the window when it could not show elsewhere", () => {
    setLauncherElsewhere(() => false);
    useUiStore.setState({ view: "workspace" });
    useUiStore.getState().setView("launcher");
    expect(useUiStore.getState().view).toBe("launcher");
  });
});

describe("the right sidebar", () => {
  afterEach(() => {
    localStorage.removeItem("tabler.ui");
  });

  /** A fresh start: the store holds its defaults, then reads what an earlier run saved. */
  const restore = async (saved: object) => {
    // Before writing the saved store: a state change persists the current state over it.
    useUiStore.setState({ inspectorOpen: useUiStore.getInitialState().inspectorOpen });
    localStorage.setItem("tabler.ui", JSON.stringify(saved));
    await useUiStore.persist.rehydrate();
    return useUiStore.getState().inspectorOpen;
  };

  it("is open by default (TablePlus opens Details on connect)", () => {
    expect(useUiStore.getInitialState().inspectorOpen).toBe(true);
  });

  it("opens once for a store saved before v3, which closed it by default", async () => {
    expect(await restore({ state: { inspectorOpen: false }, version: 2 })).toBe(true);
  });

  it("stays closed when the user closed it", async () => {
    expect(await restore({ state: { inspectorOpen: false }, version: 3 })).toBe(false);
  });
});
