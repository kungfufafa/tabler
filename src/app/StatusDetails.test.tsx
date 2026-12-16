import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type ConnectionInfo, type ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { StatusDetails } from "./StatusDetails";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const INFO: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Dev",
  color: "blue",
  driver: "postgres",
  serverVersion: "PostgreSQL 17.6",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

/** A stored profile (only its colour matters here). */
let stored: ConnectionProfile;

/** What `ipc.profiles.save` was given, in order, and how many saves ran at the same time. */
const saves: string[] = [];
let running = 0;
let overlap = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The round trips (`get`, `save`) still waiting for the test to let them finish. */
const waiting: Array<() => void> = [];
const roundTrip = () => new Promise<void>((resolve) => waiting.push(resolve));

/**
 * `get` and `save` do not answer until `settle()` lets them: as slow as the test wants, and not
 * dependent on the speed of the machine it runs on.
 */
function slowProfiles() {
  vi.spyOn(ipc.profiles, "get").mockImplementation(async () => {
    await roundTrip();
    return { ...stored };
  });
  vi.spyOn(ipc.profiles, "save").mockImplementation(async (req) => {
    running++;
    overlap = Math.max(overlap, running);
    await roundTrip();
    stored = { ...req.profile };
    saves.push(req.profile.color ?? "");
    running--;
    return { ...req.profile };
  });
}

/** Lets the round trips finish, and the ones they lead to, until nothing is left waiting. */
async function settle() {
  for (let i = 0; i < 50; i++) {
    await act(() => sleep(0));
    if (waiting.length === 0) return;
    waiting.splice(0).forEach((finish) => finish());
  }
  throw new Error("the colour row never settled");
}

/** The status details of connection `c1`, following the store as the app does. */
function Harness({ profile }: { profile: ConnectionProfile | null }) {
  const conn = useConnectionsStore((s) => s.byId[s.activeId ?? ""]);
  if (!conn) return null;
  return <StatusDetails conn={conn} profile={profile} details={null} onClose={() => {}} />;
}

function mount(profile: ConnectionProfile | null = null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Harness profile={profile} />
    </QueryClientProvider>,
  );
}

const storeColor = () => useConnectionsStore.getState().byId["c1"]?.info.color;

beforeEach(() => {
  saves.length = 0;
  waiting.length = 0;
  running = 0;
  overlap = 0;
  stored = { color: "blue" } as ConnectionProfile;
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(INFO);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Custom…" }));
  return (await screen.findByLabelText("Color picker")) as HTMLInputElement;
}

describe("connection details", () => {
  it("shows the DuckDB path as a file alongside the active catalog", async () => {
    const path = String.raw`C:\Reporting\warehouse.duckdb`;
    const profile: ConnectionProfile = {
      ...(await ipc.profiles.get("p-local-pg")),
      id: INFO.profileId,
      driver: "duckdb",
      host: null,
      port: null,
      sqlitePath: path,
    };
    useConnectionsStore.getState().setInfo({
      ...INFO,
      driver: profile.driver,
      serverVersion: "DuckDB v1.5.6",
      currentDatabase: "warehouse",
    });
    mount(profile);

    expect(screen.getByText("File", { selector: "dt" }).nextElementSibling).toHaveTextContent(path);
    expect(screen.getByText("Database", { selector: "dt" }).nextElementSibling).toHaveTextContent(
      "warehouse",
    );
    expect(screen.getByText("TLS", { selector: "dt" }).nextElementSibling).toHaveTextContent(
      "Local file",
    );
  });

  it.each(["page", "another control"] as const)(
    "restores the retry button only when a failed reconnect leaves focus on the %s",
    async (destination) => {
      const user = userEvent.setup();
      let refuse!: () => void;
      const attempt = new Promise<ConnectionInfo>((_resolve, reject) => {
        refuse = () => reject(new Error("Connection refused"));
      });
      vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
      const connect = vi
        .spyOn(ipc.connections, "connect")
        .mockReturnValueOnce(attempt)
        .mockRejectedValue(new Error("Connection refused"));
      useConnectionsStore.getState().setStatus(INFO.connectionId, "lost");
      mount();
      const reconnect = screen.getByRole("button", { name: "Reconnect" });
      const switchConnection = screen.getByRole("button", { name: "Switch Connection…" });
      act(() => reconnect.focus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(connect).toHaveBeenCalledOnce());
      expect(reconnect).toBeDisabled();

      if (destination === "page") {
        document.body.tabIndex = -1;
        act(() => document.body.focus());
        document.body.removeAttribute("tabindex");
        expect(document.body).toHaveFocus();
      } else {
        act(() => switchConnection.focus());
        expect(switchConnection).toHaveFocus();
      }
      await act(async () => refuse());
      await waitFor(() => expect(reconnect).toBeEnabled());
      if (destination === "page") {
        await waitFor(() => expect(reconnect).toHaveFocus());
        await user.keyboard("{Enter}");
        await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
      } else {
        expect(switchConnection).toHaveFocus();
      }
    },
  );

  it.each([
    "the recovered details",
    "the control selected while waiting",
    "the page after switching workspaces",
  ])("leaves keyboard focus on %s after reconnecting successfully", async (destination) => {
    const user = userEvent.setup();
    let finish!: (value: ConnectionInfo) => void;
    const attempt = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(attempt);
    vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(true);
    vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);
    useConnectionsStore.getState().setStatus(INFO.connectionId, "lost");
    const view = mount();
    const details = view.container.querySelector<HTMLElement>('[data-slot="status-details"]')!;
    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    const switchConnection = screen.getByRole("button", { name: "Switch Connection…" });
    act(() => reconnect.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(connect).toHaveBeenCalledOnce());
    if (destination === "the control selected while waiting") act(() => switchConnection.focus());
    if (destination === "the page after switching workspaces")
      act(() => useConnectionsStore.getState().add({ ...INFO, connectionId: "other" }));

    await act(async () => finish({ ...INFO, connectionId: "c2" }));
    await waitFor(() => expect(reconnect).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        destination === "the recovered details"
          ? details
          : destination === "the control selected while waiting"
            ? switchConnection
            : document.body,
      ).toHaveFocus(),
    );
  });
});

describe("the colour row of the status details", () => {
  it("uses one tab stop and supports arrow-key preset selection", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    const blue = screen.getByRole("radio", { name: "blue" });
    const purple = screen.getByRole("radio", { name: "purple" });
    expect(blue).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("radio", { name: "red" })).toHaveAttribute("tabindex", "-1");

    act(() => blue.focus());
    await user.keyboard("{ArrowRight}");
    await settle();

    expect(purple).toHaveFocus();
    expect(purple).toHaveAttribute("aria-checked", "true");
    expect(saves).toEqual(["purple"]);
  });

  it("saves the colour a drag in the custom picker was released on", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    const picker = await openPicker(user);
    // Three steps of one drag while the save of the first is still on its way.
    fireEvent.change(picker, { target: { value: "#101010" } });
    fireEvent.change(picker, { target: { value: "#202020" } });
    fireEvent.change(picker, { target: { value: "#303030" } });
    await settle();
    // The first step is saved, then the one the drag ended on; the one in between is skipped.
    expect(saves).toEqual(["#101010", "#303030"]);
    expect(stored.color).toBe("#303030");
    expect(storeColor()).toBe("#303030");
    // One save at a time.
    expect(overlap).toBe(1);
    // The picker did not snap back to an earlier colour.
    expect((await screen.findByLabelText("Color picker")) as HTMLInputElement).toHaveValue(
      "#303030",
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("does not save a second time while the first is running", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    const picker = await openPicker(user);
    fireEvent.change(picker, { target: { value: "#101010" } });
    // Held back: the first save has not even read the profile yet.
    await act(() => sleep(0));
    expect(saves).toEqual([]);
    fireEvent.change(picker, { target: { value: "#202020" } });
    await act(() => sleep(0));
    expect(running).toBeLessThanOrEqual(1);
    expect(ipc.profiles.get).toHaveBeenCalledTimes(1);
    await settle();
    expect(saves).toEqual(["#101010", "#202020"]);
    expect(overlap).toBe(1);
  });

  it("does not save again when the drag came back to the colour being saved", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    const picker = await openPicker(user);
    fireEvent.change(picker, { target: { value: "#101010" } });
    fireEvent.change(picker, { target: { value: "#202020" } });
    fireEvent.change(picker, { target: { value: "#101010" } });
    await settle();
    expect(saves).toEqual(["#101010"]);
    expect(storeColor()).toBe("#101010");
  });

  it("keeps working for the next drag", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    const picker = await openPicker(user);
    fireEvent.change(picker, { target: { value: "#111111" } });
    await settle();
    fireEvent.change(picker, { target: { value: "#222222" } });
    fireEvent.change(picker, { target: { value: "#333333" } });
    await settle();
    expect(saves).toEqual(["#111111", "#222222", "#333333"]);
    expect(overlap).toBe(1);
  });

  it("saves a single click on a preset once, as before", async () => {
    slowProfiles();
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("radio", { name: "red" }));
    await settle();
    expect(saves).toEqual(["red"]);
    expect(storeColor()).toBe("red");
    expect(screen.getByRole("radio", { name: "red" })).toHaveAttribute("aria-checked", "true");
    // The colour already shown is not saved again.
    await user.click(screen.getByRole("radio", { name: "red" }));
    await settle();
    expect(saves).toEqual(["red"]);
  });

  it("reports a failed save and lets the next pick through", async () => {
    slowProfiles();
    vi.mocked(ipc.profiles.save).mockRejectedValueOnce(new Error("disk full"));
    const user = userEvent.setup();
    mount();
    const picker = await openPicker(user);
    fireEvent.change(picker, { target: { value: "#101010" } });
    fireEvent.change(picker, { target: { value: "#202020" } });
    await settle();
    expect(toast.error).toHaveBeenCalledWith(
      "Could not change the color",
      expect.objectContaining({ description: expect.stringContaining("disk full") }),
    );
    expect(storeColor()).toBe("blue");
    fireEvent.change(picker, { target: { value: "#303030" } });
    await settle();
    expect(saves).toEqual(["#303030"]);
    expect(storeColor()).toBe("#303030");
  });
});

describe("Reconnect in the status details", () => {
  it("is offered only while the connection is lost, and reconnects with the ping first", async () => {
    const view = mount();
    expect(screen.queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    view.unmount();

    act(() => useConnectionsStore.getState().setStatus("c1", "lost", "timeout"));
    const ping = vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    // The attempt runs: the button says so and cannot start a second one.
    expect(screen.getByRole("button", { name: "Reconnecting…" })).toBeDisabled();
    await vi.waitFor(() => expect(ping).toHaveBeenCalledWith("c1"));
    await vi.waitFor(() =>
      expect(useConnectionsStore.getState().byId["c1"]?.status).toBe("connected"),
    );
    // Connected again: the footer is back to Edit / Switch.
    expect(screen.queryByRole("button", { name: /^Reconnect/ })).toBeNull();
  });
});
