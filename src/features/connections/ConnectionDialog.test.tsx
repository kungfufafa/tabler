import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DATABASE_LOGOS } from "@/features/drivers/logos";
import { PICKER_BADGE, TABLEPLUS_PICKER_ORDER } from "@/features/drivers/pickerTiles";
import { usePaletteStore } from "@/features/palette/store";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { mockProfiles, writeMockProfile } from "@/lib/ipc/mock/handlers";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests, setPref } from "@/stores/prefs";
import { useTabsStore, windowWork } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { ConnectionDialog, DriverPicker } from "./ConnectionDialog";
import { groupKeys, type GroupRecord } from "./groups";
import { HostKeyPromptHost } from "./HostKeyPrompt";
import { PasswordPromptHost } from "./PasswordPrompt";
import { answerPasswordPrompt, usePasswordPromptStore } from "./passwordPromptStore";
import { useConnectionDialog, useConnectionPickerPrefs } from "./store";
import { parseConnectionUrl, type ParsedConnectionUrl } from "./url";
import { resetCustomTags, TAGS_SETTING } from "./tags";
import { profileKeys } from "./useConnections";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), message: vi.fn() }),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isWindows: true,
  SECRET_STORE: "Windows Credential Manager",
}));

const SQLITE = SEED_PROFILES.find((p) => p.id === "p-sample-sqlite")!;
const STAGING = SEED_PROFILES.find((p) => p.id === "p-staging-ssh")!;
const originalProfiles = new Map<string, ConnectionProfile | undefined>();

function seedExistingProfile(profile: ConnectionProfile): ConnectionProfile {
  if (!originalProfiles.has(profile.id))
    originalProfiles.set(profile.id, mockProfiles.get(profile.id));
  mockProfiles.set(profile.id, profile);
  return profile;
}

function renderDialog({
  profile = null,
  prefill = null,
  windowMode = false,
  hostKeys = false,
  onConnect,
  storedGroups,
}: {
  profile?: ConnectionProfile | null;
  prefill?: ParsedConnectionUrl | null;
  windowMode?: boolean;
  hostKeys?: boolean;
  onConnect?: (profile: ConnectionProfile) => Promise<void>;
  storedGroups?: GroupRecord[];
} = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(profileKeys.all, SEED_PROFILES);
  if (storedGroups) qc.setQueryData(groupKeys.all, storedGroups);
  const onOpenChange = vi.fn();
  const onSaved = vi.fn();
  const tree = (selected: ConnectionProfile | null) => (
    <QueryClientProvider client={qc}>
      <ConnectionDialog
        open
        profile={selected}
        prefill={prefill}
        windowMode={windowMode}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
        onConnect={onConnect}
      />
      <PasswordPromptHost />
      {hostKeys && <HostKeyPromptHost />}
    </QueryClientProvider>
  );
  const { rerender } = render(tree(profile));
  return {
    qc,
    onOpenChange,
    onSaved,
    replaceProfile: (next: ConnectionProfile) => rerender(tree(next)),
  };
}

beforeAll(async () => {
  // jsdom lacks these; Radix Select needs them to open and scroll to the selected item.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  // Load the mock backend before the first call (the transport imports it lazily).
  await import("@/lib/ipc/mock");
});

/** Picks `option` in the Radix select labelled `label`. */
async function choose(
  user: ReturnType<typeof userEvent.setup>,
  scope: HTMLElement,
  label: string,
  option: string,
) {
  within(scope).getByRole("combobox", { name: label }).focus();
  await user.keyboard("{Enter}");
  await user.click(await screen.findByRole("option", { name: option }));
}

async function expectSelectedTag(user: ReturnType<typeof userEvent.setup>, name: string) {
  screen.getByRole("combobox", { name: "Tag" }).focus();
  await user.keyboard("{Enter}");
  const option = await screen.findByRole("option", { name });
  expect(option).toHaveAttribute("data-state", "checked");
  await user.keyboard("{Escape}");
}

beforeEach(() => {
  for (const profile of SEED_PROFILES) writeMockProfile(profile);
  resetPrefsForTests();
  usePasswordPromptStore.setState({ queue: [] });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  usePaletteStore.setState({ connecting: [] });
  useUiStore.setState({ view: "launcher" });
  useConnectionPickerPrefs.setState({ lastKind: null });
});
afterEach(() => {
  for (const [id, profile] of originalProfiles) {
    if (profile) mockProfiles.set(id, profile);
    else mockProfiles.delete(id);
  }
  originalProfiles.clear();
  vi.restoreAllMocks();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.message).mockReset();
});

describe("ConnectionDialog — new connection", () => {
  it("starts with the driver picker; a double-click on a tile opens the form for it", async () => {
    const user = userEvent.setup();
    renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    const tiles = within(picker).getAllByRole("radio");
    expect(tiles.map((t) => t.lastElementChild?.textContent)).toEqual([
      "MySQL",
      "MariaDB",
      "SQLite",
      "PostgreSQL",
    ]);
    expect(tiles[0]).toHaveAttribute("aria-checked", "true");
    await user.dblClick(within(picker).getByRole("radio", { name: "MySQL" }));
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    expect(within(form).getByLabelText("Ver.")).toHaveTextContent("Default");
    expect(within(form).getByLabelText("Port")).toHaveValue("3306");
    expect(within(form).getByLabelText("Name")).toHaveFocus();
  });

  it("renders a bundled database icon for every picker tile instead of an abbreviation", () => {
    render(
      <DriverPicker
        kinds={TABLEPLUS_PICKER_ORDER}
        value="mysql"
        onChange={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    const tiles = screen.getAllByRole("radio");
    expect(tiles).toHaveLength(TABLEPLUS_PICKER_ORDER.length);
    for (const [index, kind] of TABLEPLUS_PICKER_ORDER.entries()) {
      const tile = tiles[index]!;
      expect(tile).toHaveTextContent(PICKER_BADGE[kind].label);
      expect(tile.querySelector('[data-slot="database-logo"]')).toHaveStyle({
        maskImage: `url("${DATABASE_LOGOS[kind]}")`,
      });
    }
  });

  it("MariaDB has its own tile: the MySQL driver set to Ver. ▸ MariaDB", async () => {
    const user = userEvent.setup();
    renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    await user.dblClick(within(picker).getByRole("radio", { name: "MariaDB" }));
    const form = await screen.findByRole("dialog", { name: "New MariaDB Connection" });
    expect(within(form).getByLabelText("Driver")).toHaveTextContent("MySQL");
    expect(within(form).getByLabelText("Ver.")).toHaveTextContent("MariaDB");
    expect(within(form).getByLabelText("Port")).toHaveValue("3306");
  });

  it("the picker works from the keyboard: → selects the next tile, ↩ creates", async () => {
    const user = userEvent.setup();
    renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    expect(within(picker).getByRole("radio", { name: /MySQL/ })).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(within(picker).getByRole("radio", { name: /SQLite/ })).toHaveFocus();
    expect(within(picker).getByRole("radio", { name: /SQLite/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await user.keyboard("{Enter}");
    const form = await screen.findByRole("dialog", { name: "New SQLite Connection" });
    expect(within(form).getByLabelText("Database file")).toBeInTheDocument();
    // SQLite over SSH (the file is downloaded); Advanced carries the foreign-keys switch.
    expect(within(form).getByRole("button", { name: "Over SSH" })).toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    expect(within(form).getByLabelText("Foreign keys")).toBeChecked();
  });

  it("Save validates, stores the profile with the default tag and closes", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    const { onOpenChange, onSaved } = renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    await user.click(within(picker).getByRole("radio", { name: "PostgreSQL" }));
    await user.click(within(picker).getByRole("button", { name: "Create" }));
    const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
    // The usual user is a real value, not a placeholder that only looks like one.
    expect(within(form).getByLabelText("User")).toHaveValue("postgres");
    await user.clear(within(form).getByLabelText("User"));
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByText("User is required")).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();

    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Analytics");
    await user.type(within(form).getByLabelText("User"), "reader");
    await user.type(within(form).getByLabelText("Password"), "pw");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(save).toHaveBeenCalledTimes(1);
    const input = save.mock.calls[0]![0];
    expect(input.profile).toMatchObject({
      name: "Analytics",
      driver: "postgres",
      host: "127.0.0.1",
      port: 5432,
      user: "reader",
      options: { tag: "local" },
    });
    expect(input.password).toBe("pw");
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: "Analytics" }));
    expect(toast.success).toHaveBeenCalledWith("Connection created");
    // Save alone does not connect.
    expect(useConnectionsStore.getState().order).toEqual([]);
  });

  it("a blank Name is filled from the database, then the host, and shown in the field", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    await user.click(within(picker).getByRole("radio", { name: "PostgreSQL" }));
    await user.click(within(picker).getByRole("button", { name: "Create" }));
    const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
    await user.type(within(form).getByLabelText("Database"), "shop");
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({ name: "shop", user: "postgres" });
    expect(within(form).getByLabelText("Name")).toHaveValue("shop");
  });

  it("the picker starts on the database chosen last time", async () => {
    const user = userEvent.setup();
    renderDialog();
    let picker = await screen.findByRole("dialog", { name: "New Connection" });
    await user.dblClick(within(picker).getByRole("radio", { name: "MySQL" }));
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    expect(within(form).getByLabelText("User")).toHaveValue("root");
    expect(useConnectionPickerPrefs.getState().lastKind).toBe("mysql");
    cleanup();
    renderDialog();
    picker = await screen.findByRole("dialog", { name: "New Connection" });
    expect(within(picker).getByRole("radio", { name: "MySQL" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // A kind this build does not have falls back to the first tile, MySQL.
    cleanup();
    useConnectionPickerPrefs.setState({ lastKind: "snowflake" });
    renderDialog();
    picker = await screen.findByRole("dialog", { name: "New Connection" });
    expect(within(picker).getByRole("radio", { name: "MySQL" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });
});

describe("ConnectionDialog — unsaved changes", () => {
  it("guards the native window close while connection details are dirty", async () => {
    const user = userEvent.setup();
    render(<UnsavedChangesDialog />);
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    expect(windowWork().some((work) => work.id === "window:connection-details")).toBe(false);

    await user.type(within(form).getByLabelText("Database"), "x");
    expect(windowWork()).toContainEqual(
      expect.objectContaining({ id: "window:connection-details", title: "Edit Local Postgres" }),
    );
    await act(async () => {
      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    });
    const ask = await screen.findByRole("alertdialog", { name: "Discard 1 pending change?" });
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(within(form).getByLabelText("Database")).toHaveValue("tabler_devx");

    cleanup();
    expect(windowWork().some((work) => work.id === "window:connection-details")).toBe(false);
  });

  it("Escape on a clean form closes at once; with typed input it asks first", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    onOpenChange.mockClear();

    await user.type(within(form).getByLabelText("Database"), "x");
    await user.keyboard("{Escape}");
    const ask = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.click(within(ask).getByRole("button", { name: "Keep Editing" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(within(form).getByLabelText("Database")).toHaveValue("tabler_devx");

    await user.keyboard("{Escape}");
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each<[string, KeyboardEventInit]>([
    ["composing", { isComposing: true }],
    ["repeated", { repeat: true }],
  ])("keeps the inline form draft and focus on %s Escape", async (_, flags) => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const name = within(form).getByLabelText("Name");
    await user.clear(name);
    if (flags.isComposing) fireEvent.compositionStart(name);
    fireEvent.change(name, { target: { value: "京都 QA" } });

    fireEvent.keyDown(name, { key: "Escape", code: "Escape", ...flags });

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(name).toHaveValue("京都 QA");
    expect(name).toHaveFocus();

    if (flags.isComposing) fireEvent.compositionEnd(name, { data: "京都" });
    await user.keyboard("{Escape}");
    expect(
      await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("closes the clean native form on Escape when focus is on the document", async () => {
    const { onOpenChange } = renderDialog({ profile: SEED_PROFILES[0]!, windowMode: true });
    const database = await screen.findByLabelText("Database");
    database.focus();
    database.blur();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("asks before closing a dirty native form from body focus and lets editing resume", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: SEED_PROFILES[0]!, windowMode: true });
    const database = await screen.findByLabelText("Database");
    await user.type(database, "_draft");
    database.blur();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document.body, { key: "Escape" });
    const ask = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(ask).not.toBeInTheDocument();
    expect(database).toHaveValue("tabler_dev_draft");
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }),
    );
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("Save with typed input shows Saving… and closes without asking", async () => {
    let finish: (() => void) | undefined;
    const real = ipc.profiles.save.bind(ipc.profiles);
    vi.spyOn(ipc.profiles, "save").mockImplementation(
      (input) =>
        new Promise((resolve, reject) => {
          finish = () => void real(input).then(resolve, reject);
        }),
    );
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.type(within(form).getByLabelText("Database"), "x");
    const saveButton = within(form).getByRole("button", { name: "Save" });
    await user.click(saveButton);
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(saveButton).toHaveTextContent("Saving…");
    expect(saveButton).toHaveAttribute("aria-busy", "true");
    act(() => finish!());
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it.each(["new", "existing"] as const)(
    "keeps newer edits and saves them to the same %s profile",
    async (mode) => {
      const profile = mode === "existing" ? SEED_PROFILES[0]! : null;
      let finish!: () => void;
      const save = vi
        .spyOn(ipc.profiles, "save")
        .mockImplementationOnce(
          ({ profile }) =>
            new Promise((resolve) => {
              finish = () => resolve(profile);
            }),
        )
        .mockImplementationOnce(async ({ profile }) => profile);
      const { onOpenChange, onSaved } = renderDialog({
        profile,
        prefill: profile ? null : parseConnectionUrl("postgres://me@localhost/app?name=Draft"),
        windowMode: true,
      });
      const database = await screen.findByLabelText("Database");
      fireEvent.change(database, { target: { value: "submitted_db" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      const id = save.mock.calls[0]![0].profile.id;
      fireEvent.change(database, { target: { value: "newer_draft" } });
      await act(async () => finish());
      await waitFor(() =>
        expect(onSaved).toHaveBeenCalledWith(
          expect.objectContaining({ id, database: "submitted_db" }),
        ),
      );

      expect(onOpenChange).not.toHaveBeenCalled();
      expect(database).toHaveValue("newer_draft");
      fireEvent.keyDown(database, { key: "Escape" });
      const guard = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
      fireEvent.click(within(guard).getByRole("button", { name: "Keep Editing" }));

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]![0].profile).toMatchObject({ id, database: "newer_draft" });
    },
  );

  it("keeps newer edits when the native Connect acknowledgement arrives", async () => {
    const profile = SEED_PROFILES[0]!;
    vi.spyOn(ipc.profiles, "save").mockImplementationOnce(async ({ profile }) => profile);
    let acknowledge!: () => void;
    const reply = new Promise<void>((resolve) => (acknowledge = resolve));
    const onConnect = vi.fn(() => reply);
    const { onOpenChange } = renderDialog({ profile, windowMode: true, onConnect });
    const database = await screen.findByLabelText("Database");
    fireEvent.change(database, { target: { value: "submitted_db" } });
    const connect = screen.getByRole("button", { name: "Connect" });
    fireEvent.click(connect);
    await waitFor(() =>
      expect(onConnect).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ database: "submitted_db" }),
      ),
    );
    const busyWhileAcknowledging = connect.getAttribute("aria-busy");

    fireEvent.change(database, { target: { value: "newer_draft" } });
    await act(async () => acknowledge());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(busyWhileAcknowledging).toBe("true");
    expect(connect).toBeEnabled();
    expect(database).toHaveValue("newer_draft");
  });

  it("the driver picker counts as untouched, and a successful Test clears the unsaved state", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({
      prefill: parseConnectionUrl("mysql://root@127.0.0.1/shop?name=Shop"),
    });
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    await user.type(within(form).getByLabelText("Database"), "2");
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await vi.waitFor(() =>
      expect(within(form).getByRole("status")).toHaveTextContent(/MySQL 9\.6\.0/),
    );
    // Saved by Test: nothing is left to lose.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Import from URL… on a form with typed input fills it in place, keeping the typed name", async () => {
    const user = userEvent.setup();
    useConnectionDialog.setState({ urlOpen: false });
    const { onOpenChange } = renderDialog();
    await user.dblClick(
      within(await screen.findByRole("dialog", { name: "New Connection" })).getByRole("radio", {
        name: "PostgreSQL",
      }),
    );
    const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
    await user.type(within(form).getByLabelText("Name"), "Mine");
    await user.type(within(form).getByLabelText("Group"), "Clients");
    await user.click(within(form).getByRole("button", { name: "Import from URL…" }));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(useConnectionDialog.getState().urlOpen).toBe(false);
    const urlDialog = await screen.findByRole("dialog", { name: "New Connection from URL" });
    await user.type(
      within(urlDialog).getByLabelText("Connection URL"),
      "mysql://app@db.example.com:3307/shop{Enter}",
    );
    const merged = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    expect(within(merged).getByLabelText("Name")).toHaveValue("Mine");
    await waitFor(() => expect(within(merged).getByLabelText("Name")).toHaveFocus());
    expect(within(merged).getByLabelText("Group")).toHaveValue("Clients");
    expect(within(merged).getByLabelText("Host")).toHaveValue("db.example.com");
    expect(within(merged).getByLabelText("User")).toHaveValue("app");
    // Still unsaved.
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });

  it.each(["Escape", "Cancel"])(
    "returns to the URL opener after %s without losing the connection draft",
    async (dismiss) => {
      const user = userEvent.setup();
      const { onOpenChange } = renderDialog({
        prefill: parseConnectionUrl("mysql://root@fixture.example/shop"),
      });
      const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
      const name = within(form).getByLabelText("Name");
      await user.clear(name);
      await user.type(name, "My connection draft");
      const opener = within(form).getByRole("button", { name: "Import from URL…" });
      act(() => opener.focus());
      await user.keyboard("{Enter}");
      const prompt = await screen.findByRole("dialog", { name: "New Connection from URL" });
      await user.type(within(prompt).getByRole("textbox", { name: "Connection URL" }), "mysql://");

      if (dismiss === "Escape") await user.keyboard("{Escape}");
      else await user.click(within(prompt).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(opener).toHaveFocus());
      expect(prompt).not.toBeInTheDocument();
      expect(name).toHaveValue("My connection draft");
      expect(onOpenChange).not.toHaveBeenCalled();

      await user.keyboard("{Enter}");
      const next = await screen.findByRole("textbox", { name: "Connection URL" });
      expect(next).toHaveValue("");
      expect(next).toHaveFocus();
    },
  );

  it("the Bootstrap commands editor asks before throwing away edits", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: /Bootstrap commands/ }));
    const editor = await screen.findByRole("dialog", { name: "Bootstrap commands" });
    await user.click(within(editor).getByRole("tab", { name: "Shell script" }));
    await user.type(within(editor).getByRole("textbox", { name: /Shell script/ }), "echo hi");
    await user.click(within(editor).getByRole("button", { name: "Cancel" }));
    const ask = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    await user.click(within(ask).getByRole("button", { name: "Discard" }));
    await vi.waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Bootstrap commands" })).toBeNull(),
    );
    // The connection form itself is untouched and still open.
    expect(screen.getByRole("dialog", { name: "Edit Local Postgres" })).toBeInTheDocument();
  });
});

describe("ConnectionDialog — Test feedback", () => {
  const pg = SEED_PROFILES[0]!;

  it.each(["Test", "page", "Host"])(
    "keeps the focused control available for Test retry after focus was on %s",
    async (focused) => {
      const user = userEvent.setup();
      const failed = {
        ok: false,
        message: "The server refused the connection",
        serverVersion: null,
        latencyMs: 0,
        tunnelUsed: false,
      };
      let release!: () => void;
      const firstResult = new Promise<typeof failed>((resolve) => {
        release = () => resolve(failed);
      });
      const save = vi
        .spyOn(ipc.profiles, "save")
        .mockImplementation(async ({ profile }) => profile);
      const test = vi
        .spyOn(ipc.profiles, "test")
        .mockImplementationOnce(() => firstResult)
        .mockResolvedValueOnce({
          ...failed,
          ok: true,
          message: "Connected",
          serverVersion: "PostgreSQL 18.4",
          latencyMs: 12,
        });
      const { onOpenChange } = renderDialog({ profile: pg, windowMode: true });
      const host = await screen.findByLabelText("Host");
      const button = screen.getByRole("button", { name: "Test" });

      await user.click(button);
      await waitFor(() => expect(test).toHaveBeenCalledOnce());
      expect(button).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(test).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();

      if (focused === "Host") await user.click(host);
      else if (focused === "page") {
        document.body.tabIndex = -1;
        document.body.focus();
        document.body.removeAttribute("tabindex");
        expect(document.body).toHaveFocus();
      }
      await act(async () => release());
      expect(await screen.findByText(failed.message)).toBeVisible();
      expect(focused === "Host" ? host : button).toHaveFocus();

      if (focused === "Host") await user.click(button);
      else {
        expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
        await user.keyboard("{Enter}");
      }
      expect(await screen.findByText("PostgreSQL 18.4 · 12 ms")).toBeVisible();
      expect(test).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
      expect(onOpenChange).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "clears the previous Test failure when a retry cannot save (window mode: %s)",
    async (windowMode) => {
      const previousFailure = "The first connection was refused";
      const save = vi
        .spyOn(ipc.profiles, "save")
        .mockImplementation(async ({ profile }) => profile)
        .mockImplementationOnce(async ({ profile }) => profile)
        .mockRejectedValueOnce(new Error("Profile storage is unavailable"));
      const test = vi
        .spyOn(ipc.profiles, "test")
        .mockResolvedValueOnce({
          ok: false,
          message: previousFailure,
          serverVersion: null,
          latencyMs: 0,
          tunnelUsed: false,
        })
        .mockResolvedValueOnce({
          ok: true,
          message: "Connected",
          serverVersion: "PostgreSQL 18.4",
          latencyMs: 12,
          tunnelUsed: false,
        });
      const { onOpenChange } = renderDialog({ profile: pg, windowMode });
      const button = screen.getByRole("button", { name: "Test" });

      fireEvent.click(button);
      expect(await screen.findByText(previousFailure)).toBeVisible();

      fireEvent.click(button);
      expect(await screen.findByText("Profile storage is unavailable")).toBeVisible();
      await waitFor(() => expect(button).toBeEnabled());
      expect(test).toHaveBeenCalledOnce();
      expect(screen.queryByText(previousFailure)).not.toBeInTheDocument();

      fireEvent.click(button);
      expect(await screen.findByText("PostgreSQL 18.4 · 12 ms")).toBeVisible();
      expect(test).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(3);
      expect(onOpenChange).not.toHaveBeenCalled();
    },
  );

  it("keeps Save and Connect from racing the write that starts Test", async () => {
    let finish!: () => void;
    const save = vi
      .spyOn(ipc.profiles, "save")
      .mockImplementationOnce(
        ({ profile }) =>
          new Promise((resolve) => {
            finish = () => resolve(profile);
          }),
      )
      .mockImplementation(async ({ profile }) => profile);
    const test = vi.spyOn(ipc.profiles, "test");
    const { onOpenChange, onSaved } = renderDialog({ profile: pg, windowMode: true });
    const host = await screen.findByLabelText("Host");
    const saveButton = screen.getByRole("button", { name: "Save" });
    const connectButton = screen.getByRole("button", { name: "Connect" });
    const nativeForm = host.closest("form")!;

    fireEvent.change(host, { target: { value: "first.example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    fireEvent.change(host, { target: { value: "updated.example.test" } });
    await act(async () => {
      fireEvent.click(saveButton);
      fireEvent.submit(nativeForm);
    });

    expect(save).toHaveBeenCalledOnce();
    expect(saveButton).toBeDisabled();
    expect(connectButton).toBeDisabled();
    expect(onOpenChange).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(connectButton).toBeEnabled();
    expect(test).not.toHaveBeenCalled();
    expect(host).toHaveValue("updated.example.test");

    fireEvent.click(saveButton);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
    expect(save).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: pg.id, host: "updated.example.test" }),
    );
  });

  it("shows Testing… while it runs and clears a result once a connection field changes", async () => {
    let finish: (() => void) | undefined;
    const real = ipc.profiles.test.bind(ipc.profiles);
    vi.spyOn(ipc.profiles, "test").mockImplementation(
      (input) =>
        new Promise((resolve) => {
          finish = () => void real(input).then(resolve);
        }),
    );
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const testButton = within(form).getByRole("button", { name: "Test" });
    await user.click(testButton);
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(within(form).getByRole("status")).toHaveTextContent("Testing…");
    expect(testButton).toHaveAttribute("aria-busy", "true");
    act(() => finish!());
    await vi.waitFor(() => expect(within(form).getByRole("status")).toHaveTextContent(/ · 12 ms$/));
    // The name does not change how to connect; the host does.
    await user.type(within(form).getByLabelText("Name"), "!");
    expect(within(form).getByRole("status")).toHaveTextContent(/ · 12 ms$/);
    await user.type(within(form).getByLabelText("Host"), "1");
    expect(within(form).queryByRole("status")).toBeNull();
  });

  it("asks for a fresh Test password when the target host changes", async () => {
    const user = userEvent.setup();
    const test = vi.spyOn(ipc.profiles, "test").mockResolvedValue({
      ok: true,
      message: "Connected",
      serverVersion: "PostgreSQL 18.4",
      latencyMs: 12,
      tunnelUsed: false,
    });
    renderDialog({
      profile: seedExistingProfile({
        ...pg,
        id: "p-test-host-scope",
        options: { ...pg.options, passwordMode: "ask" },
      }),
    });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const startTest = () => user.click(within(form).getByRole("button", { name: "Test" }));
    const answer = async (password: string) => {
      const prompt = await screen.findByRole("dialog", { name: "Password for Local Postgres" });
      await user.type(within(prompt).getByLabelText("Password"), `${password}{Enter}`);
    };

    await startTest();
    await answer("first-password");
    await waitFor(() => expect(within(form).getByRole("status")).toHaveTextContent(/PostgreSQL/));
    const host = within(form).getByLabelText("Host");
    await user.clear(host);
    await user.type(host, "next.example.test");
    await startTest();
    await answer("second-password");

    await waitFor(() => expect(test).toHaveBeenCalledTimes(2));
    expect(test.mock.calls[1]![0]).toMatchObject({
      profile: { host: "next.example.test" },
      password: "second-password",
    });
  });

  it("ignores a Test password that arrives after another connection opens in the form", async () => {
    const user = userEvent.setup();
    const test = vi.spyOn(ipc.profiles, "test");
    const options = { ...pg.options, passwordMode: "ask" as const };
    const { replaceProfile } = renderDialog({
      profile: seedExistingProfile({ ...pg, id: "p-test-password-opening", options }),
    });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await screen.findByRole("dialog", { name: "Password for Local Postgres" });
    const id = usePasswordPromptStore.getState().queue[0]!.id;

    replaceProfile(
      seedExistingProfile({ ...pg, id: "p-replacement", name: "Replacement", options }),
    );
    await act(async () => answerPasswordPrompt(id, "previous-opening-password"));

    expect(test).not.toHaveBeenCalled();
    const replacement = await screen.findByRole("dialog", { name: "Edit Replacement" });
    await user.click(within(replacement).getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("dialog", { name: "Password for Replacement" })).toBeVisible();
  });

  it("does not accept a host key from a Test after the form changes profiles", async () => {
    const user = userEvent.setup();
    const accept = vi.spyOn(ipc.connections, "acceptHostKey");
    const test = vi.spyOn(ipc.profiles, "test").mockRejectedValueOnce({
      code: "SSH_HOST_KEY_UNKNOWN",
      message: "Unknown fixture host key",
      data: {
        host: "bastion.example.test",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:fixture",
      },
    });
    const { replaceProfile } = renderDialog({
      profile: seedExistingProfile({ ...STAGING, id: "p-test-host-key-opening" }),
      hostKeys: true,
    });
    const form = await screen.findByRole("dialog", { name: `Edit ${STAGING.name}` });
    await user.click(within(form).getByRole("button", { name: "Test" }));
    const prompt = await screen.findByRole("alertdialog");

    replaceProfile(pg);
    await user.click(within(prompt).getByRole("button", { name: "Trust and Test" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(accept).not.toHaveBeenCalled();
    expect(test).toHaveBeenCalledOnce();
    const current = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    expect(within(current).getByRole("button", { name: "Test" })).toBeEnabled();
  });

  it("a failure is a full, selectable alert above the footer with Copy", async () => {
    const message = `password authentication failed for user "postgres" ${"(details) ".repeat(40)}`;
    vi.spyOn(ipc.profiles, "test").mockResolvedValue({
      ok: false,
      message,
      serverVersion: null,
      latencyMs: 0,
      tunnelUsed: false,
    } as Awaited<ReturnType<typeof ipc.profiles.test>>);
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: "Test" }));
    const alert = await within(form).findByRole("alert");
    expect(alert).toHaveTextContent(message.trim());
    expect(within(form).queryByRole("status")).toBeNull();
    await user.click(within(alert).getByRole("button", { name: "Show more" }));
    expect(within(alert).getByRole("button", { name: "Show less" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });
});

describe("ConnectionDialog — form", () => {
  it("Connect saves, then connects the saved profile (↩ in a field does the same)", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const connect = vi.spyOn(ipc.connections, "connect");
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({
      prefill: parseConnectionUrl("mysql://root@127.0.0.1/shop?name=Shop%20copy"),
    });
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    await user.type(within(form).getByLabelText("Database"), "{Enter}");
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    const saved = await save.mock.results[0]!.value;
    expect(connect).toHaveBeenCalledWith(saved.id);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await vi.waitFor(() => expect(useUiStore.getState().view).toBe("workspace"));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("keeps an open workspace on Connect after a host edit and explains how to use the new source", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    const save = vi.spyOn(ipc.profiles, "save").mockImplementation(async ({ profile }) => profile);
    useConnectionsStore.getState().add({
      connectionId: "c1",
      profileId: "p-local-pg",
      name: "Local Postgres",
      color: "blue",
      driver: "postgres",
      serverVersion: "17",
      currentDatabase: "tabler_dev",
      currentUser: "tabler",
      tunnel: null,
      readOnly: false,
    });
    useConnectionsStore.setState({ activeId: null });
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.clear(within(form).getByLabelText("Host"));
    await user.type(within(form).getByLabelText("Host"), "revised.example.test");
    await user.click(within(form).getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c1"));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ host: "revised.example.test" }),
      }),
      true,
    );
    expect(connect).not.toHaveBeenCalled();
    expect(toast.message).toHaveBeenCalledWith("Connection updated", {
      description: expect.stringContaining(
        "Create a separate connection to use a different source",
      ),
    });
  });

  it("a URL prefill skips the picker and keeps the URL's password for the Keychain", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({
      prefill: parseConnectionUrl(
        "postgresql://app:s3cret@db.example.com:6543/shop?name=Shop&sslmode=require",
      ),
    });
    const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
    expect(within(form).getByLabelText("Name")).toHaveValue("Shop");
    expect(within(form).getByLabelText("Host")).toHaveValue("db.example.com");
    expect(within(form).getByLabelText("Port")).toHaveValue("6543");
    expect(within(form).getByLabelText("User")).toHaveValue("app");
    expect(within(form).getByLabelText("Database")).toHaveValue("shop");
    expect(within(form).getByLabelText("SSL mode")).toHaveTextContent("require");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({
      password: "s3cret",
      profile: { host: "db.example.com", port: 6543, database: "shop", ssl: "require" },
    });
  });

  it("edits an existing profile in place: tag, colour and driver as selects/swatches", async () => {
    renderDialog({ profile: STAGING });
    const form = await screen.findByRole("dialog", { name: "Edit Staging via SSH" });
    expect(within(form).queryByRole("radiogroup", { name: "Database" })).toBeNull();
    expect(within(form).getByLabelText("Tag")).toHaveTextContent("Staging");
    expect(within(form).getByLabelText("Driver")).toHaveTextContent("PostgreSQL");
    expect(within(form).getByRole("radio", { name: "purple" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(within(form).getByRole("button", { name: "Connect" })).toHaveAttribute("type", "submit");
  });

  describe("TablePlus tag menu parity", () => {
    beforeEach(() => resetCustomTags([], true));
    afterEach(() => resetCustomTags());

    it("uses TablePlus's built-in order and lets a profile clear its tag", async () => {
      const user = userEvent.setup();
      const profile = {
        ...SQLITE,
        options: { ...SQLITE.options, tag: "testing" },
      };
      const save = vi.spyOn(ipc.profiles, "save");
      renderDialog({ profile });

      const form = await screen.findByRole("dialog", { name: /^Edit / });
      const tag = within(form).getByRole("combobox", { name: "Tag" });
      tag.focus();
      await user.keyboard("{Enter}");
      const options = await screen.findAllByRole("option");
      expect(options.map((option) => option.textContent?.trim())).toEqual([
        "Local",
        "Testing",
        "Staging",
        "Development",
        "Production",
        "No tag",
        "Edit Tags…",
      ]);
      await user.keyboard("{Escape}");

      await choose(user, form, "Tag", "No tag");
      await user.click(within(form).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0]?.[0].profile.options.tag).toBeNull();
      expect(tag).toHaveTextContent("No tag");
    });

    it("keeps custom names that resemble select sentinels as ordinary tags", async () => {
      const noTagName = "__tabler.no-tag__";
      const editTagsName = "__tabler.edit-tags__";
      resetCustomTags(
        [noTagName, editTagsName].map((name) => ({ name, color: "blue" })),
        true,
      );
      const user = userEvent.setup();
      const profile = seedExistingProfile({
        ...SQLITE,
        id: "p-tag-sentinel-like",
        options: { ...SQLITE.options, tag: noTagName },
      });
      const save = vi.spyOn(ipc.profiles, "save");
      renderDialog({ profile });

      const form = await screen.findByRole("dialog", { name: /^Edit / });
      const tag = within(form).getByRole("combobox", { name: "Tag" });
      expect(tag).toHaveTextContent(noTagName);
      await choose(user, form, "Tag", editTagsName);
      expect(tag).toHaveTextContent(editTagsName);
      expect(screen.queryByRole("dialog", { name: "Edit Tags" })).toBeNull();

      await user.click(within(form).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0]?.[0].profile.options.tag).toBe(editTagsName);
    });
  });

  it("Over SSH reveals the tunnel fields inline and validates them", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const toggle = within(form).getByRole("button", { name: "Over SSH" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(within(form).queryByLabelText("SSH host")).toBeNull();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    const ssh = within(form).getByRole("region", { name: "SSH tunnel" });
    await vi.waitFor(() => expect(within(ssh).getByLabelText("SSH host")).toHaveFocus());
    expect(within(ssh).getByLabelText("Private key")).toHaveAttribute(
      "placeholder",
      "Leave empty to use ~/.ssh/config",
    );
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(within(ssh).getByText("SSH host is required")).toBeInTheDocument();
    // User and key may come from ~/.ssh/config.
    expect(within(ssh).queryByText(/SSH user is required/)).toBeNull();
    expect(save).not.toHaveBeenCalled();
    await user.type(within(ssh).getByLabelText("SSH host"), "bastion");
    await user.type(within(ssh).getByLabelText("Local port"), "15432");
    await user.type(within(ssh).getByLabelText("Keep-alive interval (s)"), "20");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.ssh).toMatchObject({
      host: "bastion",
      user: "",
      localPort: 15432,
      keepaliveSecs: 20,
    });
  });

  it("Advanced holds read-only, time zone and timeout, and opens itself on an invalid value", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const advanced = within(form).getByRole("button", { name: "Advanced" });
    expect(advanced).toHaveAttribute("aria-expanded", "false");
    expect(within(form).queryByLabelText("Read-only")).toBeNull();
    await user.click(advanced);
    expect(within(form).getByLabelText("Read-only")).not.toBeChecked();
    expect(within(form).getByLabelText("Time zone")).toBeInTheDocument();
    await user.type(within(form).getByLabelText("Connect timeout"), "soon");
    await user.click(advanced);
    expect(within(form).queryByLabelText("Connect timeout")).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByText("Must be a number")).toBeInTheDocument();
    expect(advanced).toHaveAttribute("aria-expanded", "true");
    expect(save).not.toHaveBeenCalled();
  });

  it("a Safe Mode connection asks for its password before Read-only is turned off", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    render(<SafetyHost />);
    const pg = SEED_PROFILES.find((p) => p.id === "p-local-pg")!;
    renderDialog({
      profile: { ...pg, options: { ...pg.options, safeMode: "safe", readOnly: true } },
    });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    await user.click(within(form).getByLabelText("Read-only"));
    await user.click(within(form).getByRole("button", { name: "Save" }));
    let prompt = await screen.findByRole("alertdialog", {
      name: /^Enter the password of Local Postgres( : [^ ]+)? to continue$/,
    });
    expect(prompt).toHaveTextContent("Turning off Read-only.");
    await user.click(within(prompt).getByRole("button", { name: "Cancel" }));
    const saveButton = await within(form).findByRole("button", { name: "Save" });
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(saveButton).toBeEnabled();
    });
    expect(save).not.toHaveBeenCalled();

    await user.click(saveButton);
    prompt = await screen.findByRole("alertdialog");
    // The mock backend stores "secret" for this profile.
    await user.type(within(prompt).getByLabelText("Password"), "secret{Enter}");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.options.readOnly).toBe(false);
  });

  it("SQLite profiles show the database file with Choose… and New…", async () => {
    renderDialog({ profile: SQLITE });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    expect(within(form).getByLabelText("Database file")).toHaveValue(SQLITE.sqlitePath);
    expect(within(form).getByRole("button", { name: "Choose…" })).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: /New…/ })).toBeInTheDocument();
    expect(within(form).queryByLabelText("Host")).toBeNull();
  });

  it("Test shows the server version and latency", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await vi.waitFor(() =>
      expect(within(form).getByRole("status")).toHaveTextContent(/PostgreSQL.* · 12 ms$/),
    );
  });
});

describe("ConnectionDialog — TablePlus parity", () => {
  const PG = SEED_PROFILES[0]!;

  it.each(["root", "postgres", ""])(
    "preserves an explicitly edited user (%s) across driver changes",
    async (name) => {
      const user = userEvent.setup();
      renderDialog();
      const picker = await screen.findByRole("dialog", { name: "New Connection" });
      await user.dblClick(within(picker).getByRole("radio", { name: "PostgreSQL" }));
      const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
      const field = within(form).getByLabelText("User");
      await user.clear(field);
      if (name) await user.type(field, name);
      await choose(user, form, "Driver", "MySQL / MariaDB");
      expect(field).toHaveValue(name);
      await choose(user, form, "Driver", "PostgreSQL");
      expect(field).toHaveValue(name);
    },
  );

  it("Test saves the connection first and keeps the form open", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const test = vi.spyOn(ipc.profiles, "test");
    const user = userEvent.setup();
    const { onOpenChange, onSaved } = renderDialog({
      prefill: parseConnectionUrl("mysql://root@127.0.0.1/shop?name=Shop"),
    });
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await vi.waitFor(() =>
      expect(within(form).getByRole("status")).toHaveTextContent(/MySQL 9\.6\.0/),
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(test).toHaveBeenCalledTimes(1);
    expect(save.mock.invocationCallOrder[0]!).toBeLessThan(test.mock.invocationCallOrder[0]!);
    const saved = await save.mock.results[0]!.value;
    expect(test.mock.calls[0]![0].profile.id).toBe(saved.id);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: "Shop" }));
    expect(onOpenChange).not.toHaveBeenCalled();
    // A later Save updates the same connection.
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Connection updated"));
    expect(save.mock.calls[1]![0].profile.id).toBe(saved.id);
  });

  it("reuses the Test password for Connect after reviewing unchanged Bootstrap commands", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const test = vi.spyOn(ipc.profiles, "test");
    const connect = vi.spyOn(ipc.connections, "connect");
    const user = userEvent.setup();
    const startupSql = "SET jit = off;\r\nSET application_name = 'QA';";
    renderDialog({
      profile: seedExistingProfile({
        ...PG,
        id: "p-ask-pg",
        name: "Ask PG",
        options: { ...PG.options, startupSql },
      }),
    });
    const form = await screen.findByRole("dialog", { name: "Edit Ask PG" });
    await user.type(within(form).getByLabelText("Password"), "typed");
    await choose(user, form, "Password storage", "Ask every time");
    expect(within(form).getByLabelText("Password")).toBeDisabled();
    expect(within(form).getByLabelText("Password")).toHaveValue("");
    expect(within(form).getByText(/Asked on every connect/)).toBeInTheDocument();

    await user.click(within(form).getByRole("button", { name: "Test" }));
    const prompt = await screen.findByRole("dialog", { name: "Password for Ask PG" });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({
      password: null,
      profile: { options: { passwordMode: "ask", startupSql } },
    });
    await user.type(within(prompt).getByLabelText("Password"), "s3cret{Enter}");
    await vi.waitFor(() =>
      expect(within(form).getByRole("status")).toHaveTextContent(/PostgreSQL/),
    );
    expect(test.mock.calls[0]![0].password).toBe("s3cret");

    await user.click(within(form).getByRole("button", { name: /Bootstrap commands/ }));
    const commands = await screen.findByRole("dialog", { name: "Bootstrap commands" });
    await user.click(within(commands).getByRole("button", { name: /^Save/ }));
    expect(within(form).getByRole("status")).toHaveTextContent(/PostgreSQL/);
    expect(test).toHaveBeenCalledOnce();

    // Connect does not ask again in this dialog session.
    await user.click(within(form).getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0].profile.options.startupSql).toBe(startupSql);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith("p-ask-pg", "s3cret"));
    expect(screen.queryByRole("dialog", { name: "Password for Ask PG" })).toBeNull();
  });

  it("cancelling the password prompt of Test shows nothing", async () => {
    const test = vi.spyOn(ipc.profiles, "test");
    const user = userEvent.setup();
    renderDialog({
      profile: seedExistingProfile({
        ...PG,
        id: "p-ask-2",
        options: { ...PG.options, passwordMode: "ask" },
      }),
    });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    expect(within(form).getByLabelText("Password storage")).toHaveTextContent("Ask every time");
    await user.click(within(form).getByRole("button", { name: "Test" }));
    const prompt = await screen.findByRole("dialog", { name: "Password for Local Postgres" });
    await user.click(within(prompt).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() =>
      expect(within(form).getByRole("button", { name: "Test" })).toBeEnabled(),
    );
    expect(test).not.toHaveBeenCalled();
    expect(within(form).queryByRole("status")).toBeNull();
  });

  it("SSL keys: Key… / Cert… / CA Cert… pick files, — clears them, a key needs its cert", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const prompt = vi.spyOn(window, "prompt");
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const keys = within(form).getByRole("group", { name: "SSL keys" });
    expect(
      within(keys)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Key…", "Cert…", "CA Cert…"]);

    prompt.mockReturnValueOnce("/certs/client-key.pem");
    await user.click(within(keys).getByRole("button", { name: "Key…" }));
    expect(within(keys).getByRole("button", { name: "Key… client-key.pem" })).toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(
      await within(form).findByText("Choose the certificate that goes with the key (Cert…)"),
    ).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();

    prompt.mockReturnValueOnce("/certs/client-cert.pem");
    await user.click(within(keys).getByRole("button", { name: "Cert…" }));
    prompt.mockReturnValueOnce("/certs/ca.pem");
    await user.click(within(keys).getByRole("button", { name: "CA Cert…" }));
    await user.click(within(keys).getByRole("button", { name: "Clear CA Cert" }));
    expect(within(keys).getByRole("button", { name: "CA Cert…" })).toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({
      sslCaPath: null,
      options: { sslKeyPath: "/certs/client-key.pem", sslCertPath: "/certs/client-cert.pem" },
    });
  });

  it("lists MySQL's SSL mode names for MySQL and libpq's for PostgreSQL", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES.find((p) => p.id === "p-shop-mysql")! });
    const form = await screen.findByRole("dialog", { name: "Edit Shop MySQL" });
    expect(within(form).getByLabelText("SSL mode")).toHaveTextContent("PREFERRED");
    within(form).getByLabelText("SSL mode").focus();
    await user.keyboard("{Enter}");
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "PREFERRED",
      "DISABLED",
      "REQUIRED",
      "VERIFY-CA",
      "VERIFY-IDENTITY",
    ]);
    await user.click(screen.getByRole("option", { name: "VERIFY-IDENTITY" }));
    // Same stored value as PostgreSQL's verify-full.
    await choose(user, form, "Driver", "PostgreSQL");
    expect(within(form).getByLabelText("SSL mode")).toHaveTextContent("verify-full");
  });

  it("Bootstrap commands… edits the SQL run after login in a modal editor", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: /Bootstrap commands/ }));
    const editor = await screen.findByRole("dialog", { name: "Bootstrap commands" });
    const view = EditorView.findFromDOM(
      within(editor).getByTestId("bootstrap-editor").querySelector(".cm-editor") as HTMLElement,
    )!;
    act(() =>
      view.dispatch({ changes: { from: 0, insert: "SET search_path = app;\nSET jit = off;" } }),
    );
    await user.click(within(editor).getByRole("button", { name: /^Save/ }));
    expect(screen.queryByRole("dialog", { name: "Bootstrap commands" })).toBeNull();
    expect(within(form).getByTestId("bootstrap-summary")).toHaveTextContent(
      "SET search_path = app; (+1 more)",
    );
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.options.startupSql).toBe(
      "SET search_path = app;\nSET jit = off;",
    );
  });

  it("Advanced has TablePlus's safe-mode levels; new connections start from the preference", async () => {
    setPref("defaultSafeMode", "alertNonSelect");
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ prefill: parseConnectionUrl("postgres://app@db/x?name=Safe") });
    const form = await screen.findByRole("dialog", { name: "New PostgreSQL Connection" });
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    const select = within(form).getByRole("combobox", { name: "Safe mode" });
    expect(select).toHaveTextContent("Alert Mode 2");
    select.focus();
    await user.keyboard("{Enter}");
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "Silent Mode · No confirmation",
      "Alert Mode 1 · Confirm every query",
      "Alert Mode 2 · Confirm queries that change data",
      "Safe Mode 1 · Verify before every query",
      "Safe Mode 2 · Verify before queries that change data",
    ]);
    await user.click(screen.getByRole("option", { name: /^Safe Mode 1/ }));
    expect(
      within(form).getByText("Require verification before sending queries to the server"),
    ).toBeInTheDocument();
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.options.safeMode).toBe("safe");
  });
});

describe("ConnectionDialog — IAM command and MySQL socket", () => {
  const PG = SEED_PROFILES[0]!;
  const SHOP = SEED_PROFILES.find((p) => p.id === "p-shop-mysql")!;
  const IAM = "aws rds generate-db-auth-token --hostname db --port 5432 --username app";

  it("Command Line (IAM authentication) asks for the command instead of a password", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const test = vi.spyOn(ipc.profiles, "test");
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    expect(within(form).queryByLabelText("Command")).toBeNull();
    await choose(user, form, "Password storage", "Command Line (IAM authentication)");
    expect(within(form).getByLabelText("Password")).toBeDisabled();
    expect(within(form).getByLabelText("Password")).toHaveAttribute(
      "placeholder",
      "From the command",
    );
    const command = within(form).getByLabelText("Command");
    expect(
      within(form).getByText(
        "Uses cmd.exe by default (one line), or the shell configured in SHELL. The command has 30 seconds and its output is used as the password.",
      ),
    ).toBeInTheDocument();
    expect(command).toHaveAttribute(
      "placeholder",
      expect.stringContaining("aws rds generate-db-auth-token"),
    );
    await user.click(within(form).getByRole("button", { name: "Test" }));
    expect(
      await within(form).findByText("Enter the command that prints the password"),
    ).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();

    await user.type(command, IAM);
    await user.click(within(form).getByRole("button", { name: "Test" }));
    await vi.waitFor(() =>
      expect(within(form).getByRole("status")).toHaveTextContent(/PostgreSQL/),
    );
    const input = save.mock.calls[0]![0];
    expect(input.profile.options).toMatchObject({ passwordMode: "command", passwordCommand: IAM });
    expect(input.password).toBeNull();
    // The test needs no typed password: the backend runs the command.
    expect(test.mock.calls[0]![0].password).toBeNull();
  });

  it("MySQL Use socket swaps Host / Port for the socket path, which goes over SSH as the server's", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: SHOP });
    const form = await screen.findByRole("dialog", { name: "Edit Shop MySQL" });
    expect(within(form).getByLabelText("Host")).toBeInTheDocument();
    await user.click(within(form).getByRole("checkbox", { name: "Use socket" }));
    expect(within(form).queryByLabelText("Host")).toBeNull();
    expect(within(form).queryByLabelText("Port")).toBeNull();
    const socket = within(form).getByLabelText("Socket");
    expect(socket).toHaveAttribute("placeholder", "/tmp/mysql.sock");

    // Over SSH the path is the SSH server's: its usual places are the hint, and it must be full.
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    await user.type(within(form).getByLabelText("SSH host"), "bastion");
    expect(socket).toHaveAttribute("placeholder", "/var/run/mysqld/mysqld.sock");
    expect(within(form).getByText(/socket file on the SSH server/)).toBeInTheDocument();
    await user.type(socket, "~/mysql.sock");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByText(/enter its full path/)).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();

    await user.clear(socket);
    await user.type(socket, "/run/mysqld/mysqld.sock");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({
      ssh: { host: "bastion" },
      options: { useSocket: true, socketPath: "/run/mysqld/mysqld.sock" },
    });

    // Without a path: the backend tries the usual places on the server.
    await user.clear(socket);
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0].profile).toMatchObject({
      ssh: { host: "bastion" },
      options: { useSocket: true, socketPath: null },
    });
  });

  it("only MySQL offers Use socket", async () => {
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    expect(within(form).queryByRole("checkbox", { name: "Use socket" })).toBeNull();
  });
});

describe("ConnectionDialog — groups", () => {
  it("a prefill without a driver (New ▸ Connection in this group…) starts at the driver picker", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ prefill: { values: { group: "Clients / Acme" }, password: null } });
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    await user.click(within(picker).getByRole("radio", { name: /MySQL/ }));
    await user.click(within(picker).getByRole("button", { name: "Create" }));
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    expect(within(form).getByLabelText("Group")).toHaveValue("Clients / Acme");
    expect(within(form).getByLabelText("Port")).toHaveValue("3306");
    await user.type(within(form).getByLabelText("Name"), "Acme");
    await user.type(within(form).getByLabelText("User"), "root");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({
      driver: "mysql",
      group: "Clients / Acme",
    });
  });

  it("the Group field suggests existing group paths and still takes free text", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: SEED_PROFILES[0]! });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const group = within(form).getByRole("combobox", { name: "Group" });
    await user.clear(group);
    const list = await screen.findByRole("listbox", { name: "Groups" });
    const all = within(list)
      .getAllByRole("option")
      .map((o) => o.getAttribute("title"));
    expect(all).toEqual(expect.arrayContaining(["Local", "Staging"]));

    // Typing filters; ↓ ↩ picks (without submitting the form).
    await user.type(group, "stag");
    const filtered = within(await screen.findByRole("listbox", { name: "Groups" }))
      .getAllByRole("option")
      .map((o) => o.getAttribute("title"));
    expect(filtered).toEqual(["Staging"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(group).toHaveValue("Staging");
    expect(screen.queryByRole("listbox", { name: "Groups" })).toBeNull();
    expect(save).not.toHaveBeenCalled();

    // Esc closes the list, not the dialog.
    await user.clear(group);
    expect(await screen.findByRole("listbox", { name: "Groups" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "Groups" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Edit Local Postgres" })).toBeInTheDocument();

    // A new nested path, normalised on save; longer than 200 characters is refused.
    await user.type(group, `${"x".repeat(201)}`);
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(
      await within(form).findByText("Use at most 200 characters for the group path"),
    ).toBeInTheDocument();
    await user.clear(group);
    await user.type(group, "Clients/ Acme /Prod");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.group).toBe("Clients / Acme / Prod");
  });

  it.each([
    { refresh: "moves the selected group", keep: true },
    { refresh: "removes the selected group", keep: false },
  ])("keeps the Group field safe when a refresh $refresh", async ({ keep }) => {
    const user = userEvent.setup();
    const save = vi.spyOn(ipc.profiles, "save");
    const reviewed = { path: "Beta QA", icon: null, image: null };
    const inserted = { path: "Alpha QA", icon: null, image: null };
    const { qc } = renderDialog({
      profile: SEED_PROFILES[0]!,
      windowMode: true,
      storedGroups: [reviewed],
    });
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    const group = await screen.findByRole("combobox", { name: "Group" });
    await user.clear(group);
    const previous = await screen.findByRole("option", { name: reviewed.path });
    await user.keyboard("{ArrowDown}");
    expect(previous).toHaveAttribute("aria-selected", "true");

    act(() => qc.setQueryData(groupKeys.all, keep ? [inserted, reviewed] : [inserted]));
    await screen.findByRole("option", { name: inserted.path });
    await user.keyboard("{Enter}");
    expect(group).toHaveValue(keep ? reviewed.path : "");
    expect(group).toHaveFocus();
    expect(save).not.toHaveBeenCalled();

    if (!keep) {
      await user.keyboard("{ArrowDown}{Enter}");
      expect(group).toHaveValue(inserted.path);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["ArrowDown", "Enter", "Escape"])(
    "keeps the Group draft and suggestions intact on composing %s",
    async (key) => {
      const user = userEvent.setup();
      const save = vi.spyOn(ipc.profiles, "save");
      renderDialog({
        profile: SEED_PROFILES[0]!,
        windowMode: true,
        storedGroups: ["京都 QA", "京都 Team"].map((path) => ({ path, icon: null, image: null })),
      });
      await user.click(screen.getByRole("button", { name: "Advanced" }));
      const group = await screen.findByRole("combobox", { name: "Group" });
      await user.clear(group);
      fireEvent.change(group, { target: { value: "京都" } });
      const list = await screen.findByRole("listbox", { name: "Groups" });
      await user.keyboard("{ArrowDown}");
      const selected = within(list).getByRole("option", { selected: true });

      fireEvent.compositionStart(group);
      fireEvent.keyDown(group, { key, code: key, isComposing: true });
      expect(group).toHaveValue("京都");
      expect(group).toHaveFocus();
      expect(list).toBeInTheDocument();
      expect(selected).toHaveAttribute("aria-selected", "true");
      expect(save).not.toHaveBeenCalled();

      fireEvent.compositionEnd(group, { data: "京都" });
      await user.keyboard(key === "Escape" ? "{Escape}" : "{Enter}");
      expect(group).toHaveValue(key === "Escape" ? "京都" : selected.getAttribute("title"));
      expect(list).not.toBeInTheDocument();
      expect(save).not.toHaveBeenCalled();
    },
  );
});

describe("ConnectionDialog — conn3a options", () => {
  const PG = SEED_PROFILES.find((p) => p.id === "p-local-pg")!;
  const MY = SEED_PROFILES.find((p) => p.driver === "mysql" && !p.ssh)!;

  beforeEach(() => resetCustomTags());

  it("SQLite: encryption key, SQLCipher compatibility and resource file are saved", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: SQLITE });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    expect(within(form).queryByLabelText("SQLCipher compatibility")).toBeNull();
    expect(within(form).queryByLabelText("Resource file")).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    await user.type(within(form).getByLabelText("Encryption key"), "s3cret");
    await choose(user, form, "SQLCipher compatibility", "SQLCipher 3");
    await user.type(within(form).getByLabelText("Resource file"), "~/.sqliterc");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const input = save.mock.calls[0]![0];
    expect(input.password).toBe("s3cret");
    expect(input.profile.options).toMatchObject({
      sqliteCipherCompatibility: 3,
      sqliteResourceFile: "~/.sqliterc",
    });
    await choose(user, form, "Encryption key storage", "No key");
    expect(within(form).queryByLabelText("SQLCipher compatibility")).toBeNull();
  });

  it("SQLite keeps saved advanced settings when Advanced stays collapsed", async () => {
    const profile = seedExistingProfile({
      ...SQLITE,
      id: "p-sqlite-collapsed-advanced",
      options: {
        ...SQLITE.options,
        sqliteCipherCompatibility: 3,
        sqliteResourceFile: "C:\\qa\\keep.sqliterc",
      },
    });
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile });
    const form = await screen.findByRole("dialog", { name: /^Edit / });
    const advanced = within(form).getByRole("button", { name: "Advanced" });
    expect(advanced).toHaveAttribute("aria-expanded", "false");
    expect(within(form).queryByLabelText("SQLCipher compatibility")).toBeNull();
    expect(within(form).queryByLabelText("Resource file")).toBeNull();

    await user.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0].profile.options).toMatchObject({
      sqliteCipherCompatibility: 3,
      sqliteResourceFile: "C:\\qa\\keep.sqliterc",
    });
  });

  it("SQLite: New… with a key creates an encrypted database", async () => {
    const create = vi.spyOn(ipc.profiles, "createSqliteFile");
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/tmp/vault.sqlite");
    const user = userEvent.setup();
    renderDialog({ profile: SQLITE });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    await user.type(within(form).getByLabelText("Encryption key"), "k");
    await user.click(within(form).getByRole("button", { name: /New…/ }));
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith("/tmp/vault.sqlite", "k", null));
    expect(within(form).getByLabelText("Database file")).toHaveValue("/tmp/vault.sqlite");
    prompt.mockRestore();
  });

  it("SQLite: keeps the local and remote paths separate when local file creation finishes", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    const create = vi
      .spyOn(ipc.profiles, "createSqliteFile")
      .mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    vi.spyOn(window, "prompt").mockReturnValue("C:\\scratch\\local.sqlite");
    renderDialog({ profile: SQLITE });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    await user.click(within(form).getByRole("button", { name: "New…" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());

    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    const remote = within(form).getByLabelText("Remote path");
    fireEvent.change(remote, { target: { value: "/srv/data/remote.sqlite" } });
    await act(async () => finish());

    expect(remote).toHaveValue("/srv/data/remote.sqlite");
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    expect(within(form).getByLabelText("Database file")).toHaveValue("C:\\scratch\\local.sqlite");
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    expect(within(form).getByLabelText("Remote path")).toHaveValue("/srv/data/remote.sqlite");
  });

  it("SQLite: ignores the New… encryption key after the form changes profiles", async () => {
    const user = userEvent.setup();
    const create = vi.spyOn(ipc.profiles, "createSqliteFile").mockResolvedValue(undefined);
    vi.spyOn(window, "prompt").mockReturnValue("C:\\scratch\\abandoned.sqlite");
    const options = { ...SQLITE.options, passwordMode: "ask" as const };
    const { replaceProfile } = renderDialog({ profile: { ...SQLITE, options } });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    await user.click(within(form).getByRole("button", { name: "New…" }));
    await screen.findByRole("dialog", { name: "Encryption key of the new database" });
    const id = usePasswordPromptStore.getState().queue[0]!.id;

    replaceProfile({ ...SQLITE, id: "p-replacement", name: "Replacement", options });
    await act(async () => answerPasswordPrompt(id, "fixture-only-key"));

    expect(create).not.toHaveBeenCalled();
  });

  it("SQLite over SSH: a remote path and the upload switch, no local port", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: SQLITE });
    const form = await screen.findByRole("dialog", { name: "Edit Tabler Sample" });
    const localPath = SQLITE.sqlitePath ?? "";
    expect(within(form).getByLabelText("Database file")).toHaveValue(localPath);
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    expect(within(form).getByLabelText("Remote path")).toHaveValue("");
    expect(within(form).getByText(/Enter the path on the SSH server/)).toBeInTheDocument();
    expect(within(form).queryByRole("button", { name: "Choose…" })).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    expect(within(form).getByLabelText("Database file")).toHaveValue(localPath);
    await user.click(within(form).getByRole("button", { name: "Over SSH" }));
    expect(within(form).getByLabelText("Remote path")).toHaveValue("");
    expect(
      within(form).getByRole("checkbox", { name: "Upload changes back on Commit / Disconnect" }),
    ).toBeInTheDocument();
    expect(within(form).queryByLabelText("Local port")).toBeNull();
  });

  it("MySQL Ver. MariaDB uses PREFERRED / ENFORCE / VERIFY-SERVER-CERT; Other options are saved", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: { ...MY, ssl: "disable" } });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    await choose(user, form, "Ver.", "MariaDB");
    // DISABLED is not in the MariaDB list: PREFERRED.
    expect(within(form).getByRole("combobox", { name: "SSL mode" })).toHaveTextContent("PREFERRED");
    within(form).getByRole("combobox", { name: "SSL mode" }).focus();
    await user.keyboard("{Enter}");
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["PREFERRED", "ENFORCE", "VERIFY-SERVER-CERT"]);
    await user.click(screen.getByRole("option", { name: "ENFORCE" }));
    await user.click(within(form).getByRole("button", { name: /Other Options/ }));
    await user.click(
      screen.getByRole("menuitemcheckbox", { name: "Enable LOAD DATA LOCAL INFILE" }),
    );
    expect(within(form).getByTestId("other-options-summary")).toHaveTextContent(
      "Enable LOAD DATA LOCAL INFILE",
    );
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({
      ssl: "require",
      options: { mysqlVersion: "mariadb", mysqlLocalInfile: true, mysqlCleartextPlugin: null },
    });
  });

  it("PostgreSQL: DIRECT needs a strict SSL mode; channel binding, parameters and encoding are saved", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: { ...PG, ssl: "prefer" } });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await choose(user, form, "SSL negotiation", "Direct");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(await within(form).findByText(/DIRECT needs the SSL mode require/)).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    await choose(user, form, "SSL mode", "require");
    await user.click(within(form).getByRole("button", { name: /Other Options/ }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Disable channel binding" }));
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    await user.type(within(form).getByLabelText("Encoding"), "LATIN1");
    await user.type(within(form).getByLabelText("Parameters"), "statement_timeout=5000");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.options).toMatchObject({
      pgSslNegotiation: "direct",
      pgDisableChannelBinding: true,
      pgParams: "statement_timeout=5000",
      encoding: "LATIN1",
    });
  });

  it("Bootstrap commands… also holds the shell script run before connecting", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await user.click(within(form).getByRole("button", { name: /Bootstrap commands/ }));
    const editor = await screen.findByRole("dialog", { name: "Bootstrap commands" });
    await user.click(within(editor).getByRole("tab", { name: "Shell script" }));
    await user.type(
      within(editor).getByRole("textbox", { name: "Shell script, run before connecting" }),
      "cloud-sql-proxy &",
    );
    await user.click(within(editor).getByRole("button", { name: /^Save/ }));
    expect(within(form).getByTestId("bootstrap-script-summary")).toHaveTextContent("shell script");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.options.bootstrapScript).toBe("cloud-sql-proxy &");
  });

  it("names Windows Credential Manager in both password storage dropdowns", async () => {
    const user = userEvent.setup();
    renderDialog({
      profile: { ...STAGING, ssh: { ...STAGING.ssh!, auth: "password", keyPath: null } },
    });
    const form = await screen.findByRole("dialog", { name: `Edit ${STAGING.name}` });
    for (const label of ["Password storage", "SSH password storage"]) {
      within(form).getByRole("combobox", { name: label }).focus();
      await user.keyboard("{Enter}");
      expect(
        await screen.findByRole("option", { name: "Store in Windows Credential Manager" }),
      ).toBeInTheDocument();
      await user.keyboard("{Escape}");
    }
  });

  it("SSH password storage: Ask every time sends no stored password", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({
      profile: { ...STAGING, ssh: { ...STAGING.ssh!, auth: "password", keyPath: null } },
    });
    const form = await screen.findByRole("dialog", { name: `Edit ${STAGING.name}` });
    await choose(user, form, "SSH password storage", "Ask every time");
    expect(within(form).getByLabelText("SSH password")).toBeDisabled();
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.ssh?.passwordMode).toBe("ask");
    expect(save.mock.calls[0]![0].sshPassword).toBeNull();
  });

  it("Status color presets use one Tab stop and wrap through the palette with arrows", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: PG, windowMode: true });
    const form = screen.getByRole("main");
    const name = within(form).getByRole("textbox", { name: "Name" });
    const group = within(form).getByRole("radiogroup", { name: "Status color" });
    const colors = within(group).getAllByRole("radio");
    const selected = colors.find((color) => color.getAttribute("aria-checked") === "true")!;
    const first = colors[0]!;
    const last = colors.at(-1)!;

    expect(name).toHaveFocus();
    expect(selected).toHaveAttribute("tabindex", "0");
    expect(colors.filter((color) => color.tabIndex === 0)).toHaveLength(1);
    await user.tab();
    expect(selected).toHaveFocus();

    const next = colors[(colors.indexOf(selected) + 1) % colors.length]!;
    await user.keyboard("{ArrowRight}");
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute("aria-checked", "true");
    expect(selected).toHaveAttribute("tabindex", "-1");

    await user.keyboard("{End}");
    expect(last).toHaveFocus();
    expect(last).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowRight}");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowLeft}");
    expect(last).toHaveFocus();
    await user.tab();
    expect(within(form).getByRole("button", { name: "Custom…" })).toHaveFocus();
  });

  it("Status color ▸ Custom…: a hex colour is saved with the connection", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const custom = within(form).getByRole("button", { name: "Custom…" });
    await user.click(custom);
    await user.type(await screen.findByLabelText("Hex"), "#12ab34{Enter}");
    expect(custom).toHaveAttribute("aria-pressed", "true");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile.color).toBe("#12ab34");
  });

  it("returns focus to Tag when Escape closes Edit Tags from an existing connection", async () => {
    resetCustomTags([{ name: "QA", color: "teal" }], true);
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: PG, windowMode: true });
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Still editing this connection");
    await choose(user, document.body, "Tag", "QA");
    await choose(user, document.body, "Tag", "Edit Tags…");
    await screen.findByRole("dialog", { name: "Edit Tags" });

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Tags" })).toBeNull());
    const tag = screen.getByRole("combobox", { name: "Tag" });
    await waitFor(() => expect(tag).toHaveFocus());
    expect(tag).toHaveTextContent("QA");
    expect(name).toHaveValue("Still editing this connection");
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("option", { name: "Edit Tags…" })).toBeVisible();
  });

  it("custom tags: the Tag menu lists them and Edit Tags… adds one", async () => {
    const initial = [{ name: "QA", color: "teal" }];
    resetCustomTags(initial, true);
    const readSettings = vi.spyOn(ipc.settings, "get");
    const saveTags = vi
      .spyOn(ipc.settings, "saveConnectionTags")
      .mockImplementation(async (_expected, tags) => {
        readSettings.mockResolvedValue({ [TAGS_SETTING]: tags });
        return true;
      });
    const user = userEvent.setup();
    renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    await choose(user, form, "Tag", "QA");
    expect(within(form).getByRole("combobox", { name: "Tag" })).toHaveTextContent("QA");
    await choose(user, form, "Tag", "Edit Tags…");
    const tags = await screen.findByRole("dialog", { name: "Edit Tags" });
    await user.click(within(tags).getByRole("button", { name: "Add Tag" }));
    const names = within(tags).getAllByLabelText("Tag name");
    await user.type(names[names.length - 1]!, "Production");
    expect(within(tags).getByRole("alert")).toHaveTextContent("is a built-in tag");
    await user.clear(names[names.length - 1]!);
    await user.type(names[names.length - 1]!, "Demo");
    await user.click(within(tags).getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(saveTags).toHaveBeenCalledExactlyOnceWith(
        initial,
        [...initial, expect.objectContaining({ name: "Demo" })],
        [],
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Tags" })).toBeNull());
    const tag = within(form).getByRole("combobox", { name: "Tag" });
    await waitFor(() => expect(tag).toHaveFocus());
    expect(tag).toHaveTextContent("QA");
  });

  it("keeps the connection and tag drafts while retrying a failed tag save", async () => {
    const initial = [{ name: "QA", color: "teal" }];
    resetCustomTags(initial, true);
    const readSettings = vi.spyOn(ipc.settings, "get");
    const saveTags = vi
      .spyOn(ipc.settings, "saveConnectionTags")
      .mockRejectedValueOnce(new Error("Temporary settings failure"))
      .mockImplementationOnce(async (_expected, tags) => {
        readSettings.mockResolvedValue({ [TAGS_SETTING]: tags });
        return true;
      });
    const saveProfile = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({ profile: PG });
    const form = await screen.findByRole("dialog", { name: "Edit Local Postgres" });
    const profileName = within(form).getByRole("textbox", { name: "Name" });
    await user.clear(profileName);
    await user.type(profileName, "Connection draft");
    await choose(user, form, "Tag", "QA");
    const selectedTag = within(form).getByRole("combobox", { name: "Tag" });
    await choose(user, form, "Tag", "Edit Tags…");
    const tags = await screen.findByRole("dialog", { name: "Edit Tags" });
    const tagName = within(tags).getByRole("textbox", { name: "Tag name" });
    await user.clear(tagName);
    await user.type(tagName, "QA Review");
    const save = within(tags).getByRole("button", { name: "Save" });

    await user.click(save);
    await waitFor(() => expect(saveTags).toHaveBeenCalledOnce());
    await waitFor(() => expect(save).toBeEnabled());
    expect(tagName).toHaveValue("QA Review");
    expect(profileName).toHaveValue("Connection draft");
    expect(selectedTag).toHaveTextContent("QA");

    await user.click(save);
    await waitFor(() => expect(tags).not.toBeInTheDocument());
    const expected = [initial, [{ name: "QA Review", color: "teal" }], [["QA", "QA Review"]]];
    expect(saveTags.mock.calls).toEqual([expected, expected]);
    expect(selectedTag).toHaveTextContent("QA Review");
    await waitFor(() => expect(selectedTag).toHaveFocus());
    expect(profileName).toHaveValue("Connection draft");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(saveProfile).not.toHaveBeenCalled();
  });

  it("uses the latest saved tag without losing edits made while saving an untouched tag", async () => {
    resetCustomTags(
      [
        { name: "QA", color: "teal" },
        { name: "QA Renamed", color: "teal" },
      ],
      true,
    );
    const profile = { ...PG, options: { ...PG.options, tag: "QA" } };
    const read = vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    let finish: (() => void) | undefined;
    const save = vi
      .spyOn(ipc.profiles, "save")
      .mockImplementationOnce(
        ({ profile: submitted }) =>
          new Promise((resolve) => {
            finish = () => {
              const saved = { ...submitted, options: { ...submitted.options, tag: "QA Renamed" } };
              read.mockResolvedValue(saved);
              resolve(saved);
            };
          }),
      )
      .mockImplementationOnce(async ({ profile: submitted }) => submitted);
    const { onOpenChange, onSaved } = renderDialog({ profile, windowMode: true });
    const name = await screen.findByRole("textbox", { name: "Name" });
    const database = screen.getByLabelText("Database");
    const tag = screen.getByRole("combobox", { name: "Tag" });
    await waitFor(() => expect(tag).toHaveTextContent(/^QA$/));
    fireEvent.change(name, { target: { value: "Submitted name" } });

    try {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const submitted = expect.objectContaining({
        profile: expect.objectContaining({
          id: profile.id,
          name: "Submitted name",
          options: expect.objectContaining({ tag: "QA" }),
        }),
      });
      await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(submitted, true));
      fireEvent.change(name, { target: { value: "Newer name" } });
      fireEvent.change(database, { target: { value: "newer_database" } });
      await act(async () => finish?.());

      expect(onSaved).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: profile.id,
          name: "Submitted name",
          options: expect.objectContaining({ tag: "QA Renamed" }),
        }),
      );
      await waitFor(() => expect(tag).toHaveTextContent(/^QA Renamed$/));
      expect(name).toHaveValue("Newer name");
      expect(database).toHaveValue("newer_database");
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
      expect(save).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          profile: expect.objectContaining({
            name: "Newer name",
            database: "newer_database",
            options: expect.objectContaining({ tag: "QA Renamed" }),
          }),
        }),
        true,
      );
    } finally {
      await act(async () => finish?.());
    }
  });

  it("refreshes only an untouched tag on an external profile change and saves an explicit choice", async () => {
    resetCustomTags(
      [
        { name: "QA", color: "teal" },
        { name: "QA Renamed", color: "teal" },
      ],
      true,
    );
    const profile = { ...PG, options: { ...PG.options, tag: "QA" } };
    const read = vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    const save = vi.spyOn(ipc.profiles, "save").mockImplementation(async ({ profile }) => profile);
    const listen = vi.spyOn(events, "listenEvent");
    const user = userEvent.setup();
    renderDialog({ profile, windowMode: true });
    const name = await screen.findByRole("textbox", { name: "Name" });
    const database = screen.getByLabelText("Database");
    const subscription = listen.mock.calls.findIndex(([event]) => event === "profile:changed");
    await listen.mock.results[subscription]?.value;
    await act(async () => {
      fireEvent.change(name, { target: { value: "Local name" } });
      fireEvent.change(database, { target: { value: "local_database" } });
    });
    const external = {
      ...profile,
      name: "Remote name",
      database: "remote_database",
      options: { ...profile.options, tag: "QA Renamed" },
    };
    read.mockResolvedValue(external);
    const readsBefore = read.mock.calls.length;
    await act(async () => mockEmit("profile:changed", "some-other-profile"));
    expect(read).toHaveBeenCalledTimes(readsBefore);

    await act(async () => mockEmit("profile:changed", profile.id));
    await expectSelectedTag(user, "QA Renamed");
    expect(name).toHaveValue("Local name");
    expect(database).toHaveValue("local_database");

    await choose(user, document.body, "Tag", "Testing");
    read.mockResolvedValue({ ...external, options: { ...external.options, tag: "Renamed again" } });
    await act(async () => mockEmit("profile:changed", profile.id));
    await expectSelectedTag(user, "Testing");
    expect(name).toHaveValue("Local name");
    expect(database).toHaveValue("local_database");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          profile: expect.objectContaining({
            name: "Local name",
            database: "local_database",
            options: expect.objectContaining({ tag: "testing" }),
          }),
        }),
      ),
    );
  });
});

describe("ConnectionDialog — Import from URL, Ver. and timeout", () => {
  const MY = SEED_PROFILES.find((p) => p.driver === "mysql" && !p.ssh)!;

  beforeEach(() => useConnectionDialog.setState({ open: false, urlOpen: false }));

  it("the driver step has Import from URL…: it closes the sheet and opens the URL dialog", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog();
    const picker = await screen.findByRole("dialog", { name: "New Connection" });
    expect(useConnectionDialog.getState().urlOpen).toBe(false);
    await user.click(within(picker).getByRole("button", { name: "Import from URL…" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(useConnectionDialog.getState().urlOpen).toBe(true);
  });

  it("the form of a new connection has it too; editing an existing connection does not", async () => {
    const user = userEvent.setup();
    const { onOpenChange } = renderDialog({
      prefill: parseConnectionUrl("mysql://app@db.example.com/shop"),
    });
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    await user.click(within(form).getByRole("button", { name: "Import from URL…" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(useConnectionDialog.getState().urlOpen).toBe(true);
  });

  it("an existing connection's sheet has no Import from URL…", async () => {
    renderDialog({ profile: MY });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    expect(within(form).queryByRole("button", { name: "Import from URL…" })).toBeNull();
    expect(useConnectionDialog.getState().urlOpen).toBe(false);
  });

  it("Ver. SingleStore DB uses the MariaDB-style SSL list and is saved", async () => {
    const save = vi.spyOn(ipc.profiles, "save");
    const user = userEvent.setup();
    renderDialog({ profile: { ...MY, ssl: "disable" } });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    await choose(user, form, "Ver.", "SingleStore DB");
    // DISABLED is not in this list: PREFERRED.
    expect(within(form).getByRole("combobox", { name: "SSL mode" })).toHaveTextContent("PREFERRED");
    within(form).getByRole("combobox", { name: "SSL mode" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "PREFERRED",
      "ENFORCE",
      "VERIFY-SERVER-CERT",
    ]);
    await user.click(screen.getByRole("option", { name: "VERIFY-SERVER-CERT" }));
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({
      ssl: "verify-full",
      options: { mysqlVersion: "singlestore" },
    });
  });

  it("Ver. Old MySQL shows what changes for TLS; the other versions show nothing", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: { ...MY, ssl: "require" } });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    const note = /TLS 1\.0 and 1\.1 servers are supported/;
    expect(within(form).queryByText(note)).toBeNull();
    await choose(user, form, "Ver.", "Old MySQL (5.x)");
    expect(within(form).getByText(note)).toHaveTextContent("Key… / Cert…");
    await choose(user, form, "Ver.", "MariaDB");
    expect(within(form).queryByText(note)).toBeNull();
    await choose(user, form, "Ver.", "SingleStore DB");
    expect(within(form).queryByText(note)).toBeNull();
  });

  it("VERIFY-CA says the host name is not checked (VERIFY-IDENTITY checks it)", async () => {
    renderDialog({ profile: { ...MY, ssl: "verify-ca" } });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    const hint = within(form).getByText(/Checks the certificate chain/);
    expect(hint).toHaveTextContent("but not the host name");
    expect(hint).toHaveTextContent("VERIFY-IDENTITY checks the name too");
    expect(within(form).queryByText(/also checks the host name/)).toBeNull();
  });

  it("the connect timeout field says an empty value means 60 seconds", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: MY });
    const form = await screen.findByRole("dialog", { name: `Edit ${MY.name}` });
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    expect(within(form).getByText("Seconds; empty means 60")).toBeInTheDocument();
    expect(within(form).queryByText(/empty means 15/)).toBeNull();
  });

  it("moves focus into Advanced when its disclosure opens", async () => {
    const user = userEvent.setup();
    renderDialog({ profile: SQLITE, windowMode: true });
    const advanced = await screen.findByRole("button", { name: "Advanced" });
    await user.click(advanced);

    const group = await screen.findByRole("combobox", { name: "Group" });
    await waitFor(() => expect(group).toHaveFocus());
    await user.keyboard("{Tab}");
    expect(screen.getByRole("combobox", { name: "Driver" })).toHaveFocus();
  });

  it("a new connection starts with the preference's timeout, 60 by default", async () => {
    const user = userEvent.setup();
    renderDialog({ prefill: parseConnectionUrl("mysql://app@db.example.com/shop") });
    const form = await screen.findByRole("dialog", { name: "New MySQL Connection" });
    await user.click(within(form).getByRole("button", { name: "Advanced" }));
    expect(within(form).getByLabelText("Connect timeout")).toHaveValue("60");
  });
});
