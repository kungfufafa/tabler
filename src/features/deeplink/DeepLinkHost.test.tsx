import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { toast, type Action } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionDialogHost } from "@/features/connections/ConnectionDialogHost";
import { profileKeys } from "@/features/connections/useConnections";
import { CellEditor } from "@/features/datagrid/CellEditor";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import { applyToEditor, getEditorState, seedEditor } from "@/features/editor/editorStates";
import { LockHost } from "@/features/lock/LockHost";
import { lockNow, resetLockForTests, useLockStore } from "@/features/lock/store";
import { CommandPalette } from "@/features/palette/CommandPalette";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import { usePaletteStore } from "@/features/palette/store";
import { showWorkspace } from "@/features/tabs/workspaces";
import { ipc } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
// Loaded up front: the first IPC call would otherwise wait for every mock module to load.
import "@/lib/ipc/mock";
import { mockOpen } from "@/lib/ipc/mock/deeplink";
import { mockError } from "@/lib/ipc/mock/transport";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { getQueryTab } from "@/stores/queryTabs";
import { setRemembered } from "@/stores/sessionPersist";
import { installConnectRestore, resetSessionRestoreForTests } from "@/stores/sessionRestore";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { DeepLinkHost } from "./DeepLinkHost";
import { createTemporary, runPlan } from "./open";
import {
  claimPendingFileConnection,
  enqueuePendingFile,
  PENDING_SQL_FILES_NOTICE,
  releasePendingFileConnection,
  useDeepLinkStore,
} from "./store";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    dismiss: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
  }),
}));

function wrap(
  children: ReactNode,
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

/** The mock's saved SQLite connection ("Tabler Sample"): a file link that connects it. */
const SAVED_SQLITE = "/Users/me/dev/fixtures/sample.sqlite";

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Waits until the connect a link started is over (nothing leaks into the next test). */
const settled = () =>
  vi.waitFor(() => {
    expect(usePaletteStore.getState().connecting).toEqual([]);
    expect(useConnectionsStore.getState().order).toHaveLength(1);
  });

/** Renders the host and waits until its `deeplink:open` listener is installed. */
async function mountHost(extra?: ReactNode, qc?: QueryClient) {
  const host = render(
    wrap(
      <>
        <DeepLinkHost />
        {extra}
      </>,
      qc,
    ),
  );
  await flush();
  await flush();
  return host;
}

beforeEach(() => {
  localStorage.clear();
  resetLockForTests();
  useLockStore.setState({ checked: true });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null });
  usePaletteStore.setState({ open: false, mode: "all", connecting: [] });
  useDeepLinkStore.setState({
    temporary: {},
    pendingFiles: [],
    fileConnectionChoices: [],
    pendingFileRetry: false,
  });
});
afterEach(() => {
  cancelTabSurfaceFocus();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DeepLinkHost and the app lock", () => {
  it("waits for the startup passcode check and unlock before opening external requests", async () => {
    resetLockForTests();
    let answerStatus!: (status: Awaited<ReturnType<typeof ipc.security.passcodeStatus>>) => void;
    const status = new Promise<Awaited<ReturnType<typeof ipc.security.passcodeStatus>>>(
      (resolve) => (answerStatus = resolve),
    );
    vi.spyOn(ipc.security, "passcodeStatus").mockReturnValueOnce(status);
    vi.spyOn(ipc.security, "verifyPasscode").mockResolvedValueOnce(true);
    const take = vi.spyOn(ipc.deeplink, "takePending");
    const connect = vi.spyOn(ipc.connections, "connect");
    mockOpen(SAVED_SQLITE);

    // AppShell mounts the queue reader before the host that checks for a passcode.
    await mountHost(<LockHost />);
    expect(useLockStore.getState()).toMatchObject({ checked: false, status: "unlocked" });
    expect(take).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    await act(async () => answerStatus({ enabled: true, biometrics: false }));
    expect(screen.getByRole("dialog", { name: "Tabler is locked" })).toBeInTheDocument();
    expect(take).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    const field = screen.getByLabelText("Passcode");
    fireEvent.change(field, { target: { value: "1234" } });
    fireEvent.submit(field.closest("form")!);
    await settled();
    expect(connect).toHaveBeenCalledExactlyOnceWith("p-sample-sqlite", null);
  });

  it("drains after a failed passcode check when the cached state is unlocked", async () => {
    resetLockForTests();
    const error = new Error("passcode status unavailable");
    vi.spyOn(ipc.security, "passcodeStatus").mockRejectedValueOnce(error);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const connect = vi.spyOn(ipc.connections, "connect");
    mockOpen(SAVED_SQLITE);

    await mountHost(<LockHost />);
    await settled();
    expect(warn).toHaveBeenCalledWith("[lock] could not read the passcode status", error);
    expect(useLockStore.getState()).toMatchObject({ checked: true, status: "unlocked" });
    expect(connect).toHaveBeenCalledExactlyOnceWith("p-sample-sqlite", null);
  });

  it("opens a Windows SQLite file queued at startup under its basename", async () => {
    const file = "Tabler Native QA.sqlite";
    const path = `C:\\Users\\Developer\\AppData\\Local\\Temp\\tabler-deeplink-qa-0123456789abcdef\\fixtures\\${file}`;
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([{ kind: "file", path }]);
    const save = vi.spyOn(ipc.profiles, "save");
    useUiStore.getState().setView("launcher");

    await mountHost();

    await settled();
    const { activeId, byId } = useConnectionsStore.getState();
    expect(activeId).not.toBeNull();
    const { connectionId, profileId, name } = byId[activeId!]!.info;
    expect(useUiStore.getState().view).toBe("workspace");
    expect(name).toBe(file);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        profile: expect.objectContaining({ name: file, sqlitePath: path }),
      }),
    );

    await act(async () => {
      await ipc.connections.disconnect(connectionId);
      useConnectionsStore.getState().remove(connectionId);
    });
    await vi.waitFor(async () =>
      expect(await ipc.deeplink.temporaryProfiles()).not.toContain(profileId),
    );
  });

  it("reuses a read-only SQLite profile for repeated file aliases without opening a temporary workspace", async () => {
    const sample = await ipc.profiles.get("p-sample-sqlite");
    const saved = await ipc.profiles.save({
      profile: {
        ...sample,
        id: crypto.randomUUID(),
        name: "Saved read-only SQLite fixture",
        sqlitePath: "C:\\QA\\Review Fixture.sqlite",
        options: { ...sample.options, readOnly: true },
        updatedAt: "",
      },
      password: null,
      sshPassword: null,
      sshPassphrase: null,
      clearPassword: false,
    });
    const aliases = ["C:\\QA\\REVIEW FIXTURE.SQLITE", "C:/QA/subdir/../Review Fixture.sqlite"];
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce(
      aliases.map((path) => ({ kind: "file", path })),
    );
    const match = vi.spyOn(ipc.deeplink, "matchSqliteFileProfile").mockResolvedValue(saved);
    const connect = vi.spyOn(ipc.connections, "connect");
    const save = vi.spyOn(ipc.profiles, "save");
    try {
      await mountHost();
      await settled();
      await vi.waitFor(() => expect(match.mock.calls).toEqual(aliases.map((path) => [path])));
      expect(connect).toHaveBeenCalledExactlyOnceWith(saved.id, null);
      expect(save).not.toHaveBeenCalled();
      const { activeId, byId } = useConnectionsStore.getState();
      expect(byId[activeId!]?.info).toMatchObject({ profileId: saved.id, readOnly: true });
    } finally {
      const owner = Object.values(useConnectionsStore.getState().byId).find(
        ({ info }) => info.profileId === saved.id,
      );
      if (owner) await ipc.connections.disconnect(owner.info.connectionId);
      await ipc.profiles.delete(saved.id);
    }
  });

  it("opens a selected Windows SQLite backup alongside its original connection", async () => {
    const original = await ipc.connections.connect("p-sample-sqlite");
    useConnectionsStore.getState().add(original);
    const backup = "C:\\Users\\me\\Backups\\sample-backup.SQLite3";
    await mountHost();

    await act(() => ipc.deeplink.openSqliteBackup(backup));
    await vi.waitFor(() => expect(useConnectionsStore.getState().order).toHaveLength(2));
    const { activeId, byId } = useConnectionsStore.getState();
    const copy = byId[activeId!]!.info;
    expect(copy.name).toBe("sample-backup.SQLite3");
    expect(copy.profileId).not.toBe(original.profileId);
    expect(byId[original.connectionId]?.info.profileId).toBe(original.profileId);
    expect((await ipc.profiles.get(copy.profileId)).sqlitePath).toBe(backup);

    await act(async () => {
      await ipc.connections.disconnect(copy.connectionId);
      useConnectionsStore.getState().remove(copy.connectionId);
      await ipc.connections.disconnect(original.connectionId);
      useConnectionsStore.getState().remove(original.connectionId);
    });
    await vi.waitFor(async () =>
      expect(await ipc.deeplink.temporaryProfiles()).not.toContain(copy.profileId),
    );
  });

  it.each(["the same window", "another window"])(
    "retries a failed isolated link from %s",
    async (retryWindow) => {
      const url = "postgres://qa@isolated-retry.example.test/qa?windowMode=isolated";
      const otherCache = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
      const profileChanged = vi.fn();
      const unlisten = await listenEvent("profile:changed", profileChanged);
      let finishRefresh: (() => void) | undefined;
      let refreshing: Promise<unknown> | undefined;
      const windowOpen = vi
        .spyOn(ipc.windows, "open")
        .mockImplementationOnce(async () => {
          const snapshot = await ipc.profiles.list();
          if (retryWindow === "another window") {
            otherCache.setQueryData(profileKeys.all, snapshot);
            refreshing = otherCache.fetchQuery({
              queryKey: profileKeys.all,
              queryFn: () =>
                new Promise<typeof snapshot>((resolve) => {
                  finishRefresh = () => resolve(snapshot);
                }),
              staleTime: 0,
            });
          }
          profileChanged.mockClear();
          throw new Error("The workspace window could not be created");
        })
        .mockResolvedValue("new-window");
      const firstHost = await mountHost();

      try {
        await act(async () => mockOpen(url));
        await waitFor(() => {
          expect(windowOpen).toHaveBeenCalledOnce();
          expect(toast.error).toHaveBeenCalledWith("Could not open a new window", {
            description: "The workspace window could not be created",
          });
        });
        const failedId = windowOpen.mock.calls[0]![0]!.profileId!;
        await waitFor(async () => {
          await expect(ipc.profiles.get(failedId)).rejects.toMatchObject({ code: "NOT_FOUND" });
        });
        expect(await ipc.deeplink.temporaryProfiles()).not.toContain(failedId);
        expect(useDeepLinkStore.getState().temporary[failedId]).toBeUndefined();
        expect(profileChanged).toHaveBeenCalledExactlyOnceWith(failedId);

        if (retryWindow === "another window") {
          expect(otherCache.getQueryData(profileKeys.all)).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: failedId })]),
          );
          firstHost.unmount();
          await mountHost(undefined, otherCache);
        }
        await act(async () => mockOpen(url));
        await waitFor(() => expect(windowOpen).toHaveBeenCalledTimes(2));
        const retryId = windowOpen.mock.calls[1]![0]!.profileId!;
        expect(retryId).not.toBe(failedId);
        if (retryWindow === "another window") {
          expect(otherCache.getQueryState(profileKeys.all)?.fetchStatus).toBe("fetching");
        }
        expect(await ipc.profiles.get(retryId)).toMatchObject({
          host: "isolated-retry.example.test",
        });
        expect(await ipc.deeplink.temporaryProfiles()).toContain(retryId);
      } finally {
        unlisten();
        finishRefresh?.();
        await refreshing;
        for (const [handoff] of windowOpen.mock.calls) {
          if (handoff?.profileId) await ipc.deeplink.retireTemporary(handoff.profileId);
        }
      }
    },
  );

  it.each([false, true])(
    "replans an isolated endpoint retired just before admission (locked: %s)",
    async (lock) => {
      const host = "admission-retry.example.test";
      const initial = (await createTemporary(
        new QueryClient(),
        { driver: "postgres", name: host, host, user: "qa", database: "qa" },
        null,
        null,
      ))!;
      const windowOpen = vi
        .spyOn(ipc.windows, "open")
        .mockImplementationOnce(async () => {
          expect(await ipc.deeplink.retireTemporary(initial.id)).toBe(true);
          if (lock) useLockStore.setState({ status: "locked", enabled: true });
          mockError("NOT_FOUND", `not found: profile ${initial.id}`);
        })
        .mockResolvedValue("new-window");
      vi.mocked(toast.error).mockClear();
      await mountHost();

      try {
        await act(async () =>
          mockOpen(
            `postgres://qa@${host}/qa?windowMode=isolated&table=items&condition=id%20%3D%201`,
          ),
        );
        if (lock) {
          await waitFor(() => expect(useLockStore.getState().status).toBe("locked"));
          expect(windowOpen).toHaveBeenCalledOnce();
          await act(async () => useLockStore.setState({ status: "unlocked" }));
        }
        await waitFor(() => expect(windowOpen).toHaveBeenCalledTimes(2));
        expect(windowOpen.mock.calls[0]![0]?.profileId).toBe(initial.id);
        const handoff = windowOpen.mock.calls[1]![0]!;
        expect(handoff.profileId).not.toBe(initial.id);
        await expect(ipc.profiles.get(handoff.profileId!)).resolves.toMatchObject({ host });
        expect(handoff.tab).toMatchObject({
          kind: "table",
          filters: [{ enabled: false, value: "id = 1" }],
        });
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        for (const [handoff] of windowOpen.mock.calls) {
          if (handoff?.profileId) await ipc.deeplink.retireTemporary(handoff.profileId);
        }
        await ipc.deeplink.retireTemporary(initial.id);
      }
    },
  );

  it.each(["explicit profile ID", "Read Only", "Safe Mode"])(
    "reports an admission failure without replacing a temporary profile opened by %s",
    async (kind) => {
      const host = "protected-admission.example.test";
      const initial = (await createTemporary(
        new QueryClient(),
        {
          driver: "postgres",
          name: host,
          host,
          user: "qa",
          database: "qa",
          readOnly: kind === "Read Only",
          safeMode: kind === "Safe Mode" ? "safe" : "silent",
        },
        null,
        null,
      ))!;
      const missing = `not found: profile ${initial.id}`;
      const windowOpen = vi.spyOn(ipc.windows, "open").mockImplementationOnce(async () => {
        await ipc.deeplink.retireTemporary(initial.id);
        mockError("NOT_FOUND", missing);
      });
      vi.mocked(toast.error).mockClear();
      await mountHost();

      try {
        const target =
          kind === "explicit profile ID"
            ? `tabler://connection/${initial.id}`
            : `postgres://qa@${host}/qa`;
        await act(async () => mockOpen(`${target}?windowMode=isolated`));
        await waitFor(() =>
          expect(toast.error).toHaveBeenCalledWith("Could not open a new window", {
            description: missing,
          }),
        );
        expect(windowOpen).toHaveBeenCalledOnce();
        expect((await ipc.profiles.list()).some((profile) => profile.host === host)).toBe(false);
      } finally {
        await ipc.deeplink.retireTemporary(initial.id);
      }
    },
  );

  it("makes at most one new plan when two matching temporary profiles are retired", async () => {
    const host = "exhausted-admission.example.test";
    const values = { driver: "postgres" as const, name: host, host, user: "qa", database: "qa" };
    const qc = new QueryClient();
    const first = (await createTemporary(qc, values, null, null))!;
    const second = (await createTemporary(qc, values, null, null))!;
    const windowOpen = vi.spyOn(ipc.windows, "open").mockImplementation(async (handoff) => {
      await ipc.deeplink.retireTemporary(handoff!.profileId!);
      mockError("NOT_FOUND", `not found: profile ${handoff!.profileId}`);
    });
    vi.mocked(toast.error).mockClear();
    await mountHost();

    try {
      await act(async () => mockOpen(`postgres://qa@${host}/qa?windowMode=isolated`));
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(windowOpen).toHaveBeenCalledTimes(2);
      expect(windowOpen.mock.calls.map(([handoff]) => handoff?.profileId)).toEqual([
        first.id,
        second.id,
      ]);
      expect((await ipc.profiles.list()).some((profile) => profile.host === host)).toBe(false);
    } finally {
      await ipc.deeplink.retireTemporary(first.id);
      await ipc.deeplink.retireTemporary(second.id);
    }
  });

  it("keeps a connection and its password when Save wins over stale disconnect cleanup", async () => {
    mockOpen("postgres://qa:temporary-pw@deeplink-save-race.example.test/qa");
    await mountHost();
    await settled();
    const { activeId, byId } = useConnectionsStore.getState();
    const { connectionId, profileId, name } = byId[activeId!]!.info;
    const options = vi.mocked(toast).mock.lastCall?.[1];
    const save = options?.action as Action;
    expect(save).toMatchObject({ label: "Save" });
    render(<button onClick={save.onClick}>Save the linked connection</button>);

    const marked = await ipc.deeplink.temporaryProfiles();
    expect(marked).toContain(profileId);
    let release!: (ids: string[]) => void;
    const snapshot = new Promise<string[]>((resolve) => (release = resolve));
    vi.spyOn(ipc.deeplink, "temporaryProfiles").mockReturnValueOnce(snapshot);
    try {
      await act(async () => {
        await ipc.connections.disconnect(connectionId);
        useConnectionsStore.getState().remove(connectionId);
        fireEvent.click(screen.getByRole("button", { name: "Save the linked connection" }));
      });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`Saved “${name}”`));

      await act(async () => {
        release(marked);
        await flush();
      });
      await expect(ipc.profiles.get(profileId)).resolves.toMatchObject({ id: profileId });
      await expect(ipc.profiles.secretStatus(profileId)).resolves.toMatchObject({
        hasPassword: true,
      });
      expect(await ipc.deeplink.temporaryProfiles()).not.toContain(profileId);
    } finally {
      release(marked);
      await ipc.profiles.delete(profileId);
    }
  });

  it("leaves the queue alone while locked and opens it after the unlock", async () => {
    const take = vi.spyOn(ipc.deeplink, "takePending");
    const connect = vi.spyOn(ipc.connections, "connect");
    useLockStore.setState({ status: "locked", reason: "startup", enabled: true });
    // A saved connection (the mock's Tabler Sample) opened from Finder.
    mockOpen(SAVED_SQLITE);
    await mountHost();
    mockOpen(SAVED_SQLITE);
    await flush();
    await flush();

    expect(take).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(useConnectionsStore.getState().order).toHaveLength(0);

    act(() => useLockStore.setState({ status: "unlocked", reason: null }));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    expect(connect).toHaveBeenCalledWith("p-sample-sqlite", null);
    // Both queued requests were taken (one connection: the second finds it open).
    await vi.waitFor(() => expect(take).toHaveBeenCalled());
    await vi.waitFor(() => expect(useConnectionsStore.getState().order).toHaveLength(1));
    expect(await ipc.deeplink.takePending()).toEqual([]);
    await settled();
  });

  it("opens a link right away when the app is not locked", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    await mountHost();
    mockOpen(SAVED_SQLITE);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith("p-sample-sqlite", null));
    await settled();
  });

  it("opens a queued file once when Strict Mode repeats startup effects", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    mockOpen(SAVED_SQLITE);
    render(<StrictMode>{wrap(<DeepLinkHost />)}</StrictMode>);

    await settled();
    expect(connect).toHaveBeenCalledExactlyOnceWith("p-sample-sqlite", null);
  });

  it("holds requests taken just before the lock engaged until the unlock", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    mockOpen(SAVED_SQLITE);
    // The lock engages while the request is being taken (the passcode status answered late).
    const take = ipc.deeplink.takePending.bind(ipc.deeplink);
    vi.spyOn(ipc.deeplink, "takePending").mockImplementationOnce(async () => {
      const requests = await take();
      useLockStore.setState({ status: "locked", reason: "startup", enabled: true });
      return requests;
    });
    await mountHost();
    expect(connect).not.toHaveBeenCalled();

    act(() => useLockStore.setState({ status: "unlocked", reason: null }));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    await settled();
  });

  it("waits for unlock when the lock engages while resolving the connection", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    const matchSqliteFileProfile = ipc.deeplink.matchSqliteFileProfile;
    vi.spyOn(ipc.deeplink, "matchSqliteFileProfile").mockImplementationOnce(async (path) => {
      const profile = await matchSqliteFileProfile(path);
      useLockStore.setState({ status: "locked", reason: "startup", enabled: true });
      return profile;
    });
    mockOpen(SAVED_SQLITE);
    await mountHost();
    await vi.waitFor(() => expect(useLockStore.getState().status).toBe("locked"));
    await flush();
    expect(connect).not.toHaveBeenCalled();

    act(() => useLockStore.setState({ status: "unlocked", reason: null }));
    await settled();
    expect(connect).toHaveBeenCalledExactlyOnceWith("p-sample-sqlite", null);
  });
});

describe("DeepLinkHost and queued SQL files", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView ??= () => {};
  });

  beforeEach(() => {
    useUiStore.getState().setView("launcher");
  });

  afterEach(async () => {
    for (const connectionId of useConnectionsStore.getState().order) {
      useTabsStore.getState().closeForConnection(connectionId);
      useConnectionsStore.getState().remove(connectionId);
      await ipc.connections.disconnect(connectionId);
    }
  });

  async function pickSampleConnection() {
    fireEvent.doubleClick(await screen.findByRole("option", { name: /^Tabler Sample/ }));
    await waitFor(() => {
      const { activeId, byId } = useConnectionsStore.getState();
      expect(activeId && byId[activeId]?.info.profileId).toBe("p-sample-sqlite");
    });
  }

  function openedFiles() {
    return useTabsStore.getState().tabs.map(({ id, connectionId }) => ({
      connectionId,
      path: getQueryTab(id).filePath,
      text: getEditorState(id)?.doc.toString(),
    }));
  }

  it("opens external SQL in the active workspace without reading saved connections", async () => {
    const first = "C:\\QA\\first external.sql";
    const second = "C:\\QA\\second external.sql";
    await ipc.sqlFiles.write(first, "SELECT 121;\n");
    await ipc.sqlFiles.write(second, "SELECT 122;\n");
    const connection = await ipc.connections.connect("p-sample-sqlite");
    useConnectionsStore.getState().add(connection);
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([
      { kind: "file", path: first },
      { kind: "file", path: second },
    ]);
    const profiles = vi
      .spyOn(ipc.profiles, "list")
      .mockRejectedValue(new Error("Saved connections unavailable"));
    const temporary = vi
      .spyOn(ipc.deeplink, "temporaryProfiles")
      .mockRejectedValueOnce(new Error("Temporary connections unavailable"));

    await mountHost();
    await waitFor(() =>
      expect(openedFiles()).toEqual([
        { connectionId: connection.connectionId, path: first, text: "SELECT 121;\n" },
        { connectionId: connection.connectionId, path: second, text: "SELECT 122;\n" },
      ]),
    );
    expect(profiles).not.toHaveBeenCalled();
    expect(temporary).not.toHaveBeenCalled();
  });

  it.each([
    { timing: "after", unlockBeforeReply: false },
    { timing: "before", unlockBeforeReply: true },
  ])(
    "retries an interrupted external SQL read with unlock $timing the reply",
    async ({ unlockBeforeReply }) => {
      const first = "C:\\QA\\external paused by lock.sql";
      const second = "C:\\QA\\external queued behind lock.sql";
      await ipc.sqlFiles.write(first, "SELECT 131;\n");
      await ipc.sqlFiles.write(second, "SELECT 132;\n");
      const connection = await ipc.connections.connect("p-sample-sqlite");
      const connectionId = connection.connectionId;
      useConnectionsStore.getState().add(connection);
      useUiStore.getState().setView("workspace");
      const draftId = useTabsStore.getState().newQuery(connectionId);
      const draft = "SELECT 'existing unsaved text';\n";
      const caret = 11;
      seedEditor(draftId, "");
      applyToEditor(draftId, () => ({
        changes: { from: 0, insert: draft },
        selection: { anchor: caret },
      }));
      useLockStore.setState({ enabled: true });

      const readHead = ipc.sqlFiles.readHead;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
        await held;
        return readHead(...args);
      });
      vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([
        { kind: "file", path: first },
        { kind: "file", path: second },
      ]);
      const host = await mountHost();
      try {
        await waitFor(() => expect(read).toHaveBeenCalledOnce());
        expect(read.mock.calls[0]?.[0]).toBe(first);
        act(() => {
          expect(lockNow("system")).toBe(true);
        });
        const unlock = () => act(() => useLockStore.setState({ status: "unlocked", reason: null }));
        if (unlockBeforeReply) unlock();
        const existing = { connectionId, path: null, text: draft };
        expect(openedFiles()).toEqual([existing]);
        release();
        if (!unlockBeforeReply) {
          await act(flush);
          expect(openedFiles()).toEqual([existing]);
          expect(read).toHaveBeenCalledOnce();
          unlock();
        }

        const next = { connectionId, path: second, text: "SELECT 132;\n" };
        await waitFor(() => expect(openedFiles()).toContainEqual(next));
        expect(openedFiles()).toEqual([
          existing,
          { connectionId, path: first, text: "SELECT 131;\n" },
          next,
        ]);
        expect(read.mock.calls.map(([path]) => path)).toEqual([first, first, second]);
        expect(useTabsStore.getState().tabs.find((tab) => tab.id === draftId)).toMatchObject({
          kind: "query",
          dirty: true,
        });
        expect(getEditorState(draftId)?.selection.main.head).toBe(caret);
      } finally {
        release();
        host.unmount();
        await act(flush);
      }
    },
  );

  it("returns an interrupted external SQL read to its original workspace after switching", async () => {
    const path = "C:\\QA\\original workspace after lock.sql";
    const sql = "SELECT 'for the original workspace';\n";
    await ipc.sqlFiles.write(path, sql);
    const original = await ipc.connections.connect("p-sample-sqlite");
    const newer = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(original);
    useConnectionsStore.getState().add(newer, { activate: false });
    useUiStore.getState().setView("workspace");
    useLockStore.setState({ enabled: true });

    const readHead = ipc.sqlFiles.readHead;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await held;
      return readHead(...args);
    });
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([{ kind: "file", path }]);
    const host = await mountHost();
    try {
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(useConnectionsStore.getState().activeId).toBe(original.connectionId);
      let newerTabId!: string;
      act(() => {
        expect(lockNow("system")).toBe(true);
        useLockStore.setState({ status: "unlocked", reason: null });
        expect(showWorkspace(newer.connectionId)).toBe(true);
        newerTabId = useTabsStore.getState().newQuery(newer.connectionId);
      });
      expect(useTabsStore.getState().activeId).toBe(newerTabId);
      release();

      const links = () => openedFiles().filter((tab) => tab.path === path);
      await waitFor(() => expect(links()).toHaveLength(1));
      expect(links()).toEqual([{ connectionId: original.connectionId, path, text: sql }]);
      expect(useConnectionsStore.getState().activeId).toBe(newer.connectionId);
      expect(useTabsStore.getState().activeId).toBe(newerTabId);
      expect(read.mock.calls.map(([file]) => file)).toEqual([path, path]);
    } finally {
      release();
      host.unmount();
      await act(flush);
    }
  });

  it("continues opening external SQL in the workspace chosen from Welcome after unlock", async () => {
    const first = "C:\\QA\\welcome first locked.sql";
    const second = "C:\\QA\\welcome second locked.sql";
    await ipc.sqlFiles.write(first, "SELECT 141;\n");
    await ipc.sqlFiles.write(second, "SELECT 142;\n");
    useLockStore.setState({ enabled: true });
    const readHead = ipc.sqlFiles.readHead;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await held;
      return readHead(...args);
    });
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([
      { kind: "file", path: first },
      { kind: "file", path: second },
    ]);
    const host = await mountHost(<CommandPalette />);
    try {
      await pickSampleConnection();
      const connectionId = useConnectionsStore.getState().activeId!;
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(read.mock.calls[0]?.[0]).toBe(first);
      act(() => {
        expect(lockNow("system")).toBe(true);
      });
      release();
      await act(flush);
      expect(openedFiles()).toEqual([]);
      expect(read).toHaveBeenCalledOnce();

      act(() => useLockStore.setState({ status: "unlocked", reason: null }));
      await waitFor(() =>
        expect(openedFiles()).toEqual([
          { connectionId, path: first, text: "SELECT 141;\n" },
          { connectionId, path: second, text: "SELECT 142;\n" },
        ]),
      );
      expect(read.mock.calls.map(([path]) => path)).toEqual([first, first, second]);
      expect(useConnectionsStore.getState().order).toEqual([connectionId]);
      expect(usePaletteStore.getState().open).toBe(false);
    } finally {
      release();
      host.unmount();
      await act(flush);
    }
  });

  it("reports one unavailable connection lookup and still opens the remaining requests", async () => {
    const missing = "C:\\QA\\check again.sqlite";
    const sql = "C:\\QA\\next external.sql";
    await ipc.sqlFiles.write(sql, "SELECT 123;\n");
    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([
      { kind: "file", path: missing },
      { kind: "file", path: SAVED_SQLITE },
      { kind: "file", path: sql },
    ]);
    vi.spyOn(ipc.deeplink, "matchSqliteFileProfile").mockRejectedValueOnce(
      new Error("Saved SQLite file lookup unavailable"),
    );
    const connect = vi.spyOn(ipc.connections, "connect");
    const save = vi.spyOn(ipc.profiles, "save");

    await mountHost();
    await settled();
    const connectionId = useConnectionsStore.getState().activeId;
    await waitFor(() =>
      expect(openedFiles()).toEqual([{ connectionId, path: sql, text: "SELECT 123;\n" }]),
    );
    expect(connect).toHaveBeenCalledExactlyOnceWith("p-sample-sqlite", null);
    expect(save).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Could not open the file", {
      description: "Try opening “check again.sqlite” again.",
    });
  });

  it("keeps one connection picker for a batch and opens each distinct SQL file in order", async () => {
    const first = "/tmp/deeplink-first.sql";
    const second = "/tmp/deeplink-second.sql";
    await ipc.sqlFiles.write(first, "SELECT 101;\n");
    await ipc.sqlFiles.write(second, "SELECT 202;\n");
    const readHead = ipc.sqlFiles.readHead;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await held;
      return readHead(...args);
    });

    for (const file of [first, second, first]) mockOpen(file);
    await mountHost(<CommandPalette />);
    try {
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
      await pickSampleConnection();
      const connectionId = useConnectionsStore.getState().activeId!;
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(read.mock.calls[0]?.[0]).toBe(first);
      await act(flush);
      expect(read).toHaveBeenCalledOnce();
      expect(openedFiles()).toEqual([]);

      release();
      await waitFor(() =>
        expect(openedFiles()).toEqual([
          { connectionId, path: first, text: "SELECT 101;\n" },
          { connectionId, path: second, text: "SELECT 202;\n" },
        ]),
      );
      expect(read.mock.calls.map(([path]) => path)).toEqual([first, second]);
    } finally {
      release();
    }
  });

  it.each([
    { expectedFocus: "the requested report", chooseNewerTab: false },
    { expectedFocus: "the newer query tab", chooseNewerTab: true },
  ])("reuses the Windows SQL draft and focuses $expectedFocus", async ({ chooseNewerTab }) => {
    const path = "C:\\QA\\report awaiting restore.sql";
    const disk = "SELECT 'from disk';\n";
    const draft = "SELECT 'unsaved report';\n";
    const otherDraft = "SELECT 'previously selected';\n";
    const cursor = 13;
    await ipc.sqlFiles.write(path, disk);
    const file = await ipc.sqlFiles.readHead(path, null);
    const revision = file.revision;
    if (!revision) throw new Error("Expected a linked SQL file revision");
    setRemembered([
      {
        profileId: "p-sample-sqlite",
        open: false,
        database: null,
        schema: null,
        activeTab: 0,
        tabs: [
          {
            kind: "query",
            title: "Previously selected query",
            sql: otherDraft,
            filePath: null,
            cursor: 6,
          },
          {
            kind: "query",
            title: "report awaiting restore.sql",
            sql: draft,
            filePath: path,
            fileRevision: revision,
            cursor,
          },
        ],
      },
    ]);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    installConnectRestore(qc);
    const readHead = ipc.sqlFiles.readHead;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await held;
      return readHead(...args);
    });

    vi.spyOn(ipc.deeplink, "takePending").mockResolvedValueOnce([{ kind: "file", path }]);
    const host = await mountHost(<CommandPalette />, qc);
    try {
      await pickSampleConnection();
      const connectionId = useConnectionsStore.getState().activeId!;
      await waitFor(() => expect(read).toHaveBeenCalled());
      expect(read.mock.calls[0]?.[0]).toBe(path);
      // Give the ordinary Open a turn while only the session restore's file read is held.
      await act(flush);
      let newerTab: string | null = null;
      if (chooseNewerTab) {
        act(() => {
          newerTab = useTabsStore.getState().newQuery(connectionId);
        });
        expect(useTabsStore.getState().activeId).toBe(newerTab);
      }

      release();
      const linkedDraft = { connectionId, path, text: draft };
      await waitFor(() => expect(openedFiles()).toContainEqual(linkedDraft));
      await waitFor(() => {
        expect(useDeepLinkStore.getState().fileConnectionChoices).toEqual([]);
      });
      const { tabs, activeId } = useTabsStore.getState();
      const restored = tabs.filter((tab) => tab.id !== newerTab);
      expect(restored).toHaveLength(2);
      const [other, report] = restored;
      expect(other).toMatchObject({ connectionId, title: "Previously selected query" });
      expect(report).toMatchObject({ connectionId, dirty: true });
      expect(activeId).toBe(newerTab ?? report!.id);
      expect(getEditorState(other!.id)?.doc.toString()).toBe(otherDraft);
      expect(getEditorState(report!.id)?.selection.main.head).toBe(cursor);
      expect(getEditorState(other!.id)?.selection.main.head).toBe(6);
      expect(getQueryTab(report!.id)).toMatchObject({ filePath: path, fileRevision: revision });
      expect((await readHead(path, null)).text).toBe(disk);
    } finally {
      release();
      await act(flush);
      host.unmount();
      resetSessionRestoreForTests();
      setRemembered([]);
      qc.clear();
    }
  });

  it("keeps a rejected SQL choice while the user fixes a draft and retries from the notice", async () => {
    const path = "C:\\QA\\retry external.sql";
    const sql = "SELECT 505;\n";
    await ipc.sqlFiles.write(path, sql);
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    const origin = await ipc.connections.connect("p-local-pg");
    const target = await ipc.connections.connect("p-sample-sqlite");
    useConnectionsStore.getState().add(origin);
    useConnectionsStore.getState().add(target, { activate: false });
    useUiStore.getState().setView("workspace");
    const tabId = useTabsStore
      .getState()
      .openTable(origin.connectionId, { schema: "public", name: "users" });
    const stopSync = installActiveSync();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onCommit = vi.fn();
    const host = await mountHost(
      <>
        <CellDraftTabContext.Provider value={tabId}>
          <CellEditor
            col={{
              id: "age",
              name: "age",
              kind: "int",
              dataType: "integer",
              nullable: false,
              isPk: false,
              hasDefault: false,
              isAutoInc: false,
              editable: true,
              align: "right",
            }}
            previous={{ t: "int", v: 11 }}
            initialText="11"
            typed={false}
            left={0}
            top={0}
            width={120}
            height={28}
            onCommit={onCommit}
            onCancel={() => {}}
          />
        </CellDraftTabContext.Provider>
        <CommandPalette />
      </>,
      qc,
    );
    try {
      const input = screen.getByRole("textbox", { name: "Edit age" });
      fireEvent.change(input, { target: { value: "invalid" } });
      await act(() => runPlan(qc, { kind: "sqlFile", path, connectionId: null }));
      const originalQueue = useDeepLinkStore.getState().pendingFiles;
      const option = await screen.findByRole("option", { name: /^Tabler Sample/ });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        fireEvent.doubleClick(option);
        expect(useDeepLinkStore.getState().pendingFiles).toEqual([]);
        await act(() => vi.advanceTimersByTimeAsync(50));
        expect(useDeepLinkStore.getState().pendingFiles).toEqual(originalQueue);
        await act(() => vi.advanceTimersByTimeAsync(2200));
        expect(useDeepLinkStore.getState().pendingFiles).toEqual(originalQueue);
        expect(useDeepLinkStore.getState().fileConnectionChoices).toEqual([]);
        expect(usePaletteStore.getState().open).toBe(false);
        expect(useConnectionsStore.getState().activeId).toBe(origin.connectionId);
        expect(useTabsStore.getState().activeId).toBe(tabId);
        expect(input).toHaveFocus();
        expect(input).toHaveValue("invalid");
        expect(onCommit).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }

      const options = vi.mocked(toast.info).mock.lastCall?.[1];
      const retry = options?.action as Action;
      expect(options?.id).toBe(PENDING_SQL_FILES_NOTICE);
      expect(retry).toMatchObject({ label: "Choose connection" });
      fireEvent.change(input, { target: { value: "12" } });
      render(<button onClick={retry.onClick}>Choose connection</button>);
      fireEvent.click(screen.getByRole("button", { name: "Choose connection" }));
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
      await pickSampleConnection();
      await waitFor(() =>
        expect(openedFiles()).toContainEqual({
          connectionId: target.connectionId,
          path,
          text: sql,
        }),
      );
      expect(read.mock.calls.map(([file]) => file)).toEqual([path]);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 12 }, "blur");
      expect(useDeepLinkStore.getState().pendingFiles).toEqual([]);
      expect(useDeepLinkStore.getState().fileConnectionChoices).toEqual([]);
    } finally {
      host.unmount();
      stopSync();
      qc.clear();
    }
  });

  it("expires restored SQL files by their original enqueue times", async () => {
    const host = await mountHost();
    const paths = () => useDeepLinkStore.getState().pendingFiles.map(({ path }) => path);
    const earlier = "C:\\QA\\earlier retry.sql";
    const later = "C:\\QA\\later retry.sql";
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      act(() => {
        enqueuePendingFile(earlier);
        vi.advanceTimersByTime(100);
        enqueuePendingFile(later);
      });
      const choice = claimPendingFileConnection()!;
      await act(() => vi.advanceTimersByTimeAsync(3000));
      act(() => releasePendingFileConnection(choice));
      expect(paths()).toEqual([earlier, later]);

      await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 - 3100 + 1));
      expect(paths()).toEqual([later]);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(paths()).toEqual([]);
    } finally {
      host.unmount();
      vi.useRealTimers();
    }
  });

  it.each(["choose", "cancel"] as const)(
    "preserves the first assignment when the decision for a later file is %s",
    async (decision) => {
      const first = "/tmp/deeplink-before-choice.sql";
      const second = "/tmp/deeplink-after-choice.sql";
      await ipc.sqlFiles.write(first, "SELECT 101;\n");
      await ipc.sqlFiles.write(second, "SELECT 202;\n");
      const read = vi.spyOn(ipc.sqlFiles, "readHead");
      const connectNow = ipc.connections.connect;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const connect = vi
        .spyOn(ipc.connections, "connect")
        .mockImplementationOnce(async (...args) => {
          await held;
          return connectNow(...args);
        });
      // Give Radix a real exit boundary so the second file arrives before the chosen callback runs.
      const getStyle = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
        const style = getStyle(element, pseudo);
        if (!(element instanceof HTMLElement) || element.dataset.slot !== "dialog-content")
          return style;
        return new Proxy(style, {
          get(target, prop) {
            if (prop === "animationName")
              return element.dataset.state === "closed" ? "exit" : "enter";
            const value: unknown = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });
      if (!globalThis.CSS?.escape)
        vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (s: string) => s });
      const finishExit = () => {
        const closing = document.querySelector('[data-slot="dialog-content"][data-state="closed"]');
        if (closing)
          fireEvent(closing, Object.assign(new Event("animationend"), { animationName: "exit" }));
      };

      mockOpen(first);
      await mountHost(<CommandPalette />);
      try {
        fireEvent.doubleClick(await screen.findByRole("option", { name: /^Tabler Sample/ }));
        expect(usePaletteStore.getState().open).toBe(false);
        expect(connect).not.toHaveBeenCalled();
        act(() => mockOpen(second));
        await waitFor(() => expect(connect).toHaveBeenCalledOnce());
        expect(useDeepLinkStore.getState().pendingFiles.map((file) => file.path)).toEqual([second]);
        expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
        expect(read).not.toHaveBeenCalled();

        if (decision === "cancel") {
          fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape", code: "Escape" });
          expect(usePaletteStore.getState().open).toBe(false);
          expect(useDeepLinkStore.getState().pendingFiles).toEqual([]);
          finishExit();
        }
        release();
        await waitFor(() => expect(openedFiles().map((file) => file.path)).toEqual([first]));
        const connectionId = useConnectionsStore.getState().activeId;
        const firstFile = { connectionId, path: first, text: "SELECT 101;\n" };
        expect(openedFiles()).toEqual([firstFile]);
        expect(read.mock.calls.map(([path]) => path)).toEqual([first]);

        if (decision === "choose") {
          expect(useDeepLinkStore.getState().pendingFiles.map((file) => file.path)).toEqual([
            second,
          ]);
          fireEvent.doubleClick(await screen.findByRole("option", { name: /^Tabler Sample/ }));
          expect(usePaletteStore.getState().open).toBe(false);
          finishExit();
          await waitFor(() =>
            expect(openedFiles()).toEqual([
              firstFile,
              { connectionId, path: second, text: "SELECT 202;\n" },
            ]),
          );
          expect(read.mock.calls.map(([path]) => path)).toEqual([first, second]);
        }
        expect(connect).toHaveBeenCalledOnce();
        expect(useDeepLinkStore.getState().pendingFiles).toEqual([]);
      } finally {
        release();
      }
    },
  );

  it("keeps a pending file while creating the first connection and opens it on Connect", async () => {
    const path = "/tmp/deeplink-first-connection.sql";
    const name = "DeepLink First Connection";
    await ipc.sqlFiles.write(path, "SELECT 303;\n");
    const listProfiles = ipc.profiles.list;
    vi.spyOn(ipc.profiles, "list").mockImplementation(async () =>
      (await listProfiles()).filter((profile) => profile.name === name),
    );
    const saved = vi.spyOn(ipc.profiles, "save");
    let savedProfileId: string | undefined;

    mockOpen(path);
    await mountHost(
      <>
        <CommandPalette />
        <ConnectionDialogHost />
      </>,
    );
    try {
      fireEvent.doubleClick(await screen.findByRole("option", { name: /New Connection/ }));
      const picker = await screen.findByRole("dialog", { name: "New Connection" });
      fireEvent.click(within(picker).getByRole("radio", { name: "SQLite" }));
      fireEvent.click(within(picker).getByRole("button", { name: "Create" }));
      const form = await screen.findByRole("dialog", { name: "New SQLite Connection" });
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 2100)));
      expect(openedFiles()).toEqual([]);
      expect(useConnectionsStore.getState().activeId).toBeNull();

      fireEvent.change(within(form).getByLabelText("Name"), { target: { value: name } });
      fireEvent.change(within(form).getByLabelText("Database file"), {
        target: { value: "/tmp/deeplink-first-connection.sqlite" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "Connect" }));
      await waitFor(() => expect(saved).toHaveBeenCalledOnce());
      savedProfileId = (await saved.mock.results[0]!.value).id;
      await waitFor(() => {
        const { activeId, byId } = useConnectionsStore.getState();
        expect(activeId && byId[activeId]?.info.profileId).toBe(savedProfileId);
        expect(openedFiles()).toEqual([{ connectionId: activeId, path, text: "SELECT 303;\n" }]);
      });
    } finally {
      if (savedProfileId) {
        const state = useConnectionsStore.getState();
        const connection = Object.values(state.byId).find(
          ({ info }) => info.profileId === savedProfileId,
        );
        if (connection) {
          const { connectionId } = connection.info;
          useTabsStore.getState().closeForConnection(connectionId);
          state.remove(connectionId);
          await ipc.connections.disconnect(connectionId);
        }
        await ipc.profiles.delete(savedProfileId);
      }
    }
  });

  it("drains a second file when its event arrives before an empty reply is delivered", async () => {
    const first = "/tmp/deeplink-before-empty.sql";
    const second = "/tmp/deeplink-during-empty.sql";
    const takePending = ipc.deeplink.takePending;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let emptySnapshot: Awaited<ReturnType<typeof takePending>> | undefined;
    const take = vi
      .spyOn(ipc.deeplink, "takePending")
      .mockImplementationOnce(takePending)
      .mockImplementationOnce(async () => {
        const snapshot = await takePending();
        emptySnapshot = snapshot;
        await held;
        return snapshot;
      });
    const pendingPaths = () => useDeepLinkStore.getState().pendingFiles.map(({ path }) => path);

    mockOpen(first);
    await mountHost();
    try {
      await waitFor(() => expect(emptySnapshot).toEqual([]));
      expect(pendingPaths()).toEqual([first]);
      act(() => mockOpen(second));
      expect(take).toHaveBeenCalledTimes(2);
      release();
      await waitFor(() => expect(pendingPaths()).toEqual([first, second]));
      expect(take.mock.calls.length).toBeGreaterThan(2);
    } finally {
      release();
      await takePending();
    }
  });

  it("cancels the waiting batch on Escape and does not replay it on the next file open", async () => {
    const first = "/tmp/deeplink-cancel-first.sql";
    const second = "/tmp/deeplink-cancel-second.sql";
    const fresh = "/tmp/deeplink-after-cancel.sql";
    await ipc.sqlFiles.write(first, "SELECT 101;\n");
    await ipc.sqlFiles.write(second, "SELECT 202;\n");
    await ipc.sqlFiles.write(fresh, "SELECT 303;\n");
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    mockOpen(first);
    mockOpen(second);
    await mountHost(<CommandPalette />);

    fireEvent.keyDown(await screen.findByRole("combobox"), { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
    expect(useDeepLinkStore.getState().pendingFiles).toEqual([]);
    expect(openedFiles()).toEqual([]);
    expect(read).not.toHaveBeenCalled();

    act(() => mockOpen(fresh));
    await pickSampleConnection();
    const connectionId = useConnectionsStore.getState().activeId!;
    await waitFor(() =>
      expect(openedFiles()).toEqual([{ connectionId, path: fresh, text: "SELECT 303;\n" }]),
    );
    expect(read.mock.calls.map(([path]) => path)).toEqual([fresh]);
  });

  it("keeps a waiting file until the user chooses a connection even if another opens in the background", async () => {
    const path = "/tmp/deeplink-needs-selection.sql";
    await ipc.sqlFiles.write(path, "SELECT 404;\n");
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    mockOpen(path);
    await mountHost(<CommandPalette />);
    expect(await screen.findByRole("combobox")).toBeInTheDocument();
    const background = await ipc.connections.connect("p-local-pg");
    await act(async () => {
      useConnectionsStore.getState().add(background);
      await flush();
    });
    expect(read).not.toHaveBeenCalled();
    expect(openedFiles()).toEqual([]);

    await pickSampleConnection();
    const { activeId } = useConnectionsStore.getState();
    await waitFor(() =>
      expect(openedFiles()).toEqual([{ connectionId: activeId, path, text: "SELECT 404;\n" }]),
    );
  });
});
