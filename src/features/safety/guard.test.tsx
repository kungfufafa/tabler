import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEncoding } from "@/features/connections/encoding";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { runQuery } from "@/features/editor/controller";
import {
  applyToEditor,
  dropEditor,
  getEditorState,
  registerView,
  seedEditor,
} from "@/features/editor/editorStates";
import { lockNow, useLockStore } from "@/features/lock/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { ipc, type ConnectionInfo, type ConnectionProfile, type SafeModeLevel } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests } from "@/stores/prefs";
import {
  guardExecution,
  nameReason,
  passwordSecret,
  SEND_QUERIES_TITLE,
  type GuardRequest,
} from "./guard";
import { SafetyHost } from "./SafetyHost";
import { changeSafeModeLevel } from "./setLevel";
import { abandonSafetyPrompts, requestSafetyPrompt, useSafetyPromptStore } from "./store";

const platform = vi.hoisted(() => ({ mac: undefined as boolean | undefined }));
vi.mock("@/lib/keys/combo", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/keys/combo")>();
  return {
    ...actual,
    get isMac() {
      return platform.mac ?? actual.isMac;
    },
  };
});

/** The prompt shows the connection's tag, whose custom colours come from a query. */
const render = (ui: ReactElement) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactNode) => <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
  const result = rtlRender(wrap(ui));
  return { ...result, rerender: (next: ReactElement) => result.rerender(wrap(next)) };
};

// The mock backend stores the DB password "secret" for this seeded profile.
const PROFILE_ID = "p-local-pg";

function info(patch: Partial<ConnectionInfo> = {}): ConnectionInfo {
  return {
    connectionId: "c1",
    profileId: PROFILE_ID,
    name: "Local Postgres",
    color: "blue",
    driver: "postgres",
    serverVersion: "PostgreSQL 17.6",
    currentDatabase: "tabler_dev",
    currentUser: "tabler",
    tunnel: null,
    readOnly: false,
    ...patch,
  };
}

function profile(
  safeMode: SafeModeLevel | null,
  options: Partial<ConnectionProfile["options"]> = {},
) {
  return {
    id: PROFILE_ID,
    name: "Local Postgres",
    driver: "postgres",
    options: {
      tag: "production",
      safeMode,
      timezone: null,
      connectTimeoutSecs: null,
      readOnly: false,
      startupSql: null,
      defaultRowLimit: null,
      sqliteForeignKeys: true,
      ...options,
    },
  } as ConnectionProfile;
}

let hasPassword = true;
function setup(level: SafeModeLevel | null, patch: Partial<ConnectionInfo> = {}) {
  vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile(level));
  useConnectionsStore.getState().add(info(patch));
}

const query = (...statements: string[]): GuardRequest => ({ kind: "query", statements });

async function expectUnverifiedSafeMode<T>(run: () => Promise<T>): Promise<T> {
  const error = vi.spyOn(toast, "error");
  const previous = error.mock.calls.length;
  const attempt = run();
  try {
    await waitFor(() =>
      expect(error.mock.calls.slice(previous)).toContainEqual([
        "Could not verify Safe Mode",
        expect.objectContaining({
          description: expect.stringMatching(/retry|try again|reopen|reconnect/i),
        }),
      ]),
    );
    expect(useSafetyPromptStore.getState().queue).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    return await attempt;
  } finally {
    act(() => abandonSafetyPrompts());
    await attempt;
  }
}

beforeEach(() => {
  hasPassword = true;
  useLockStore.setState({ enabled: false, status: "unlocked", reason: null, lockCount: 0 });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  useSafetyPromptStore.setState({ queue: [] });
  vi.spyOn(ipc.profiles, "secretStatus").mockImplementation(async () => ({
    hasPassword,
    hasSshPassword: false,
    hasSshPassphrase: false,
  }));
});
afterEach(() => {
  platform.mac = undefined;
  resetPrefsForTests();
  useLockStore.setState({ enabled: false, status: "unlocked", reason: null, lockCount: 0 });
  vi.restoreAllMocks();
});

describe("guardExecution", () => {
  it("refuses writes during an encoding change only on the connection being changed", async () => {
    setup("silent");
    useConnectionsStore.getState().add(info({ connectionId: "c2" }));
    let finishEncoding!: (value: ConnectionInfo) => void;
    const pending = new Promise<ConnectionInfo>((resolve) => (finishEncoding = resolve));
    const setEncoding = vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(pending);
    const change = applyEncoding(new QueryClient(), "c1", "latin1");
    try {
      expect(setEncoding).toHaveBeenCalledExactlyOnceWith("c1", "latin1");
      await expect(guardExecution("c1", query("DELETE FROM t"))).resolves.toBe(false);
      await expect(guardExecution("c2", query("DELETE FROM t"))).resolves.toBe(true);
      expect(useSafetyPromptStore.getState().queue).toEqual([]);
    } finally {
      finishEncoding(info({ readOnly: true }));
      await change;
    }
    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(true);
  });

  it("declines only the matching Safe Mode approvals when encoding starts changing", async () => {
    render(<SafetyHost />);
    setup("alert");
    useConnectionsStore.getState().add(info({ connectionId: "c2" }));
    let finishEncoding!: (value: ConnectionInfo) => void;
    const pending = new Promise<ConnectionInfo>((resolve) => (finishEncoding = resolve));
    vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(pending);
    const first = guardExecution("c1", query("DELETE FROM current_account"));
    await screen.findByRole("alertdialog");
    const next = guardExecution("c2", query("DELETE FROM other_account"));
    await waitFor(() => expect(useSafetyPromptStore.getState().queue).toHaveLength(2));
    let change!: Promise<boolean>;
    act(() => {
      change = applyEncoding(new QueryClient(), "c1", "latin1");
    });
    try {
      expect(useSafetyPromptStore.getState().queue.map((prompt) => prompt.statements)).toEqual([
        ["DELETE FROM other_account"],
      ]);
      await expect(first).resolves.toBe(false);
      const nextPrompt = await screen.findByRole("alertdialog");
      fireEvent.click(within(nextPrompt).getByRole("button", { name: "Send" }));
      await expect(next).resolves.toBe(true);
    } finally {
      act(() => abandonSafetyPrompts());
      await act(async () => {
        finishEncoding(info({ readOnly: true }));
        await change;
      });
    }
  });

  it("keeps an approval open if staged rows prevent the encoding change from starting", async () => {
    render(<SafetyHost />);
    setup("alert");
    const tab = useTabsStore.getState().openTable("c1", { schema: "public", name: "items" });
    useTableTabsStore.getState().ensure(tab);
    useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "new", []) });
    const setEncoding = vi.spyOn(ipc.connections, "setEncoding");
    const approval = guardExecution("c1", { kind: "commit", statements: ["INSERT INTO items"] });

    try {
      const prompt = await screen.findByRole("alertdialog");
      await act(async () =>
        expect(applyEncoding(new QueryClient(), "c1", "latin1")).resolves.toBe(false),
      );
      expect(setEncoding).not.toHaveBeenCalled();
      expect(prompt).toBeInTheDocument();
      fireEvent.click(within(prompt).getByRole("button", { name: "Commit" }));
      await expect(approval).resolves.toBe(true);
    } finally {
      act(() => {
        abandonSafetyPrompts();
        useTabsStore.getState().forceClose([tab]);
      });
    }
  });

  it("lets everything through in Silent Mode and for profiles without a level", async () => {
    render(<SafetyHost />);
    setup("silent");
    await expect(guardExecution("c1", query("DROP TABLE users"))).resolves.toBe(true);
    setup(null);
    await expect(guardExecution("c1", { kind: "commit", statements: ["x"] })).resolves.toBe(true);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("blocks a draft from running when a live connection's profile cannot be loaded", async () => {
    render(<SafetyHost />);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(ipc.profiles, "get").mockRejectedValue(new Error("app database: locked"));
    const connection = info({
      connectionId: "c9",
      profileId: "p-never-loaded",
      driver: "sqlite",
      currentDatabase: "main",
    });
    useConnectionsStore.getState().add(connection);
    const tabId = useTabsStore.getState().newQuery(connection.connectionId);
    seedEditor(tabId, "");
    const sql = "SELECT 42 AS unsaved_draft;";
    applyToEditor(tabId, () => ({ changes: { from: 0, insert: sql } }));
    const run = vi.spyOn(ipc.query, "run");
    try {
      await expectUnverifiedSafeMode(() => runQuery(tabId));
      expect(run).not.toHaveBeenCalled();
      expect(getEditorState(tabId)?.doc.toString()).toBe(sql);
      expect(useTabsStore.getState().tabs.find(({ id }) => id === tabId)).toMatchObject({
        kind: "query",
        dirty: true,
      });
      expect(useConnectionsStore.getState().byId[connection.connectionId]?.info).toEqual(
        connection,
      );
    } finally {
      useTabsStore.getState().forceClose([tabId]);
      dropEditor(tabId);
    }
  });

  it.each(["silent", "safeNonSelect"] as const)(
    "blocks queries after loading %s when the saved profile becomes unavailable",
    async (level) => {
      render(<SafetyHost />);
      setup(level);
      await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(true);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(ipc.profiles.get).mockRejectedValue(new Error("not found: profile"));

      await expect(
        expectUnverifiedSafeMode(() => guardExecution("c1", query("SELECT 2"))),
      ).resolves.toBe(false);
      await expect(
        expectUnverifiedSafeMode(() =>
          guardExecution("c1", query("UPDATE fixture SET marker = 8")),
        ),
      ).resolves.toBe(false);

      vi.mocked(ipc.profiles.get).mockResolvedValue(profile(level));
      await expect(guardExecution("c1", query("SELECT 3"))).resolves.toBe(true);
    },
  );

  it.each(["password", "passcode"] as const)(
    "keeps a missing profile from falling back to name after it asked for its %s",
    async (credential) => {
      const driver = credential === "password" ? "postgres" : "d1";
      const saved: ConnectionProfile = { ...profile("safe"), driver };
      const load = vi.spyOn(ipc.profiles, "get").mockResolvedValue(saved);
      vi.spyOn(ipc.security, "passcodeStatus").mockResolvedValue({
        enabled: true,
        biometrics: false,
      });
      useConnectionsStore.getState().add(info({ driver }));
      render(<SafetyHost />);
      const request = {
        kind: "operation",
        label: "Inspect protected connection",
        write: false,
      } as const;
      const first = guardExecution("c1", request);
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByLabelText(new RegExp(credential, "i"))).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await expect(first).resolves.toBe(false);

      vi.spyOn(console, "warn").mockImplementation(() => {});
      load.mockRejectedValue(new Error("not found: profile"));
      const verify = vi.spyOn(ipc.safety, "verifyPassword");
      await expect(expectUnverifiedSafeMode(() => guardExecution("c1", request))).resolves.toBe(
        false,
      );
      expect(verify).not.toHaveBeenCalled();
    },
  );

  it.each(["keychain", "passcode"] as const)(
    "blocks a guarded request when %s status is unavailable",
    async (verifier) => {
      const driver = verifier === "keychain" ? "postgres" : "d1";
      vi.spyOn(ipc.profiles, "get").mockResolvedValue({ ...profile("safe"), driver });
      const failure = new Error("Could not read the credential status");
      if (verifier === "keychain") vi.mocked(ipc.profiles.secretStatus).mockRejectedValue(failure);
      else vi.spyOn(ipc.security, "passcodeStatus").mockRejectedValue(failure);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      useConnectionsStore.getState().add(info({ driver }));
      render(<SafetyHost />);
      const verify = vi.spyOn(ipc.safety, "verifyPassword");
      const request = {
        kind: "operation",
        label: "Inspect protected connection",
        write: false,
      } as const;
      await expect(expectUnverifiedSafeMode(() => guardExecution("c1", request))).resolves.toBe(
        false,
      );
      expect(verify).not.toHaveBeenCalled();
    },
  );

  it("does not guard a connection that is not open", async () => {
    const get = vi.spyOn(ipc.profiles, "get");
    await expect(guardExecution("nope", query("DELETE FROM t"))).resolves.toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("does not queue confirmation when cancellation arrives while the profile loads", async () => {
    render(<SafetyHost />);
    setup("alert");
    let loaded!: (value: ConnectionProfile) => void;
    const get = vi
      .spyOn(ipc.profiles, "get")
      .mockReturnValueOnce(new Promise((resolve) => (loaded = resolve)));
    const controller = new AbortController();

    const allowed = guardExecution(
      "c1",
      { kind: "operation", label: "Restore database", write: true },
      controller.signal,
    );
    expect(get).toHaveBeenCalledWith(PROFILE_ID);
    controller.abort();
    await act(async () => loaded(profile("alert")));

    expect(useSafetyPromptStore.getState().queue).toEqual([]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await expect(allowed).resolves.toBe(false);
  });

  it("declines a request if its target changes while checking Silent Mode", async () => {
    setup("silent");
    let loaded!: (value: ConnectionProfile) => void;
    vi.spyOn(ipc.profiles, "get").mockReturnValueOnce(new Promise((resolve) => (loaded = resolve)));

    const allowed = guardExecution("c1", query("UPDATE users SET name = 'sample'"));
    useConnectionsStore.getState().setInfo(info({ currentDatabase: "analytics" }));
    loaded(profile("silent"));

    await expect(allowed).resolves.toBe(false);
    expect(useSafetyPromptStore.getState().queue).toEqual([]);
  });

  it("declines a Silent Mode check held across a lock and rejects new checks while locked", async () => {
    setup("silent");
    useLockStore.setState({ enabled: true });
    let finishProfile!: (result: ConnectionProfile) => void;
    const get = vi
      .mocked(ipc.profiles.get)
      .mockReturnValueOnce(new Promise((resolve) => (finishProfile = resolve)));
    const checking = guardExecution("c1", query("SELECT 1"));
    expect(get).toHaveBeenCalledOnce();
    lockNow("system");
    const locked = guardExecution("c1", query("SELECT 2"));
    useLockStore.setState({ status: "unlocked", reason: null });
    finishProfile(profile("silent"));

    await expect(Promise.all([checking, locked])).resolves.toEqual([false, false]);
    expect(get).toHaveBeenCalledOnce();
    await expect(guardExecution("c1", query("SELECT 3"))).resolves.toBe(true);
  });

  it("waits for an in-place database switch before accepting any new request", async () => {
    setup("silent");
    let finish!: (value: ConnectionInfo) => void;
    const switchSession = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const switching = switchDatabase(new QueryClient(), "c1", "analytics");
    try {
      await waitFor(() => expect(switchSession).toHaveBeenCalledWith("c1", "analytics"));
      expect(useConnectionsStore.getState().byId.c1?.info.currentDatabase).toBe("tabler_dev");
      await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(false);
    } finally {
      finish(info({ currentDatabase: "analytics" }));
      await switching;
    }
    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(true);
  });

  it("declines new work while a connection is disconnecting", async () => {
    setup("silent");
    useConnectionsStore.setState({ disconnecting: ["c1"] });

    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(false);
    expect(ipc.profiles.get).not.toHaveBeenCalled();
    expect(useSafetyPromptStore.getState().queue).toEqual([]);
  });

  it.each(["the database changes", "disconnect starts"] as const)(
    "cancels pending approvals when %s and advances to another connection",
    async (change) => {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let finishOld!: (result: nativePrompt.NativePromptResult) => void;
      let finishNext!: (result: nativePrompt.NativePromptResult) => void;
      const show = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)))
        .mockReturnValueOnce(new Promise((resolve) => (finishNext = resolve)));
      render(<SafetyHost />);
      setup("alert");
      useConnectionsStore.getState().add(info({ connectionId: "c2", currentDatabase: "fixtures" }));

      const first = guardExecution("c1", query("SELECT 'old database'"));
      await waitFor(() => expect(show).toHaveBeenCalledOnce());
      const queued = guardExecution("c1", query("SELECT 'also old'"));
      const next = guardExecution("c2", query("SELECT 'separate workspace'"));
      await waitFor(() => expect(useSafetyPromptStore.getState().queue).toHaveLength(3));

      act(() => {
        if (change === "disconnect starts") useConnectionsStore.setState({ disconnecting: ["c1"] });
        else useConnectionsStore.getState().setInfo(info({ currentDatabase: "analytics" }));
      });
      expect(useSafetyPromptStore.getState().queue.map((prompt) => prompt.statements)).toEqual([
        ["SELECT 'separate workspace'"],
      ]);
      await expect(Promise.all([first, queued])).resolves.toEqual([false, false]);
      await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
      expect(show.mock.calls[0]?.[1]?.aborted).toBe(true);

      const send = { buttonId: "confirm", values: {} };
      await act(async () => finishOld(send));
      expect(useSafetyPromptStore.getState().queue).toHaveLength(1);
      await act(async () => finishNext(send));
      await expect(next).resolves.toBe(true);
    },
  );

  it.each(["alert", "safe"] as const)(
    "declines the aborted %s confirmation even when its native result arrives late",
    async (level) => {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let finishFirst!: (result: nativePrompt.NativePromptResult) => void;
      let finishNext!: (result: nativePrompt.NativePromptResult) => void;
      const firstResult = new Promise<nativePrompt.NativePromptResult>((resolve) => {
        finishFirst = resolve;
      });
      const nextResult = new Promise<nativePrompt.NativePromptResult>((resolve) => {
        finishNext = resolve;
      });
      const show = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockReturnValueOnce(firstResult)
        .mockImplementationOnce((_, __, handlers) => {
          handlers?.onSession?.({ update: vi.fn(), complete: finishNext });
          return nextResult;
        });
      const verify = vi.spyOn(ipc.safety, "verifyPassword").mockResolvedValue(true);
      render(<SafetyHost />);
      setup(level);
      const current = new AbortController();
      const queued = new AbortController();
      const first = guardExecution("c1", query("SELECT 'first'"), current.signal);
      await waitFor(() => expect(show).toHaveBeenCalledOnce());
      const skipped = guardExecution("c1", query("SELECT 'skipped'"), queued.signal);
      const next = guardExecution("c1", query("SELECT 'next'"));
      await waitFor(() => expect(useSafetyPromptStore.getState().queue).toHaveLength(3));

      act(() => queued.abort());
      expect(useSafetyPromptStore.getState().queue).toHaveLength(2);
      await expect(skipped).resolves.toBe(false);
      act(() => current.abort());
      await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
      expect(show.mock.calls[0]?.[1]?.aborted).toBe(true);
      expect(show.mock.calls[1]?.[0].message).toContain("SELECT 'next'");
      await expect(first).resolves.toBe(false);

      const confirm = { buttonId: "confirm", values: { secret: "test" } };
      await act(async () => {
        show.mock.calls[0]?.[2]?.onAction?.(confirm.buttonId, confirm.values);
        finishFirst(confirm);
      });
      expect(verify).not.toHaveBeenCalled();
      expect(useSafetyPromptStore.getState().queue.map((prompt) => prompt.statements)).toEqual([
        ["SELECT 'next'"],
      ]);
      await act(async () => {
        if (level === "safe") show.mock.calls[1]?.[2]?.onAction?.(confirm.buttonId, confirm.values);
        else finishNext(confirm);
      });
      await expect(next).resolves.toBe(true);
    },
  );

  it("Alert Mode 1 asks before every query; Send goes ahead", async () => {
    render(<SafetyHost />);
    setup("alert");
    const asked = guardExecution("c1", query("SELECT 1", "SELECT 2"));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Do you want to send these queries to the server?",
    });
    expect(dialog).toHaveTextContent("Local Postgres");
    expect(dialog).toHaveTextContent("production");
    expect(dialog).toHaveTextContent("Alert Mode 1");
    const list = within(dialog).getByRole("list", { name: "Queries" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["SELECT 1", "SELECT 2"]);
    const send = within(dialog).getByRole("button", { name: "Send" });
    expect(send).toHaveFocus();
    fireEvent.click(send);
    await expect(asked).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("a fresh Escape cancels and a fresh ↩ confirms the alert", async () => {
    render(<SafetyHost />);
    setup("alert");
    const first = guardExecution("c1", query("SELECT 1"));
    fireEvent.keyDown(await screen.findByRole("alertdialog"), { key: "Escape" });
    await expect(first).resolves.toBe(false);

    const second = guardExecution("c1", query("SELECT 1"));
    const list = await screen.findByRole("list", { name: "Queries" });
    // Reopening immediately after Escape must not cancel the new confirmation.
    fireEvent.keyDown(list, { key: "Escape", repeat: true });
    // The held ↩ / ⌘↩ that ran the query does not confirm it.
    fireEvent.keyDown(list, { key: "Enter", repeat: true });
    fireEvent.keyDown(list, { key: "Enter", metaKey: true });
    expect(useSafetyPromptStore.getState().queue).toHaveLength(1);
    fireEvent.keyDown(list, { key: "Enter" });
    await expect(second).resolves.toBe(true);
  });

  it.each(["fallback", "native"])(
    "restores SQL editor focus after a queued %s prompt following fallback is cancelled",
    async (secondTransport) => {
      setup("alert");
      useConnectionsStore.getState().setActive("c1");
      const tabId = useTabsStore.getState().newQuery("c1");
      render(
        <>
          <div data-testid="editor" />
          <SafetyHost />
        </>,
      );
      const editor = new EditorView({
        doc: "SELECT 1",
        selection: { anchor: 7, head: 8 },
        parent: screen.getByTestId("editor"),
      });
      const unregister = registerView(tabId, editor);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      const failNative = async () => {
        editor.contentDOM.blur();
        throw new Error("Native prompt unavailable");
      };
      let finishNative!: (result: nativePrompt.NativePromptResult | null) => void;
      const openNative = vi.spyOn(nativePrompt, "openNativePrompt");
      openNative
        .mockImplementationOnce(failNative)
        .mockImplementationOnce(
          secondTransport === "fallback"
            ? failNative
            : () => new Promise((resolve) => (finishNative = resolve)),
        );
      try {
        editor.focus();
        expect(editor.contentDOM).toHaveFocus();

        const first = guardExecution("c1", query("SELECT 'first'"));
        const second = guardExecution("c1", query("SELECT 'second'"));
        const dialog = await screen.findByRole("alertdialog");
        await waitFor(() => expect(useSafetyPromptStore.getState().queue).toHaveLength(2));
        expect(dialog).toHaveTextContent("SELECT 'first'");
        fireEvent.keyDown(dialog, { key: "Escape" });
        await expect(first).resolves.toBe(false);

        if (secondTransport === "fallback") {
          const next = await screen.findByRole("alertdialog");
          expect(next).toHaveTextContent("SELECT 'second'");
          const send = within(next).getByRole("button", { name: "Send" });
          await waitFor(() => expect(send).toHaveFocus());
          fireEvent.keyDown(send, { key: "Escape" });
        } else {
          await waitFor(() => expect(openNative).toHaveBeenCalledTimes(2));
          expect(screen.queryByRole("alertdialog")).toBeNull();
          expect(editor.contentDOM).not.toHaveFocus();
          await act(async () => finishNative({ buttonId: "cancel", values: {} }));
        }
        await expect(second).resolves.toBe(false);
        await waitFor(() => expect(editor.contentDOM).toHaveFocus());
        expect(editor.state.selection.main).toMatchObject({ anchor: 7, head: 8 });
      } finally {
        unregister();
        editor.destroy();
        useTabsStore.getState().forceClose([tabId]);
        dropEditor(tabId);
      }
    },
  );

  it("Alert Mode 2 skips reads and asks for writes; commits say Commit", async () => {
    render(<SafetyHost />);
    setup("alertNonSelect");
    await expect(
      guardExecution("c1", query("SELECT 1", "-- note\nEXPLAIN DELETE FROM t", "SHOW all")),
    ).resolves.toBe(true);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    const commit = guardExecution("c1", { kind: "commit", statements: ["SELECT 1"] });
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Alert Mode 2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await expect(commit).resolves.toBe(false);

    const run = guardExecution("c1", query("SELECT 1", "UPDATE t SET a = 1"));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await expect(run).resolves.toBe(true);
  });

  it("declines an open Alert approval when the stored policy now requires a password", async () => {
    render(<SafetyHost />);
    setup("alertNonSelect");
    const warning = vi.spyOn(toast, "error");
    const write = query("UPDATE t SET a = 1 WHERE id = 10");
    const oldApproval = guardExecution("c1", write);
    const alert = await screen.findByRole("alertdialog", { name: SEND_QUERIES_TITLE });

    vi.mocked(ipc.profiles.get).mockResolvedValue(profile("safeNonSelect"));
    fireEvent.click(within(alert).getByRole("button", { name: "Send" }));
    await expect(oldApproval).resolves.toBe(false);
    expect(warning).toHaveBeenCalledWith("Connection protection changed", expect.anything());

    const retry = guardExecution("c1", write);
    const safeMode = await screen.findByRole("alertdialog", { name: /Enter the password/ });
    expect(safeMode).toHaveTextContent("Safe Mode 2");
    fireEvent.click(within(safeMode).getByRole("button", { name: "Cancel" }));
    await expect(retry).resolves.toBe(false);
  });

  it("declines a previously correct password when its profile disappears during verification", async () => {
    render(<SafetyHost />);
    setup("safe");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let finishVerification!: (valid: boolean) => void;
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockReturnValueOnce(new Promise<boolean>((resolve) => (finishVerification = resolve)));
    const pending = guardExecution("c1", query("SELECT 1"));
    try {
      const dialog = await screen.findByRole("alertdialog", { name: /Enter the password/ });
      fireEvent.change(within(dialog).getByLabelText("Password"), { target: { value: "secret" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
      await waitFor(() => expect(verify).toHaveBeenCalledExactlyOnceWith(PROFILE_ID, "secret"));
      vi.mocked(ipc.profiles.get).mockRejectedValue(new Error("not found: profile"));

      await expect(
        expectUnverifiedSafeMode(async () => {
          await act(async () => finishVerification(true));
          return pending;
        }),
      ).resolves.toBe(false);
    } finally {
      finishVerification(false);
      act(() => abandonSafetyPrompts());
      await pending;
    }
  });

  it("keeps an approval for a read when Safe Mode 2 replaces Alert Mode 1", async () => {
    render(<SafetyHost />);
    setup("alert");
    const read = guardExecution("c1", query("SELECT a FROM t"));
    const alert = await screen.findByRole("alertdialog", { name: SEND_QUERIES_TITLE });

    vi.mocked(ipc.profiles.get).mockResolvedValue(profile("safeNonSelect"));
    fireEvent.click(within(alert).getByRole("button", { name: "Send" }));
    await expect(read).resolves.toBe(true);
  });

  it("titles an operation with its label and confirms with Continue", async () => {
    render(<SafetyHost />);
    setup("alertNonSelect");
    await expect(
      guardExecution("c1", { kind: "operation", label: "Back up tabler_dev", write: false }),
    ).resolves.toBe(true);
    const restore = guardExecution("c1", {
      kind: "operation",
      label: "Restore tabler_dev from backup.dump",
      write: true,
    });
    const dialog = await screen.findByRole("alertdialog", {
      name: "Restore tabler_dev from backup.dump",
    });
    expect(within(dialog).queryByRole("list")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    await expect(restore).resolves.toBe(true);
  });

  it("lists at most 50 statements", async () => {
    render(<SafetyHost />);
    setup("alert");
    const statements = Array.from({ length: 53 }, (_, i) => `INSERT INTO t VALUES (${i})`);
    const asked = guardExecution("c1", { kind: "commit", statements });
    const list = await screen.findByRole("list", { name: "Queries" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(51);
    expect(items.at(-1)).toHaveTextContent("+3 more");
    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    await expect(asked).resolves.toBe(true);
  });

  it("refuses writes on a read-only connection without asking", async () => {
    const error = vi.spyOn(toast, "error");
    render(<SafetyHost />);
    setup("alert", { readOnly: true });
    await expect(guardExecution("c1", query("DELETE FROM t"))).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith("This connection is read-only", expect.anything());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Reads still follow the level.
    const read = guardExecution("c1", query("SELECT 1"));
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await expect(read).resolves.toBe(true);
  });

  it("Safe Mode 1 asks for the password; a wrong one can be retried", async () => {
    const user = userEvent.setup();
    render(<SafetyHost />);
    setup("safe");
    const asked = guardExecution("c1", query("SELECT 1"));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Enter the password of Local Postgres : tabler_dev to continue",
    });
    expect(dialog).toHaveTextContent("Safe Mode 1");
    const field = within(dialog).getByLabelText("Password");
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("type", "password");
    await user.type(field, "nope{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Wrong password");
    expect(field).toHaveAttribute("aria-invalid", "true");

    await user.clear(field);
    await user.type(field, "secret");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Send" }));
    await expect(asked).resolves.toBe(true);
  });

  it.each([true, false])(
    "keeps the replacement password pending after a stale inline verification (accepted: %s)",
    async (firstAccepted) => {
      let complete!: (accepted: boolean) => void;
      const verify = vi
        .spyOn(ipc.safety, "verifyPassword")
        .mockReturnValueOnce(new Promise((resolve) => (complete = resolve)))
        .mockResolvedValueOnce(true);
      render(<SafetyHost />);
      setup("safe");
      const allowed = guardExecution("c1", query("SELECT 1"));
      try {
        const dialog = await screen.findByRole("alertdialog");
        const password = within(dialog).getByLabelText("Password");
        const send = within(dialog).getByRole("button", { name: "Send" });
        fireEvent.change(password, { target: { value: "original-fixture" } });
        fireEvent.click(send);
        expect(send).toBeDisabled();
        fireEvent.change(password, { target: { value: "replacement-fixture" } });
        await act(async () => complete(firstAccepted));

        expect(useSafetyPromptStore.getState().queue).toHaveLength(1);
        expect(password).toHaveValue("replacement-fixture");
        expect(within(dialog).queryByRole("alert")).toBeNull();
        expect(send).toBeEnabled();
        fireEvent.click(send);
        await expect(allowed).resolves.toBe(true);
        expect(verify).toHaveBeenNthCalledWith(2, PROFILE_ID, "replacement-fixture");
      } finally {
        act(() => abandonSafetyPrompts());
      }
    },
  );

  it("requires a new native confirmation when the password changes during verification", async () => {
    let complete!: (accepted: boolean) => void;
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockReturnValueOnce(new Promise((resolve) => (complete = resolve)))
      .mockResolvedValueOnce(true);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          handlers?.onSession?.({ update: (next) => (spec = next), complete: resolve });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<SafetyHost />);
    setup("safe");
    const allowed = guardExecution("c1", query("SELECT 1"));
    try {
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const handlers = open.mock.calls[0]![2]!;
      act(() => handlers.onAction?.("confirm", { secret: "original-fixture" }));
      expect(spec.buttons.find((button) => button.id === "confirm")?.disabled).toBe(true);
      act(() => handlers.onValuesChange?.({ secret: "replacement-fixture" }));
      await act(async () => complete(true));

      expect(useSafetyPromptStore.getState().queue).toHaveLength(1);
      expect(spec.buttons.find((button) => button.id === "confirm")?.disabled).toBe(false);
      act(() => handlers.onAction?.("confirm", { secret: "replacement-fixture" }));
      await expect(allowed).resolves.toBe(true);
      expect(verify).toHaveBeenNthCalledWith(2, PROFILE_ID, "replacement-fixture");
    } finally {
      act(() => abandonSafetyPrompts());
    }
  });

  it.each([false, true])(
    "holds a verified Safe Mode action until native close completes (cancelled: %s)",
    async (cancelled) => {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      vi.spyOn(ipc.safety, "verifyPassword").mockResolvedValue(true);
      let finishClose!: (result: nativePrompt.NativePromptResult) => void;
      const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
      const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementationOnce(
        (_, __, handlers) =>
          new Promise((resolve) => {
            finishClose = resolve;
            handlers?.onSession?.({ update: vi.fn(), complete });
          }),
      );
      render(<SafetyHost />);
      setup("safe");
      const cancel = new AbortController();
      const settled = vi.fn();
      const allowed = guardExecution("c1", query("SELECT 1"), cancel.signal).then((answer) => {
        settled(answer);
        return answer;
      });
      const result = { buttonId: "confirm", values: {} };
      try {
        await waitFor(() => expect(open).toHaveBeenCalledOnce());
        await act(async () =>
          open.mock.calls[0]?.[2]?.onAction?.("confirm", { secret: "fixture-password" }),
        );
        expect(complete).toHaveBeenCalledExactlyOnceWith(result);
        expect(open.mock.calls[0]?.[1]?.aborted).toBe(false);
        expect(settled).not.toHaveBeenCalled();
        expect(useSafetyPromptStore.getState().queue).toHaveLength(1);

        if (cancelled) {
          act(() => cancel.abort());
          await expect(allowed).resolves.toBe(false);
        }
        await act(async () => finishClose(result));
        await expect(allowed).resolves.toBe(!cancelled);
      } finally {
        act(() => abandonSafetyPrompts());
      }
    },
  );

  it("declines a native password answer before the owner has checked the credential", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockResolvedValue({ buttonId: "confirm", values: {} });
    const verify = vi.spyOn(ipc.safety, "verifyPassword");
    render(<SafetyHost />);
    setup("safe");

    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(false);
    expect(open).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
  });

  it("asks for the current confirmation method when it changes during native close", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const verify = vi.spyOn(ipc.safety, "verifyPassword").mockResolvedValue(true);
    const closing: Array<{
      finish: (result: nativePrompt.NativePromptResult | null) => void;
      complete: (result: nativePrompt.NativePromptResult) => void;
    }> = [];
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal, handlers) =>
        new Promise((resolve) => {
          const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
          closing.push({ finish: resolve, complete });
          handlers?.onSession?.({ update: vi.fn(), complete });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<SafetyHost />);
    setup("safeNonSelect");
    const request: GuardRequest = { kind: "operation", label: "Apply staged fixture", write: true };
    const oldApproval = guardExecution("c1", request);
    const warning = vi.spyOn(toast, "error");
    const confirmed = { buttonId: "confirm", values: {} };
    try {
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const [oldSpec, , oldHandlers] = open.mock.calls[0]!;
      expect(oldSpec.fields?.[0]?.label).toBe("Password");
      await act(async () => oldHandlers?.onAction?.("confirm", { secret: "fixture-password" }));
      expect(closing[0]?.complete).toHaveBeenCalledExactlyOnceWith(confirmed);

      vi.mocked(ipc.profiles.get).mockResolvedValue(
        profile("safeNonSelect", { passwordMode: "none" }),
      );
      await act(async () => closing[0]?.finish(confirmed));
      await expect(oldApproval).resolves.toBe(false);
      expect(warning).toHaveBeenCalledWith("Connection protection changed", expect.anything());

      const retry = guardExecution("c1", request);
      await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
      const [newSpec, , newHandlers] = open.mock.calls[1]!;
      expect(newSpec.fields?.[0]?.label).toBe("Connection name");
      await act(async () => newHandlers?.onAction?.("confirm", { secret: "Local Postgres" }));
      expect(closing[1]?.complete).toHaveBeenCalledExactlyOnceWith(confirmed);
      await act(async () => closing[1]?.finish(confirmed));
      await expect(retry).resolves.toBe(true);
      expect(verify).toHaveBeenCalledExactlyOnceWith(PROFILE_ID, "fixture-password");
    } finally {
      act(() => abandonSafetyPrompts());
    }
  });

  it.each([
    ["Safe Mode 1", "safe", "Verify before every query", "SELECT marker FROM fixture"],
    [
      "Safe Mode 2",
      "safeNonSelect",
      "Verify before queries that change data",
      "UPDATE fixture SET marker = 8 WHERE id = 1",
    ],
  ] as const)(
    "%s uses the connection name on Windows even when a Touch ID preference is saved",
    async (mode, level, summary, sql) => {
      platform.mac = false;
      resetPrefsForTests({ ...DEFAULT_PREFS, safeModeTouchId: true });
      setup(level, { driver: "sqlite", name: "QA SQLite", currentDatabase: "main" });
      vi.mocked(ipc.profiles.get).mockResolvedValue({
        ...profile(level, { passwordMode: "none" }),
        driver: "sqlite",
        name: "QA SQLite",
      });
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      const authenticate = vi.spyOn(ipc.security, "authenticate");
      const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (_spec, signal, handlers) =>
          new Promise((resolve) => {
            handlers?.onSession?.({ update: vi.fn(), complete: resolve });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      render(<SafetyHost />);
      const allowed = guardExecution("c1", query(sql));
      try {
        await waitFor(() => expect(open).toHaveBeenCalledOnce());
        const [spec, , handlers] = open.mock.calls[0]!;
        expect(spec.title).toBe("Type the name of QA SQLite to continue");
        expect(spec.message).toContain(`${mode} · ${summary}`);
        expect(spec.fields).toEqual([
          expect.objectContaining({ label: "Connection name", type: "text" }),
        ]);
        expect(spec.buttons.map(({ label }) => label)).toEqual(["Cancel", "Send"]);
        await act(async () => handlers?.onAction?.("confirm", { secret: "QA SQLite" }));
        await expect(allowed).resolves.toBe(true);
        expect(authenticate).not.toHaveBeenCalled();
        expect(getPrefs().safeModeTouchId).toBe(true);
      } finally {
        act(() => abandonSafetyPrompts());
      }
    },
  );

  it("names the connection name field when Mac authentication is unavailable", async () => {
    platform.mac = true;
    resetPrefsForTests({ ...DEFAULT_PREFS, safeModeTouchId: true });
    setup("safeNonSelect", { driver: "sqlite", name: "QA SQLite", currentDatabase: "main" });
    vi.mocked(ipc.profiles.get).mockResolvedValue({
      ...profile("safeNonSelect", { passwordMode: "none" }),
      driver: "sqlite",
      name: "QA SQLite",
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    vi.spyOn(ipc.security, "authenticate").mockRejectedValue({
      code: "UNSUPPORTED",
      message: "Local authentication is unavailable",
    });
    render(<SafetyHost />);
    const allowed = guardExecution("c1", query("UPDATE fixture SET marker = 8 WHERE id = 1"));
    try {
      const dialog = within(await screen.findByRole("alertdialog"));
      expect(await dialog.findByRole("alert")).toHaveTextContent(
        "Touch ID is not available. Type the connection name.",
      );
      fireEvent.change(dialog.getByLabelText("Connection name"), {
        target: { value: "QA SQLite" },
      });
      await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Send" })));
      await expect(allowed).resolves.toBe(true);
    } finally {
      act(() => abandonSafetyPrompts());
    }
  });

  it("keeps one native password prompt open for a wrong password and Cancel during retry", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let verifyLater!: (ok: boolean) => void;
    const verifying = new Promise<boolean>((resolve) => (verifyLater = resolve));
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(verifying);
    let latestSpec!: nativePrompt.NativePromptSpec;
    let press!: (buttonId: string, secret?: string) => void;
    let closed = false;
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, signal, handlers) =>
        new Promise((resolve) => {
          latestSpec = spec;
          handlers?.onSession?.({ update: (update) => (latestSpec = update) });
          press = (buttonId, secret = "") => {
            const button = latestSpec.buttons.find(({ id }) => id === buttonId);
            if (!button || button.disabled || closed) return;
            const values = { secret };
            if (button.stayOpen) handlers?.onAction?.(buttonId, values);
            else {
              closed = true;
              resolve({ buttonId, values });
            }
          };
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<SafetyHost />);
    setup("safe");
    const allowed = guardExecution("c1", query("SELECT 1"));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());

    await act(async () => press("confirm", "wrong"));
    expect(verify).toHaveBeenCalledExactlyOnceWith(PROFILE_ID, "wrong");
    expect(closed).toBe(false);
    expect(open).toHaveBeenCalledOnce();
    expect(latestSpec.message).toContain("Wrong password. Try again.");

    act(() => {
      press("confirm", "retry");
      press("confirm", "retry");
    });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(latestSpec.buttons.find(({ id }) => id === "confirm")).toMatchObject({ disabled: true });
    await act(async () => press("cancel"));
    await expect(allowed).resolves.toBe(false);
    await act(async () => verifyLater(true));
    expect(useSafetyPromptStore.getState().queue).toEqual([]);
  });

  it("declines active and queued Safe Mode prompts on lock, including a late correct password", async () => {
    setup("safe");
    useLockStore.setState({ enabled: true });
    let verifyLater!: (accepted: boolean) => void;
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockReturnValueOnce(new Promise((resolve) => (verifyLater = resolve)))
      .mockResolvedValue(true);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_, signal, handlers) =>
        new Promise((resolve) => {
          handlers?.onSession?.({ update: vi.fn(), complete: resolve });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<SafetyHost />);
    const active = guardExecution("c1", query("SELECT 'old'"));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const target = useSafetyPromptStore.getState().queue[0]!.target;
    const consent = {
      kind: "alert" as const,
      target,
      title: "Pending confirmation",
      description: null,
      confirmLabel: "Continue",
      statements: [],
    };
    const first = open.mock.calls[0]!;
    const confirm = (index: number) =>
      act(() => open.mock.calls[index]?.[2]?.onAction?.("confirm", { secret: "fixture-password" }));
    try {
      confirm(0);
      expect(verify).toHaveBeenCalledOnce();
      let queued!: Promise<boolean>;
      act(() => {
        queued = requestSafetyPrompt(consent);
      });
      expect(useSafetyPromptStore.getState().queue).toHaveLength(2);

      act(() => {
        lockNow("system");
      });
      await act(async () => verifyLater(true));
      await expect(active).resolves.toBe(false);
      await expect(queued).resolves.toBe(false);
      expect(first[1]?.aborted).toBe(true);
      expect(useSafetyPromptStore.getState().queue).toEqual([]);
      await expect(requestSafetyPrompt(consent)).resolves.toBe(false);

      act(() => useLockStore.setState({ status: "unlocked", reason: null }));
      const next = guardExecution("c1", query("SELECT 'current'"));
      await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
      expect(open.mock.calls[1]?.[0].message).toContain("SELECT 'current'");
      confirm(1);
      await expect(next).resolves.toBe(true);
    } finally {
      act(() => abandonSafetyPrompts());
    }
  });

  it("Safe Mode 2 only asks for writes; Cancel declines", async () => {
    render(<SafetyHost />);
    setup("safeNonSelect");
    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(true);
    const asked = guardExecution("c1", query("TRUNCATE t"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await expect(asked).resolves.toBe(false);
  });

  it("asks for the connection's name when no password is stored", async () => {
    const user = userEvent.setup();
    hasPassword = false;
    const verify = vi.spyOn(ipc.safety, "verifyPassword");
    render(<SafetyHost />);
    setup("safe");
    const asked = guardExecution("c1", { kind: "commit", statements: ["DELETE FROM t"] });
    const dialog = await screen.findByRole("alertdialog", {
      name: "Type the name of Local Postgres to continue",
    });
    expect(dialog).toHaveTextContent("no saved password");
    const field = within(dialog).getByLabelText("Connection name");
    await user.type(field, "Local{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("not the name");
    await user.clear(field);
    await user.type(field, "Local Postgres{Enter}");
    await expect(asked).resolves.toBe(true);
    expect(verify).not.toHaveBeenCalled();
  });

  it("names the database in the alert, and a file database by its file name", async () => {
    render(<SafetyHost />);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue({
      ...profile("alert"),
      sqlitePath: "C:\\data\\shop.sqlite",
    } as ConnectionProfile);
    useConnectionsStore.getState().add(info({ currentDatabase: "main" }));
    const asked = guardExecution("c1", query("DELETE FROM t"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.querySelector("[data-slot=safety-connection]")).toHaveTextContent(
      "Local Postgres : main (shop.sqlite)",
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await expect(asked).resolves.toBe(false);
  });

  it("the typed-name prompt still compares the connection name alone", async () => {
    const user = userEvent.setup();
    hasPassword = false;
    render(<SafetyHost />);
    setup("safe");
    const asked = guardExecution("c1", query("DELETE FROM t"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.querySelector("[data-slot=safety-connection]")).toHaveTextContent(
      "Local Postgres : tabler_dev",
    );
    const field = within(dialog).getByLabelText("Connection name");
    expect(field).toHaveAttribute("placeholder", "Local Postgres");
    await user.type(field, "Local Postgres : tabler_dev{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("not the name");
    await user.clear(field);
    await user.type(field, "Local Postgres{Enter}");
    await expect(asked).resolves.toBe(true);
  });

  it("queues concurrent requests: one dialog at a time, in order", async () => {
    render(<SafetyHost />);
    setup("alert");
    const first = guardExecution("c1", query("SELECT 'first'"));
    const second = guardExecution("c1", query("SELECT 'second'"));
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(useSafetyPromptStore.getState().queue).toHaveLength(2));
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(dialog).toHaveTextContent("SELECT 'first'");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await expect(first).resolves.toBe(false);
    await waitFor(() =>
      expect(screen.getByRole("alertdialog")).toHaveTextContent("SELECT 'second'"),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await expect(second).resolves.toBe(true);
  });

  it("declines when no dialog host is mounted, and pending prompts when it unmounts", async () => {
    setup("alert");
    await expect(guardExecution("c1", query("SELECT 1"))).resolves.toBe(false);

    const { unmount } = render(<SafetyHost />);
    const pending = guardExecution("c1", query("SELECT 1"));
    await screen.findByRole("alertdialog");
    act(() => unmount());
    await expect(pending).resolves.toBe(false);
  });
});

describe("Safe Mode on a connection whose secret is a token", () => {
  const tokenProfile = (patch: Partial<ConnectionProfile> = {}) =>
    ({ ...profile("safe"), name: "Edge D1", driver: "d1", ...patch }) as ConnectionProfile;
  const passcode = (enabled: boolean) =>
    vi.spyOn(ipc.security, "passcodeStatus").mockResolvedValue({ enabled, biometrics: false });

  it("asks for the app passcode when one is set, else the name; core profiles as before", async () => {
    passcode(true);
    await expect(passwordSecret(tokenProfile())).resolves.toBe("passcode");
    // A command's output on a driver beyond the core three: the same.
    const iam = tokenProfile({ driver: "clickhouse" });
    iam.options = { ...iam.options, passwordMode: "command" };
    await expect(passwordSecret(iam)).resolves.toBe("passcode");
    await expect(
      passwordSecret({ ...iam, options: { ...iam.options, passwordMode: null } }),
    ).resolves.toBe("password");
    // Core profiles never ask for the passcode, a command's included.
    await expect(passwordSecret(profile("safe"))).resolves.toBe("password");
    hasPassword = false;
    await expect(passwordSecret(profile("safe", { passwordMode: "command" }))).resolves.toBe(
      "name",
    );
    passcode(false);
    await expect(passwordSecret(tokenProfile())).resolves.toBe("name");
    expect(nameReason("name", tokenProfile())).toContain("signs in with a token");
    expect(nameReason("name", profile("safe"))).toContain("no saved password");
    expect(nameReason("passcode", tokenProfile())).toBeNull();
  });

  it("checks the passcode through the backend; a wrong one can be retried", async () => {
    const user = userEvent.setup();
    passcode(true);
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    render(<SafetyHost />);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(tokenProfile());
    useConnectionsStore.getState().add(info({ name: "Edge D1", driver: "d1" }));
    const asked = guardExecution("c1", { kind: "commit", statements: ["DELETE FROM t"] });
    const dialog = await screen.findByRole("alertdialog", {
      name: "Enter the app passcode to continue on Edge D1 : tabler_dev",
    });
    const field = within(dialog).getByLabelText("Passcode");
    await user.type(field, "1111{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Wrong passcode");
    await user.clear(field);
    await user.type(field, "4321{Enter}");
    await expect(asked).resolves.toBe(true);
    expect(verify.mock.calls).toEqual([
      [PROFILE_ID, "1111"],
      [PROFILE_ID, "4321"],
    ]);
  });

  it("asks for the name without a passcode, and says why", async () => {
    const user = userEvent.setup();
    passcode(false);
    render(<SafetyHost />);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(tokenProfile());
    useConnectionsStore.getState().add(info({ name: "Edge D1", driver: "d1" }));
    const asked = guardExecution("c1", { kind: "commit", statements: ["DELETE FROM t"] });
    const dialog = await screen.findByRole("alertdialog", {
      name: "Type the name of Edge D1 to continue",
    });
    expect(dialog).toHaveTextContent("Settings ▸ Security");
    await user.type(within(dialog).getByLabelText("Connection name"), "Edge D1{Enter}");
    await expect(asked).resolves.toBe(true);
  });
});

describe("changeSafeModeLevel", () => {
  const conn = { profileId: PROFILE_ID, name: "Local Postgres", driver: "postgres" as const };

  it("saves the new level right away when it asks for more", async () => {
    const current = profile("alert");
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(current);
    const save = vi
      .spyOn(ipc.profiles, "setSafeMode")
      .mockImplementation(async (expected, level) => ({
        ...expected,
        options: { ...expected.options, safeMode: level },
      }));
    const saved = await changeSafeModeLevel(conn, "safe");
    expect(saved?.options.safeMode).toBe("safe");
    expect(save).toHaveBeenCalledWith(current, "safe");
  });

  it("asks for the password before leaving a Safe level", async () => {
    const user = userEvent.setup();
    render(<SafetyHost />);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile("safe"));
    const save = vi
      .spyOn(ipc.profiles, "setSafeMode")
      .mockImplementation(async (expected, level) => ({
        ...expected,
        options: { ...expected.options, safeMode: level },
      }));

    const cancelled = changeSafeModeLevel(conn, "silent");
    let dialog = await screen.findByRole("alertdialog", {
      name: "Enter the password of Local Postgres to continue",
    });
    expect(dialog).toHaveTextContent("Switching from Safe Mode 1 to Silent Mode.");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await expect(cancelled).resolves.toBeNull();
    expect(save).not.toHaveBeenCalled();

    const changed = changeSafeModeLevel(conn, "safeNonSelect");
    dialog = await screen.findByRole("alertdialog");
    await user.type(within(dialog).getByLabelText("Password"), "secret{Enter}");
    await expect(changed).resolves.toMatchObject({ options: { safeMode: "safeNonSelect" } });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer name and Safe Mode when the old profile's downgrade is confirmed", async () => {
    const user = userEvent.setup();
    render(<SafetyHost />);
    const base = await ipc.profiles.get(PROFILE_ID);
    const id = crypto.randomUUID();
    const saveProfile = (profile: ConnectionProfile) =>
      ipc.profiles.save({
        profile,
        password: null,
        sshPassword: null,
        sshPassphrase: null,
        clearPassword: false,
      });
    const current = await saveProfile({
      ...base,
      id,
      name: "Original QA name",
      options: { ...base.options, passwordMode: "none", safeMode: "safe" },
      updatedAt: "",
    });
    const connection = { ...conn, profileId: id, name: current.name };

    try {
      const pending = changeSafeModeLevel(connection, "alertNonSelect");
      const outcome = expect(pending).rejects.toMatchObject({
        payload: {
          code: "INVALID_INPUT",
          message: "The connection changed. Review Safe Mode and try again.",
        },
      });
      const old = await screen.findByRole("alertdialog", {
        name: /Type the name of Original QA name/,
      });
      const renamed = await saveProfile({ ...current, name: "New QA name" });
      await user.type(within(old).getByLabelText("Connection name"), `${current.name}{Enter}`);
      await outcome;
      expect(await ipc.profiles.get(id)).toMatchObject({
        name: renamed.name,
        options: { safeMode: "safe" },
      });

      const retry = changeSafeModeLevel(connection, "alertNonSelect");
      const fresh = await screen.findByRole("alertdialog", {
        name: /Type the name of New QA name/,
      });
      await user.type(within(fresh).getByLabelText("Connection name"), `${renamed.name}{Enter}`);
      await expect(retry).resolves.toMatchObject({
        name: renamed.name,
        options: { safeMode: "alertNonSelect" },
      });
    } finally {
      await ipc.profiles.delete(id);
    }
  });
});
