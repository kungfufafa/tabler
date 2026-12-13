import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  NativePromptHandlers,
  NativePromptResult,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { ipc } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { useConnectionsStore } from "@/stores/connections";
import { encodingKey, isUtf8Encoding, NON_UTF8_NOTE, useEncodingDialog } from "./encoding";
import { ConnectionExtrasHost } from "./EncodingDialog";
import { profileKeys } from "./useConnections";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), message: vi.fn() }),
}));

const native = vi.hoisted(() => ({
  enabled: false,
  open: vi.fn<
    (
      spec: NativePromptSpec,
      signal?: AbortSignal,
      handlers?: NativePromptHandlers,
    ) => Promise<NativePromptResult | null>
  >(),
}));
vi.mock("@/features/dialogs/nativePrompt", () => ({
  supportsNativePromptWindows: () => native.enabled,
  openNativePrompt: native.open,
}));

const MY = SEED_PROFILES.find((p) => p.driver === "mysql" && !p.ssh)!;
const PG = SEED_PROFILES.find((p) => p.driver === "postgres" && !p.ssh)!;
const LITE = SEED_PROFILES.find((p) => p.driver === "sqlite")!;

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});

afterEach(() => {
  native.enabled = false;
  native.open.mockReset();
  vi.restoreAllMocks();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  useEncodingDialog.setState({ connectionId: null });
  for (const id of useConnectionsStore.getState().order) useConnectionsStore.getState().remove(id);
});

function renderHost() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(profileKeys.all, SEED_PROFILES);
  render(
    <QueryClientProvider client={qc}>
      <ConnectionExtrasHost />
    </QueryClientProvider>,
  );
  return { qc };
}

describe("Connection ▸ View Using Encoding…", () => {
  it("changes the live session's encoding and reloads the connection's queries", async () => {
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    const set = vi.spyOn(ipc.connections, "setEncoding");
    const user = userEvent.setup();
    const { qc } = renderHost();
    qc.setQueryData(["rows", info.connectionId, "t"], "cached");
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));
    void actions.run("connection.encoding");
    const dialog = await screen.findByRole("dialog", { name: "View Using Encoding" });
    const field = within(dialog).getByLabelText("Encoding");
    await waitFor(() => expect(field).toHaveValue("utf8mb4"));
    await user.clear(field);
    await user.type(field, "latin1{Enter}");
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith(info.connectionId, "latin1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(qc.getQueryState(["rows", info.connectionId, "t"])?.isInvalidated).toBe(true);
    expect(await ipc.connections.getEncoding(info.connectionId)).toBe("latin1");
    // Tabler reads and writes UTF-8 only: the toast says the connection is read-only now.
    expect(toast.success).toHaveBeenLastCalledWith(
      expect.stringMatching(/latin1 and is read-only/),
    );
  });

  it("warns that a session with an encoding other than UTF-8 is read-only", async () => {
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    const user = userEvent.setup();
    renderHost();
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));
    void actions.run("connection.encoding");
    const dialog = await screen.findByRole("dialog", { name: "View Using Encoding" });
    const field = within(dialog).getByLabelText("Encoding");
    await waitFor(() => expect(field).toHaveValue("utf8mb4"));
    // The connection's own encoding: nothing to warn about.
    expect(within(dialog).queryByRole("note")).toBeNull();
    for (const utf8 of ["UTF8", "utf-8", "utf8mb3"]) {
      await user.clear(field);
      await user.type(field, utf8);
      expect(within(dialog).queryByRole("note")).toBeNull();
    }
    for (const other of ["latin1", "sjis", "WIN1252"]) {
      await user.clear(field);
      await user.type(field, other);
      expect(within(dialog).getByRole("note")).toHaveTextContent(
        "Tabler reads and writes text as UTF-8. With another encoding the session is read-only, so edits cannot be stored mis-encoded. Use Reset to leave it.",
      );
    }
    // An unfinished (invalid) name warns about nothing.
    await user.clear(field);
    await user.type(field, "lat in1");
    expect(within(dialog).queryByRole("note")).toBeNull();
  });

  it("keeps the draft when the current encoding refreshes after reopening", async () => {
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    let finishRefresh!: (encoding: string) => void;
    const refreshed = new Promise<string>((resolve) => {
      finishRefresh = resolve;
    });
    const get = vi
      .spyOn(ipc.connections, "getEncoding")
      .mockResolvedValue("latin1")
      .mockResolvedValueOnce("utf8mb4")
      .mockReturnValueOnce(refreshed);
    const user = userEvent.setup();
    renderHost();
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));

    async function open() {
      void actions.run("connection.encoding");
      return within(await screen.findByRole("dialog", { name: "View Using Encoding" }));
    }

    const first = await open();
    await waitFor(() => expect(first.getByLabelText("Encoding")).toHaveValue("utf8mb4"));
    await user.click(first.getByRole("button", { name: "Cancel" }));
    const second = await open();
    const field = second.getByLabelText("Encoding");
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await user.clear(field);
    await user.type(field, "sjis");

    await act(async () => finishRefresh("latin1"));
    expect(await second.findByText("latin1")).toBeVisible();
    expect(field).toHaveValue("sjis");
    expect(field).toHaveFocus();

    await user.click(second.getByRole("button", { name: "Cancel" }));
    const third = await open();
    expect(third.getByLabelText("Encoding")).toHaveValue("latin1");
    await user.click(third.getByRole("button", { name: "Cancel" }));
  });

  it("keeps another workspace's encoding dialog open when the original change finishes", async () => {
    const original = await ipc.connections.connect(MY.id);
    const next = await ipc.connections.connect(PG.id);
    const connections = useConnectionsStore.getState();
    connections.add(next);
    connections.add(original);
    let complete!: (info: typeof original) => void;
    const pending = new Promise<typeof original>((resolve) => {
      complete = resolve;
    });
    const set = vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(pending);
    const user = userEvent.setup();
    renderHost();
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));

    void actions.run("connection.encoding");
    const first = within(await screen.findByRole("dialog", { name: "View Using Encoding" }));
    const input = first.getByLabelText("Encoding");
    await waitFor(() => expect(input).toHaveValue("utf8mb4"));
    await user.clear(input);
    await user.type(input, "latin1{Enter}");
    expect(set).toHaveBeenCalledExactlyOnceWith(original.connectionId, "latin1");
    await user.click(first.getByRole("button", { name: "Cancel" }));

    act(() => connections.setActive(next.connectionId));
    void actions.run("connection.encoding");
    const second = within(await screen.findByRole("dialog", { name: "View Using Encoding" }));
    const draft = second.getByLabelText("Encoding");
    await waitFor(() => expect(draft).toHaveValue("UTF8"));
    await user.clear(draft);
    await user.type(draft, "sjis");

    await act(async () => complete({ ...original, readOnly: true }));
    expect(useConnectionsStore.getState().byId[original.connectionId]?.info.readOnly).toBe(true);
    expect(useConnectionsStore.getState().byId[next.connectionId]?.info.readOnly).toBe(false);
    expect(draft).toBeVisible();
    expect(draft).toHaveValue("sjis");
    expect(draft).toHaveFocus();
    await user.click(second.getByRole("button", { name: "Cancel" }));
  });

  it("keeps a native draft ready to retry if Apply arrives during a database switch", async () => {
    native.enabled = true;
    const updates: NativePromptSpec[] = [];
    const replies: ((result: NativePromptResult) => void)[] = [];
    native.open.mockImplementation((_spec, _signal, handlers) => {
      handlers?.onSession?.({ update: (spec) => updates.push(spec) });
      return new Promise((resolve) => replies.push(resolve));
    });
    const info = await ipc.connections.connect(PG.id);
    useConnectionsStore.getState().add(info);
    let finishSwitch!: (value: typeof info) => void;
    const switching = new Promise<typeof info>((resolve) => (finishSwitch = resolve));
    const swap = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValueOnce(switching);
    const updated = { ...info, currentDatabase: "shop" };
    const set = vi
      .spyOn(ipc.connections, "setEncoding")
      .mockResolvedValue({ ...updated, readOnly: true });
    const { qc } = renderHost();
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));
    const nativeApply = { buttonId: "apply", values: { encoding: "sjis" } } as const;
    let changed!: Promise<boolean>;
    act(() => {
      changed = switchDatabase(qc, info.connectionId, "shop");
    });
    try {
      await waitFor(() => expect(swap).toHaveBeenCalledOnce());
      await act(() => actions.run("connection.encoding"));
      await waitFor(() => expect(updates.at(-1)?.message).toContain("Current: UTF8"));
      expect(updates.at(-1)?.buttons.find((button) => button.id === "apply")?.disabled).toBe(true);

      // The native click can arrive before the updated busy controls reach that window.
      await act(async () => replies[0]!(nativeApply));
      expect(set).not.toHaveBeenCalled();
      await waitFor(() => expect(native.open).toHaveBeenCalledTimes(2));
      expect(updates.at(-1)?.fields?.[0]?.value).toBe("sjis");

      await act(async () => {
        finishSwitch(updated);
        await changed;
      });
      await waitFor(() =>
        expect(updates.at(-1)?.buttons.find((button) => button.id === "apply")?.disabled).toBe(
          false,
        ),
      );
      await act(async () => replies[1]!(nativeApply));
      expect(set).toHaveBeenCalledExactlyOnceWith(info.connectionId, "sjis");
      expect(useConnectionsStore.getState().byId[info.connectionId]?.info).toMatchObject({
        currentDatabase: "shop",
        readOnly: true,
      });
    } finally {
      await act(async () => {
        finishSwitch(updated);
        await changed;
      });
    }
  });

  it("reopens a native encoding dialog without restarting it when the previous change fails", async () => {
    native.enabled = true;
    const replies: ((result: NativePromptResult) => void)[] = [];
    const updates: NativePromptSpec[] = [];
    native.open.mockImplementation((_spec, _signal, handlers) => {
      handlers?.onSession?.({ update: (spec) => updates.push(spec) });
      return new Promise((resolve) => replies.push(resolve));
    });
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    let fail!: (error: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const set = vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(pending);
    const { qc } = renderHost();
    qc.setQueryData(encodingKey(info.connectionId), "utf8mb4");
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));

    void actions.run("connection.encoding");
    await waitFor(() => expect(native.open).toHaveBeenCalledOnce());
    await act(async () => replies[0]!({ buttonId: "apply", values: { encoding: "latin1" } }));
    expect(set).toHaveBeenCalledExactlyOnceWith(info.connectionId, "latin1");

    void actions.run("connection.encoding");
    await waitFor(() => expect(native.open).toHaveBeenCalledTimes(2));
    const handlers = native.open.mock.calls[1]?.[2];
    act(() => handlers?.onValuesChange?.({ encoding: "sjis" }));
    expect(updates.at(-1)?.buttons.find((button) => button.id === "apply")?.disabled).toBe(true);

    await act(async () => fail(new Error("Encoding unavailable")));
    await waitFor(() =>
      expect(updates.at(-1)?.buttons.find((button) => button.id === "apply")?.disabled).toBe(false),
    );
    expect(native.open).toHaveBeenCalledTimes(2);
    expect(updates.at(-1)?.message).toContain(NON_UTF8_NOTE);
    expect(toast.error).toHaveBeenCalledWith(`Could not change the encoding of ${info.name}`, {
      description: "Encoding unavailable",
    });

    await act(async () => replies[1]!({ buttonId: "cancel", values: { encoding: "sjis" } }));
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("refreshes the native prompt's status without issuing a new field default after typing", async () => {
    native.enabled = true;
    let handlers: NativePromptHandlers | undefined;
    let finishPrompt!: (result: NativePromptResult | null) => void;
    const update = vi.fn<(spec: NativePromptSpec) => void>();
    native.open.mockImplementation((_spec, _signal, nextHandlers) => {
      handlers = nextHandlers;
      handlers?.onSession?.({ update });
      return new Promise((resolve) => {
        finishPrompt = resolve;
      });
    });
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    vi.spyOn(ipc.connections, "getEncoding").mockImplementation(() => new Promise(() => {}));
    const { qc } = renderHost();
    qc.setQueryData(encodingKey(info.connectionId), "utf8mb4");
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));
    void actions.run("connection.encoding");
    await waitFor(() => expect(native.open).toHaveBeenCalledOnce());
    await waitFor(() => expect(update.mock.lastCall?.[0].fields?.[0]?.value).toBe("utf8mb4"));
    update.mockClear();

    act(() => handlers?.onValuesChange?.({ encoding: "sjis" }));
    act(() => qc.setQueryData(encodingKey(info.connectionId), "latin1"));
    await waitFor(() => expect(update.mock.lastCall?.[0].message).toContain("Current: latin1"));
    expect(update.mock.lastCall?.[0].message).toContain(NON_UTF8_NOTE);
    expect(update.mock.calls.every(([spec]) => spec.fields?.[0]?.value === "utf8mb4")).toBe(true);

    await act(async () => finishPrompt({ buttonId: "cancel", values: { encoding: "sjis" } }));
  });

  it("does not call a UTF-8 session read-only", async () => {
    const info = await ipc.connections.connect(MY.id);
    useConnectionsStore.getState().add(info);
    const user = userEvent.setup();
    renderHost();
    await waitFor(() => expect(actions.has("connection.encoding")).toBe(true));
    void actions.run("connection.encoding");
    const dialog = await screen.findByRole("dialog", { name: "View Using Encoding" });
    const field = within(dialog).getByLabelText("Encoding");
    await waitFor(() => expect(field).toHaveValue("utf8mb4"));
    await user.clear(field);
    await user.type(field, "utf8mb3{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toast.success).toHaveBeenLastCalledWith(expect.stringMatching(/now reads utf8mb3$/));
  });

  it("knows the UTF-8 names", () => {
    for (const utf8 of [null, undefined, "", " ", "utf8mb4", "UTF8", "Utf-8", "utf8mb3", "UNICODE"])
      expect(isUtf8Encoding(utf8), String(utf8)).toBe(true);
    for (const other of ["latin1", "LATIN1", "sjis", "gbk", "WIN1252", "utf16"])
      expect(isUtf8Encoding(other), other).toBe(false);
  });

  it("is not offered for SQLite", async () => {
    const info = await ipc.connections.connect(LITE.id);
    useConnectionsStore.getState().add(info);
    renderHost();
    await new Promise((r) => setTimeout(r, 0));
    expect(actions.has("connection.encoding")).toBe(false);
  });
});
