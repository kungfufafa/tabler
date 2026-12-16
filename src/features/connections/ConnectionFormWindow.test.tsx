import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Providers } from "@/app/providers";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import * as unsavedGuard from "@/hooks/useUnsavedGuard";
import { ipc, toIpcError } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { PREFS_KEY, resetPrefsForTests } from "@/stores/prefs";
import { useTabsStore } from "@/stores/tabs";
import { ConnectionFormWindow } from "./ConnectionFormWindow";

const { show, setFocus } = vi.hoisted(() => ({
  show: vi.fn(async () => undefined),
  setFocus: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ show, setFocus }),
}));

function renderForm(editing: boolean, profile = SEED_PROFILES[0]!) {
  vi.spyOn(ipc.windows, "takeConnectionFormKind").mockResolvedValue(editing ? "postgres" : "mysql");
  vi.spyOn(ipc.windows, "takeConnectionFormProfileId").mockResolvedValue(
    editing ? profile.id : null,
  );
  vi.spyOn(ipc.windows, "takeConnectionFormPrefill").mockResolvedValue(null);
  vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
  render(
    <Providers aux>
      <ConnectionFormWindow />
    </Providers>,
  );
}

beforeEach(() => {
  resetPrefsForTests();
  show.mockClear();
  setFocus.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
});

it("uses the saved UI language for the native connection form controls", async () => {
  vi.spyOn(ipc.settings, "get").mockResolvedValue({ [PREFS_KEY]: { uiLanguage: "id" } });
  renderForm(false);
  expect(await screen.findByRole("button", { name: "Hubungkan" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Simpan" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Uji" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Tutup formulir koneksi" })).toBeVisible();
});

it("focuses Name in the native form opened from the MySQL tile", async () => {
  const user = userEvent.setup();
  renderForm(false);
  const name = await screen.findByRole("textbox", { name: "Name" });
  await waitFor(() => expect(setFocus).toHaveBeenCalledOnce());
  expect(show).toHaveBeenCalledOnce();
  expect(screen.getByRole("main")).toHaveTextContent("MySQL");
  expect(name).toHaveFocus();
  await user.keyboard("Local draft");
  expect(name).toHaveValue("Local draft");
});

it("keeps Edit Profile hidden until its loaded form has had a frame to render", async () => {
  vi.useFakeTimers();
  try {
    renderForm(true);
    await act(async () => undefined);
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(SEED_PROFILES[0]!.name);
    expect(show).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersToNextFrame());
    expect(show).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersToNextFrame());
    expect(show).toHaveBeenCalledOnce();
    expect(setFocus).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("focuses an invalid Port before Test can save or attempt a connection", async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(ipc.profiles, "save");
  const test = vi.spyOn(ipc.profiles, "test");
  renderForm(false);
  const port = await screen.findByRole("textbox", { name: "Port" });
  await user.clear(port);
  await user.type(port, "65536");
  await user.click(screen.getByRole("button", { name: "Test" }));

  expect(await screen.findByText("Port must be 1–65535")).toBeVisible();
  expect(port).toHaveFocus();
  expect(port).toHaveAccessibleDescription("Port must be 1–65535");
  expect(save).not.toHaveBeenCalled();
  expect(test).not.toHaveBeenCalled();
});

it("describes Host and Port errors separately in the native MySQL form", async () => {
  const user = userEvent.setup();
  renderForm(false);
  const host = await screen.findByRole("textbox", { name: "Host/IP" });
  const port = screen.getByRole("textbox", { name: "Port" });
  await user.clear(host);
  await user.clear(port);
  await user.type(port, "65536");
  await user.click(screen.getByRole("button", { name: "Test" }));

  expect(await screen.findByText("Host is required")).toBeVisible();
  expect(host).toHaveAccessibleDescription("Host is required");
  expect(port).toHaveAccessibleDescription("Port must be 1–65535");
});

it.each(["Test", "Save", "Connect"] as const)(
  "reveals and focuses an invalid timeout on %s after Advanced was collapsed",
  async (action) => {
    const user = userEvent.setup();
    const save = vi.spyOn(ipc.profiles, "save");
    renderForm(false);
    const advanced = await screen.findByRole("button", { name: "Advanced" });
    await user.click(advanced);
    const timeout = await screen.findByRole("textbox", { name: "Connect timeout" });
    await user.clear(timeout);
    await user.type(timeout, "invalid");
    await user.click(advanced);
    expect(timeout).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: action }));
    const revealed = await screen.findByRole("textbox", { name: "Connect timeout" });
    expect(revealed).toHaveAccessibleDescription("Must be a number");
    await waitFor(() => expect(revealed).toHaveFocus());
    expect(save).not.toHaveBeenCalled();
  },
);

it("keeps focus on the visible invalid field when Advanced also needs attention", async () => {
  const user = userEvent.setup();
  renderForm(false);
  const advanced = await screen.findByRole("button", { name: "Advanced" });
  await user.click(advanced);
  const timeout = await screen.findByRole("textbox", { name: "Connect timeout" });
  await user.clear(timeout);
  await user.type(timeout, "invalid");
  await user.click(advanced);
  const host = screen.getByRole("textbox", { name: "Host/IP" });
  await user.clear(host);
  await user.click(screen.getByRole("button", { name: "Test" }));
  expect(await screen.findByText("Host is required")).toBeVisible();
  expect(
    await screen.findByRole("textbox", { name: "Connect timeout" }),
  ).toHaveAccessibleDescription("Must be a number");
  await waitFor(() => expect(host).toHaveFocus());
});

it("keeps the draft and displays a conflict when Save cannot use its original revision", async () => {
  const profile = SEED_PROFILES[0]!;
  const user = userEvent.setup();
  const message =
    "This connection changed in another window. Reopen it to review the saved details.";
  const save = vi.spyOn(ipc.profiles, "save").mockRejectedValue(new Error(message));
  const result = vi.spyOn(ipc.windows, "connectionFormResult").mockResolvedValue(undefined);
  const close = vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
  renderForm(true, profile);

  const name = await screen.findByRole("textbox", { name: "Name" });
  await user.clear(name);
  await user.type(name, "Name from this window");
  await user.click(screen.getByRole("button", { name: "Save" }));

  expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent(message);
  expect(name).toHaveValue("Name from this window");
  expect(save.mock.calls[0]?.[0].profile.updatedAt).toBe(profile.updatedAt);
  expect(result).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("retries a credential failure against the revision committed by its own Save", async () => {
  const user = userEvent.setup();
  const profile = SEED_PROFILES[0]!;
  const saved = { ...profile, name: "Renamed connection", updatedAt: "2026-12-10T12:00:00.000Z" };
  const message = "Connection details were saved, but credentials could not be saved.";
  const save = vi
    .spyOn(ipc.profiles, "save")
    .mockRejectedValueOnce(toIpcError({ code: "SECRETS", message, data: { savedProfile: saved } }))
    .mockResolvedValueOnce(saved);
  const result = vi.spyOn(ipc.windows, "connectionFormResult").mockResolvedValue(undefined);
  vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
  renderForm(true, profile);

  const name = await screen.findByRole("textbox", { name: "Name" });
  await user.clear(name);
  await user.type(name, saved.name);
  const button = screen.getByRole("button", { name: "Save" });
  await user.click(button);
  expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent(message);
  expect(name).toHaveValue(saved.name);
  expect(result).not.toHaveBeenCalled();

  await user.click(button);
  await waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith(profile.id, false));
  expect(save.mock.calls.map(([input]) => input.profile.updatedAt)).toEqual([
    profile.updatedAt,
    saved.updatedAt,
  ]);
});

it("passes the Test password with the saved revision for native Connect only", async () => {
  const profile = SEED_PROFILES[0]!;
  const user = userEvent.setup();
  const savedRevision = "2026-12-09T12:00:00.123Z";
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
  const save = vi
    .spyOn(ipc.profiles, "save")
    .mockImplementation(async ({ profile }) => ({ ...profile, updatedAt: savedRevision }));
  const test = vi.spyOn(ipc.profiles, "test").mockResolvedValue({
    ok: true,
    serverVersion: "PostgreSQL 18.4",
    latencyMs: 9,
    tunnelUsed: false,
    message: "Connected",
  });
  const result = vi.spyOn(ipc.windows, "connectionFormResult").mockResolvedValue(undefined);
  vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
  renderForm(true, {
    ...profile,
    ssl: "disable",
    options: { ...profile.options, passwordMode: "ask" },
  });

  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(profile.name),
  );
  expect(screen.getByLabelText("Password storage")).toHaveTextContent("Ask every time");
  expect(screen.getByLabelText("SSL mode")).toHaveTextContent("disable");
  await user.click(await screen.findByRole("button", { name: "Test" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith(profile.id, false));
  const prompt = await screen.findByRole("dialog", { name: `Password for ${profile.name}` });
  const password = within(prompt).getByLabelText("Password");
  await user.type(password, "qa-once{Enter}");
  expect(await screen.findByText(/PostgreSQL 18\.4/)).toBeVisible();
  expect(test.mock.calls[0]?.[0].password).toBe("qa-once");

  await user.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(result).toHaveBeenLastCalledWith(profile.id, true, {
      formPassword: "qa-once",
      profileRevision: savedRevision,
    }),
  );
  expect(save.mock.calls.map(([input]) => input.password)).toEqual([null, null]);
  expect(save.mock.calls.map(([input]) => input.profile.updatedAt)).toEqual([
    profile.updatedAt,
    savedRevision,
  ]);
});

it("waits for native Bootstrap Save before allowing the form to save, test or connect", async () => {
  const user = userEvent.setup();
  const previousSql = "SET application_name = 'original';";
  const editedSql = "SET application_name = 'revised';";
  const profile = SEED_PROFILES[0]!;
  const save = vi.spyOn(ipc.profiles, "save").mockImplementation(async ({ profile }) => profile);
  const test = vi.spyOn(ipc.profiles, "test").mockResolvedValue({
    ok: true,
    serverVersion: "PostgreSQL 18.4",
    latencyMs: 9,
    tunnelUsed: false,
    message: "Connected",
  });
  const result = vi.spyOn(ipc.windows, "connectionFormResult").mockResolvedValue(undefined);
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  let respond!: (result: nativePrompt.NativePromptResult | null) => void;
  const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
    (_spec, signal) =>
      new Promise((resolve) => {
        respond = resolve;
        signal?.addEventListener("abort", () => resolve(null), { once: true });
      }),
  );
  renderForm(true, {
    ...profile,
    options: { ...profile.options, passwordMode: "none", startupSql: previousSql },
  });
  await user.click(await screen.findByRole("button", { name: /Bootstrap commands/ }));
  await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  act(() => prompt.mock.calls[0]?.[2]?.onValuesChange?.({ sql: editedSql, script: "" }));

  const testButton = screen.getByRole("button", { name: "Test" });
  const saveButton = screen.getByRole("button", { name: "Save" });
  const connectButton = screen.getByRole("button", { name: "Connect" });
  expect(testButton).toHaveAttribute("aria-disabled", "true");
  expect(saveButton).toBeDisabled();
  expect(connectButton).toBeDisabled();
  await user.click(testButton);
  await act(async () => fireEvent.submit(connectButton.closest("form")!));
  expect(save).not.toHaveBeenCalled();
  expect(test).not.toHaveBeenCalled();
  expect(result).not.toHaveBeenCalled();

  await act(async () => respond({ buttonId: "save", values: { sql: editedSql, script: "" } }));
  expect(testButton).toHaveAttribute("aria-disabled", "false");
  expect(saveButton).toBeEnabled();
  expect(connectButton).toBeEnabled();
  await user.click(testButton);
  expect(await screen.findByText(/PostgreSQL 18\.4/)).toBeVisible();
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]?.[0].profile.options.startupSql).toBe(editedSql);
  expect(test).toHaveBeenCalledOnce();
  expect(test.mock.calls[0]?.[0].profile.options.startupSql).toBe(editedSql);
});

it("returns keyboard focus to Bootstrap commands after Escape cancels its inline fallback", async () => {
  const user = userEvent.setup();
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
  const close = vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
  renderForm(false);
  const name = await screen.findByRole("textbox", { name: "Name" });
  await user.type(name, "MySQL draft");
  const opener = screen.getByRole("button", { name: "Bootstrap commands" });
  opener.focus();
  await user.keyboard("{Enter}");
  const editor = await screen.findByRole("dialog", { name: "Bootstrap commands" });
  await user.click(within(editor).getByRole("tab", { name: "Shell script" }));
  await user.click(screen.getByLabelText(/Shell script, run before connecting/));

  await user.keyboard("{Escape}");

  await waitFor(() => expect(editor).not.toBeInTheDocument());
  await waitFor(() => expect(opener).toHaveFocus());
  expect(name).toHaveValue("MySQL draft");
  expect(close).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("dialog", { name: "Bootstrap commands" })).toBeVisible();
});

it("routes a native close to a dirty inline Bootstrap editor while the connection form is clean", async () => {
  const user = userEvent.setup();
  const guard = vi.spyOn(unsavedGuard, "useUnsavedGuard");
  const close = vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
  const reportDirty = vi.spyOn(ipc.windows, "connectionFormDirty").mockResolvedValue(undefined);
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
  renderForm(true);

  const opener = await screen.findByRole("button", { name: /Bootstrap commands/ });
  expect(reportDirty).toHaveBeenLastCalledWith(false, "Edit Local Postgres");
  await user.click(opener);
  const editor = await screen.findByRole("dialog", { name: "Bootstrap commands" });
  await user.click(within(editor).getByRole("tab", { name: "Shell script" }));
  const script = within(editor).getByRole("textbox", { name: /Shell script/ });
  await user.type(script, "echo pending draft");
  expect(reportDirty).toHaveBeenLastCalledWith(true, "Edit Local Postgres");

  const requestClose = guard.mock.calls.at(-1)?.[0];
  expect(requestClose).toBeDefined();
  await act(async () => {
    expect(requestClose?.()).toBe(false);
  });
  const first = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  expect(first).toHaveTextContent("the edited commands");
  await user.click(within(first).getByRole("button", { name: "Keep Editing" }));
  expect(script).toHaveValue("echo pending draft");
  expect(close).not.toHaveBeenCalled();

  await act(async () => {
    expect(requestClose?.()).toBe(false);
  });
  const second = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
  await user.click(within(second).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(editor).not.toBeInTheDocument());
  expect(reportDirty).toHaveBeenLastCalledWith(false, "Edit Local Postgres");
  expect(close).not.toHaveBeenCalled();
  await user.click(opener);
  const reopened = await screen.findByRole("dialog", { name: "Bootstrap commands" });
  await user.click(within(reopened).getByRole("tab", { name: "Shell script" }));
  expect(within(reopened).getByRole("textbox", { name: /Shell script/ })).toHaveValue("");
});

it.each(["custom X", "body Escape", "native close"] as const)(
  "returns to the edited field after Keep Editing from %s",
  async (closeAction) => {
    const user = userEvent.setup();
    const close = vi.spyOn(ipc.windows, "closeConnectionForm").mockResolvedValue(undefined);
    const guard = vi.spyOn(unsavedGuard, "useUnsavedGuard");
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let respond!: (result: nativePrompt.NativePromptResult) => void;
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal) =>
        new Promise((resolve) => {
          respond = resolve;
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    renderForm(true);
    const database = await screen.findByRole("textbox", { name: "Database" });
    await user.type(database, "_draft");

    if (closeAction === "custom X") {
      const x = screen.getByRole("button", { name: "Close connection form" });
      await user.click(x);
      expect(x).toHaveFocus();
    } else if (closeAction === "body Escape") {
      database.blur();
      fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    } else {
      const requestClose = guard.mock.calls.at(-1)?.[0];
      expect(requestClose).toBeDefined();
      act(() => expect(requestClose?.()).toBe(false));
      expect(useTabsStore.getState().closeRequest).toBeNull();
    }
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(prompt.mock.calls[0]?.[0].title).toBe("Discard unsaved changes?");
    await act(async () => respond({ buttonId: "keep", values: {} }));

    await waitFor(() => expect(database).toHaveFocus());
    expect(database).toHaveValue("tabler_dev_draft");
    await user.keyboard("_next");
    expect(database).toHaveValue("tabler_dev_draft_next");
    expect(close).not.toHaveBeenCalled();
  },
);

it("keeps an existing app-wide close request when Windows also asks to close the form", async () => {
  const user = userEvent.setup();
  const guard = vi.spyOn(unsavedGuard, "useUnsavedGuard");
  const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
    (_spec, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve(null), { once: true });
      }),
  );
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  renderForm(true);
  await user.type(await screen.findByRole("textbox", { name: "Database" }), "_draft");
  try {
    act(() => expect(useTabsStore.getState().requestWindowClose()).toBe(false));
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    const existing = useTabsStore.getState().closeRequest;
    expect(existing).not.toBeNull();

    const requestClose = guard.mock.calls.at(-1)?.[0];
    expect(requestClose).toBeDefined();
    act(() => expect(requestClose?.()).toBe(false));
    expect(useTabsStore.getState().closeRequest).toBe(existing);
    expect(prompt).toHaveBeenCalledOnce();
  } finally {
    act(() => useTabsStore.getState().cancelClose());
  }
});
