import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import * as safety from "@/features/safety/guard";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { menuActionAllowed } from "@/hooks/useNativeMenu";
import { findShortcut } from "@/lib/keys/keymap";
import {
  ipc,
  type AdminResult,
  type ConnectionInfo,
  type DatabaseOptions,
  type Driver,
  type ProcessRow,
  type UserState,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests, setPref } from "@/stores/prefs";
import { AdminHost } from "./AdminHost";
import { adminKeys } from "./keys";
import { newUserState } from "./users";
import {
  closeAdmin,
  openCreateDatabase,
  openCreateSchema,
  openDropDatabase,
  openDropSchema,
  openProcessList,
  openRenameDatabase,
  openUserManagement,
  useAdminStore,
} from "./store";

const guard = vi.hoisted(() => ({ allow: true, calls: [] as unknown[] }));
vi.mock("@/features/safety/guard", () => ({
  guardExecution: vi.fn(async (connectionId: string, request: unknown) => {
    guard.calls.push([connectionId, request]);
    return guard.allow;
  }),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

function info(driver: Driver): ConnectionInfo {
  return {
    connectionId: "c1",
    profileId: "p1",
    name: "Local",
    color: null,
    driver,
    serverVersion: "x",
    currentDatabase: "app",
    currentUser: "me",
    tunnel: null,
    readOnly: false,
  };
}

const ok = (executed: string[]): AdminResult => ({
  executed,
  failedIndex: null,
  error: null,
  durationMs: 2,
});

const partialUserApply = (executed: string[], message: string): AdminResult => ({
  ...ok(executed),
  failedIndex: executed.length,
  error: {
    code: "DB_ERROR",
    message,
    detail: null,
    hint: null,
    sqlstate: "42000",
    vendorCode: 1142,
    position: null,
    statementIndex: executed.length,
    data: null,
  },
});

const options: DatabaseOptions = {
  encodings: [
    { name: "UTF8", description: null, defaultCollation: null },
    { name: "LATIN1", description: null, defaultCollation: null },
  ],
  collations: [
    { name: "C", encoding: null },
    { name: "en_US.UTF-8", encoding: "UTF8" },
  ],
  templates: ["template0", "template1"],
  defaultEncoding: "UTF8",
  defaultCollation: "en_US.UTF-8",
};

let qc: QueryClient;

function setup(driver: Driver = "postgres") {
  useConnectionsStore.getState().add(info(driver));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(
    ["databases", "c1"],
    ["app", "shop"].map((name) => ({
      name,
      owner: null,
      encoding: "UTF8",
      isCurrent: name === "app",
    })),
  );
  qc.setQueryData(["schemas", "c1"], [{ name: "public", isDefault: true }]);
  render(
    <QueryClientProvider client={qc}>
      <AdminHost />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  guard.allow = true;
  guard.calls = [];
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useDatabaseSwitchStore.setState({ pending: {} });
  useAdminStore.setState({ request: null });
});

afterEach(() => {
  resetPrefsForTests();
  vi.restoreAllMocks();
  Object.values(toast).forEach((f) => f.mockReset());
});

describe("databases", () => {
  it("hides the old inline SQL preview and requires the edited draft's preview before Create", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi
      .spyOn(ipc.admin, "applyDdl")
      .mockResolvedValue(ok(["CREATE DATABASE changed"]));
    let failPreview!: (error: Error) => void;
    const heldPreview = new Promise<string[]>((_, reject) => (failPreview = reject));
    const preview = vi
      .spyOn(ipc.admin, "previewDdl")
      .mockResolvedValueOnce(["CREATE DATABASE original"])
      .mockReturnValueOnce(heldPreview)
      .mockResolvedValueOnce(["CREATE DATABASE changed"]);
    setup();
    act(() => openCreateDatabase("c1"));
    const dialog = screen.getByRole("dialog", { name: "New Database" });
    const name = within(dialog).getByLabelText("Name");
    const create = within(dialog).getByRole("button", { name: /Create/ });
    await waitFor(() => expect(within(dialog).getByLabelText("Encoding")).toHaveValue("UTF8"));
    fireEvent.change(name, { target: { value: "original" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Preview SQL" }));
    await waitFor(() => expect(dialog).toHaveTextContent("CREATE DATABASE original"));

    fireEvent.change(name, { target: { value: "changed" } });
    try {
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
      fireEvent.keyDown(name, { key: "Enter", ctrlKey: true });
      expect(guard.calls).toHaveLength(0);
      expect(apply).not.toHaveBeenCalled();
      expect(dialog).not.toHaveTextContent("CREATE DATABASE original");
      expect(create).toBeDisabled();
    } finally {
      await act(async () => failPreview(new Error("Preview unavailable")));
    }

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Preview unavailable");
    expect(create).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry Preview" }));
    await waitFor(() => expect(dialog).toHaveTextContent("CREATE DATABASE changed"));
    expect(name).toHaveValue("changed");
    expect(create).toBeEnabled();
    fireEvent.click(create);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith(
        "c1",
        expect.objectContaining({ op: "createDatabase", name: "changed" }),
      ),
    );
  });

  it("requires a successful native SQL preview for the exact database being created", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi
      .spyOn(ipc.admin, "applyDdl")
      .mockResolvedValue(ok(["CREATE DATABASE changed"]));
    vi.spyOn(ipc.admin, "previewDdl")
      .mockResolvedValueOnce(["CREATE DATABASE original"])
      .mockRejectedValueOnce(new Error("Preview unavailable"))
      .mockResolvedValueOnce(["CREATE DATABASE changed"]);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const prompts: {
      spec: nativePrompt.NativePromptSpec;
      resolve: (result: nativePrompt.NativePromptResult) => void;
    }[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, _signal, handlers) =>
        new Promise((resolve) => {
          const prompt = { spec, resolve };
          prompts.push(prompt);
          handlers?.onSession?.({ update: (next) => (prompt.spec = next) });
        }),
    );
    const latest = () => prompts.at(-1)!;
    const create = (name: string) =>
      act(async () => {
        latest().resolve({ buttonId: "create", values: { name, previewSql: true } });
      });

    setup();
    act(() => openCreateDatabase("c1"));
    await waitFor(() =>
      expect(latest()?.spec.buttons.find((button) => button.id === "create")?.disabled).toBe(false),
    );
    await create("original");
    await waitFor(() => expect(latest().spec.details?.[0]?.text).toBe("CREATE DATABASE original"));

    await create("changed");
    await waitFor(() => expect(latest().spec.message).toContain("Preview unavailable"));
    expect(apply).not.toHaveBeenCalled();

    await create("changed");
    await waitFor(() => expect(latest().spec.details?.[0]?.text).toBe("CREATE DATABASE changed"));
    expect(apply).not.toHaveBeenCalled();

    await create("changed");
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith(
        "c1",
        expect.objectContaining({ op: "createDatabase", name: "changed" }),
      ),
    );
  });

  it("creates a database behind the safe-mode check", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok(["CREATE DATABASE x"]));
    setup();
    act(() => openCreateDatabase("c1"));
    const dialog = await screen.findByRole("dialog", { name: "New Database" });
    await waitFor(() => expect(within(dialog).getByLabelText("Encoding")).toHaveValue("UTF8"));
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "reports" } });
    fireEvent.change(within(dialog).getByLabelText("Encoding"), { target: { value: "LATIN1" } });
    // template1 only allows its own encoding: the template switches to template0 by itself.
    expect(within(dialog).getByLabelText("Template")).toHaveValue("template0");
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/ }));
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith("c1", {
        op: "createDatabase",
        name: "reports",
        encoding: "LATIN1",
        collation: null,
        template: "template0",
      }),
    );
    expect(guard.calls).toEqual([
      ["c1", { kind: "operation", label: "Create database reports", write: true }],
    ]);
    await waitFor(() => expect(useAdminStore.getState().request).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Created database reports", expect.anything());
  });

  it("keeps the native database draft when its collation is incompatible with its encoding", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi
      .spyOn(ipc.admin, "applyDdl")
      .mockResolvedValue(ok(["CREATE DATABASE reports"]));
    const preview = vi.spyOn(ipc.admin, "previewDdl");
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const prompts: {
      spec: nativePrompt.NativePromptSpec;
      resolve: (result: nativePrompt.NativePromptResult) => void;
    }[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, _signal, handlers) =>
        new Promise((resolve) => {
          const prompt = { spec, resolve };
          prompts.push(prompt);
          handlers?.onSession?.({ update: (next) => (prompt.spec = next) });
        }),
    );
    const draft = { name: "reports", encoding: "LATIN1", collation: "en_US.UTF-8" };
    setup();
    act(() => openCreateDatabase("c1"));
    await waitFor(() =>
      expect(prompts[0]?.spec.fields?.find((field) => field.id === "encoding")?.value).toBe("UTF8"),
    );
    await act(async () =>
      prompts[0]!.resolve({ buttonId: "create", values: { ...draft, previewSql: true } }),
    );

    expect(apply).not.toHaveBeenCalled();
    expect(guard.calls).toEqual([]);
    await waitFor(() => expect(prompts).toHaveLength(2));
    expect(preview).not.toHaveBeenCalled();
    expect(prompts[1]?.spec.message).toContain("Choose a collation for this encoding");
    expect(prompts[1]?.spec.fields).toEqual(
      expect.arrayContaining(
        Object.entries(draft).map(([id, value]) => expect.objectContaining({ id, value })),
      ),
    );

    await act(async () =>
      prompts[1]!.resolve({ buttonId: "create", values: { ...draft, collation: "C" } }),
    );
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
        op: "createDatabase",
        name: "reports",
        encoding: "LATIN1",
        collation: "C",
        template: "template0",
      }),
    );
  });

  it.each(["Running Queries", "a new Create Database prompt"] as const)(
    "keeps %s open when the previous native Create Database finishes",
    async (replacement) => {
      vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
      vi.spyOn(ipc.admin, "processes").mockResolvedValue([]);
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let submit!: (result: nativePrompt.NativePromptResult) => void;
      const first = new Promise<nativePrompt.NativePromptResult>((resolve) => (submit = resolve));
      const native = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockReturnValueOnce(first)
        .mockReturnValue(new Promise(() => undefined));
      let finish!: (result: AdminResult) => void;
      const writing = new Promise<AdminResult>((resolve) => (finish = resolve));
      const apply = vi.spyOn(ipc.admin, "applyDdl").mockReturnValueOnce(writing);
      setup();

      await act(() => actions.run("admin.new-database"));
      await waitFor(() => expect(native).toHaveBeenCalledOnce());
      await act(async () => submit({ buttonId: "create", values: { name: "reports" } }));
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      const original = useAdminStore.getState().request;
      await act(() => actions.run("admin.new-database"));
      expect(useAdminStore.getState().request).toBe(original);
      expect(native).toHaveBeenCalledOnce();

      await act(() => actions.run("admin.process-list"));
      const processList = await screen.findByRole("dialog", { name: "Running Queries" });
      if (replacement !== "Running Queries") {
        fireEvent.click(within(processList).getByRole("button", { name: "Close" }));
        await waitFor(() => expect(processList).not.toBeInTheDocument());
        await act(() => actions.run("admin.new-database"));
        await waitFor(() => expect(native).toHaveBeenCalledTimes(2));
      }
      const active = useAdminStore.getState().request;
      expect(active?.panel).toBe(
        replacement === "Running Queries" ? "processList" : "createDatabase",
      );

      await act(async () => finish(ok(["CREATE DATABASE reports"])));

      expect(toast.success).toHaveBeenCalledWith("Created database reports", expect.anything());
      expect(useAdminStore.getState().request).toBe(active);
      if (replacement === "Running Queries") expect(processList).toBeInTheDocument();
      else expect(native.mock.calls[1]?.[1]?.aborted).toBe(false);
    },
  );

  it("sends nothing when safe mode says no, and shows server errors", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
      ...ok([]),
      failedIndex: 0,
      error: {
        code: "DB_ERROR",
        message: 'database "shop2" already exists',
        detail: null,
        hint: null,
        sqlstate: "42P04",
        vendorCode: null,
        position: null,
        statementIndex: 0,
        data: null,
      },
    });
    setup();
    act(() => openCreateDatabase("c1"));
    const dialog = await screen.findByRole("dialog", { name: "New Database" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "shop2" } });
    guard.allow = false;
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/ }));
    await waitFor(() => expect(guard.calls).toHaveLength(1));
    expect(apply).not.toHaveBeenCalled();
    guard.allow = true;
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/ }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("already exists");
    expect(useAdminStore.getState().request).not.toBeNull();
  });

  it("refuses an existing name before asking the server", async () => {
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    const apply = vi.spyOn(ipc.admin, "applyDdl");
    setup();
    act(() => openCreateDatabase("c1"));
    const dialog = await screen.findByRole("dialog", { name: "New Database" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "shop" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/ }));
    expect(await within(dialog).findByText("A database named shop already exists")).toBeVisible();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(["completed", "pending"] as const)(
    "keeps New Schema on its opening database when a switch is %s at Safe Mode approval",
    async (status) => {
      let answer!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (answer = resolve));
      const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
      const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok([]));
      setup();
      act(() => openCreateSchema("c1"));
      const dialog = await screen.findByRole("dialog", { name: "New Schema" });
      const name = within(dialog).getByLabelText("Name");
      const owner = within(dialog).getByLabelText("Owner");
      fireEvent.change(name, { target: { value: "sales" } });
      fireEvent.change(owner, { target: { value: "reporting" } });
      const create = within(dialog).getByRole("button", { name: "Create" });
      fireEvent.click(create);
      await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

      await act(async () => {
        if (status === "completed") {
          useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" });
        } else {
          useDatabaseSwitchStore.setState({ pending: { c1: "shop" } });
        }
        answer(true);
      });

      expect(apply).not.toHaveBeenCalled();
      expect(dialog).toHaveAccessibleDescription("Database app.");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(/database/i);
      expect(create).toBeDisabled();
      expect(name).toHaveValue("sales");
      expect(owner).toHaveValue("reporting");
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeEnabled();
      if (status === "completed") return;

      act(() => useDatabaseSwitchStore.setState({ pending: {} }));
      expect(create).toBeEnabled();
      fireEvent.click(create);
      await waitFor(() =>
        expect(apply).toHaveBeenCalledExactlyOnceWith(
          "c1",
          { op: "createSchema", name: "sales", owner: "reporting" },
          undefined,
          "app",
        ),
      );
      expect(guard.calls).toContainEqual([
        "c1",
        { kind: "operation", label: "Create schema sales in database app", write: true },
      ]);
      await waitFor(() => expect(useAdminStore.getState().request).toBeNull());

      const show = toast.success.mock.lastCall?.[1]?.action.onClick;
      expect(typeof show).toBe("function");
      const initialSchema = useConnectionsStore.getState().byId.c1?.currentSchema;
      act(() => {
        useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" });
        show();
      });
      expect(useConnectionsStore.getState().byId.c1?.currentSchema).toBe(initialSchema);
    },
  );

  it("keeps the native New Schema target and draft after a database switch during approval", async () => {
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok([]));
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const prompts: {
      spec: nativePrompt.NativePromptSpec;
      resolve: (result: nativePrompt.NativePromptResult) => void;
    }[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, _signal, handlers) =>
        new Promise((resolve) => {
          const prompt = { spec, resolve };
          prompts.push(prompt);
          handlers?.onSession?.({ update: (next) => (prompt.spec = next) });
        }),
    );

    setup();
    act(() => openCreateSchema("c1"));
    await waitFor(() => expect(prompts).toHaveLength(1));
    const first = prompts[0]!;
    expect(first.spec.message).toContain("Database app.");
    act(() => useDatabaseSwitchStore.setState({ pending: { c1: "shop" } }));
    expect(first.spec.buttons).toContainEqual({ id: "create", label: "Create", disabled: true });
    act(() => useDatabaseSwitchStore.setState({ pending: {} }));
    expect(first.spec.buttons).toContainEqual({ id: "create", label: "Create", disabled: false });
    const values = { name: "sales", owner: "reporting" };
    await act(async () => first.resolve({ buttonId: "create", values }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await act(async () => {
      useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" });
      answer(true);
    });

    expect(apply).not.toHaveBeenCalled();
    await waitFor(() => expect(prompts).toHaveLength(2));
    const retry = prompts[1]!;
    expect(retry.spec.message).toContain("Database app.");
    expect(retry.spec.message).toContain("Close it and reopen it");
    expect(retry.spec.buttons).toContainEqual({ id: "create", label: "Create", disabled: true });
    for (const [id, value] of Object.entries(values)) {
      expect(retry.spec.fields?.find((field) => field.id === id)?.value).toBe(value);
    }
    await act(async () => retry.resolve({ buttonId: "cancel", values }));
    expect(useAdminStore.getState().request).toBeNull();
  });

  it("drops a schema (CASCADE) only once its name is typed", async () => {
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok(["DROP SCHEMA x"]));
    setup();
    act(() => openDropSchema("c1", "sales"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("checkbox"));
    const drop = within(dialog).getByRole("button", { name: "Drop Cascade" });
    expect(drop).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Type sales to confirm"), {
      target: { value: "sales" },
    });
    fireEvent.click(drop);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith(
        "c1",
        { op: "dropSchema", name: "sales", cascade: true },
        undefined,
        "app",
      ),
    );
    expect(guard.calls).toContainEqual([
      "c1",
      { kind: "operation", label: "Drop schema sales (cascade) in database app", write: true },
    ]);
  });

  it.each(["completed", "pending"] as const)(
    "does not apply Drop Schema when a database switch is %s at Safe Mode approval",
    async (status) => {
      let answer!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (answer = resolve));
      const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
      const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok([]));
      setup();
      act(() => openDropSchema("c1", "sales"));
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("checkbox"));
      fireEvent.change(within(dialog).getByLabelText("Type sales to confirm"), {
        target: { value: "sales" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Drop Cascade" }));
      await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      await act(async () => {
        if (status === "completed") {
          useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" });
        } else {
          useDatabaseSwitchStore.setState({ pending: { c1: "shop" } });
        }
        answer(true);
      });

      expect(apply).not.toHaveBeenCalled();
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(/database/i);
      expect(within(dialog).getByRole("button", { name: "Drop Cascade" })).toBeDisabled();
      expect(useAdminStore.getState().request).not.toBeNull();
    },
  );

  it.each([
    { op: "dropSchema", name: "missing_qa_schema", cascade: false },
    { op: "createSchema", name: "new_qa_schema", owner: null },
  ] as const)("rejects $op after a database switch through the admin IPC facade", async (op) => {
    const before = await ipc.connections.connect("p-local-pg");
    try {
      const after = await ipc.connections.switchDatabase(before.connectionId, "postgres");
      expect(after.currentDatabase).not.toBe(before.currentDatabase);
      await expect(
        ipc.admin.applyDdl(before.connectionId, op, undefined, before.currentDatabase!),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("The database changed"),
      });
    } finally {
      await ipc.connections.disconnect(before.connectionId);
    }
  });

  it("drops only once the name is typed", async () => {
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok(["DROP DATABASE shop"]));
    setup();
    act(() => openDropDatabase("c1", "shop"));
    const dialog = await screen.findByRole("alertdialog");
    const drop = within(dialog).getByRole("button", { name: "Drop" });
    expect(drop).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Type shop to confirm"), {
      target: { value: "shop" },
    });
    fireEvent.click(drop);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith("c1", { op: "dropDatabase", name: "shop" }),
    );
    await waitFor(() => expect(useAdminStore.getState().request).toBeNull());
  });

  it.each(["database", "schema"] as const)(
    "reopens native Drop %s with the target and confirmation after failure or declined Safe Mode",
    async (kind) => {
      const target = kind === "database" ? "shop" : "sales";
      const values = {
        [kind]: target,
        confirm: target,
        ...(kind === "schema" ? { cascade: true } : {}),
      };
      const op =
        kind === "database"
          ? { op: "dropDatabase", name: target }
          : { op: "dropSchema", name: target, cascade: true };
      const call = kind === "database" ? ["c1", op] : ["c1", op, undefined, "app"];
      const apply = vi
        .spyOn(ipc.admin, "applyDdl")
        .mockRejectedValueOnce(new Error("Blocked by a dependency"))
        .mockResolvedValueOnce(ok([]));
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      const prompts: {
        spec: nativePrompt.NativePromptSpec;
        answer: (result: nativePrompt.NativePromptResult) => void;
      }[] = [];
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (spec, _signal, handlers) =>
          new Promise((resolve) => {
            let closed = false;
            const prompt = {
              spec,
              answer: (result: nativePrompt.NativePromptResult) => {
                closed = true;
                resolve(result);
              },
            };
            prompts.push(prompt);
            handlers?.onSession?.({
              update: (next) => {
                if (closed) throw new Error("Prompt channel closed");
                prompt.spec = next;
              },
            });
          }),
      );
      const submit = (index: number) =>
        act(async () => prompts[index]!.answer({ buttonId: "drop", values }));
      const expectFields = (index: number) => {
        for (const [id, value] of Object.entries(values)) {
          expect(prompts[index]!.spec.fields?.find((field) => field.id === id)?.value).toBe(value);
        }
      };

      setup();
      act(() => {
        qc.setQueryData(["schemas", "c1"], [{ name: "sales", isDefault: false }]);
        if (kind === "database") openDropDatabase("c1");
        else openDropSchema("c1");
      });
      await waitFor(() => expect(prompts).toHaveLength(1));
      await submit(0);
      await waitFor(() => expect(prompts).toHaveLength(2));
      expect(prompts[1]!.spec.message).toContain("Blocked by a dependency");
      expectFields(1);
      expect(apply).toHaveBeenCalledExactlyOnceWith(...call);

      guard.allow = false;
      await submit(1);
      await waitFor(() => expect(prompts).toHaveLength(3));
      expectFields(2);
      expect(apply).toHaveBeenCalledTimes(1);

      guard.allow = true;
      await submit(2);
      await waitFor(() => expect(useAdminStore.getState().request).toBeNull());
      expect(apply.mock.calls).toEqual([call, call]);
      expect(prompts).toHaveLength(3);
    },
  );

  it("refuses to rename the current database", async () => {
    setup();
    act(() => openRenameDatabase("c1", "app"));
    const dialog = await screen.findByRole("dialog", { name: "Rename Database" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "app is the database this connection is using",
    );
    expect(within(dialog).getByRole("button", { name: "Rename" })).toBeDisabled();
  });

  it.each(["Running Queries", "a new Rename Database prompt"] as const)(
    "keeps %s open when the previous native Rename Database finishes",
    async (replacement) => {
      vi.spyOn(ipc.admin, "processes").mockResolvedValue([]);
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let submit!: (result: nativePrompt.NativePromptResult) => void;
      const first = new Promise<nativePrompt.NativePromptResult>((resolve) => (submit = resolve));
      const native = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockReturnValueOnce(first)
        .mockReturnValue(new Promise(() => undefined));
      let finish!: (result: AdminResult) => void;
      const renaming = new Promise<AdminResult>((resolve) => (finish = resolve));
      const apply = vi.spyOn(ipc.admin, "applyDdl").mockReturnValueOnce(renaming);
      setup();

      act(() => openRenameDatabase("c1", "shop"));
      await waitFor(() => expect(native).toHaveBeenCalledOnce());
      await act(async () => submit({ buttonId: "rename", values: { name: "storefront" } }));
      await waitFor(() =>
        expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
          op: "renameDatabase",
          name: "shop",
          newName: "storefront",
        }),
      );

      if (replacement === "Running Queries") {
        await act(() => actions.run("admin.process-list"));
        expect(await screen.findByRole("dialog", { name: "Running Queries" })).toBeVisible();
      } else {
        act(() => openRenameDatabase("c1", "shop"));
        await waitFor(() => expect(native).toHaveBeenCalledTimes(2));
      }
      const active = useAdminStore.getState().request;

      await act(async () => finish(ok(["ALTER DATABASE shop RENAME TO storefront"])));

      expect(toast.success).toHaveBeenCalledWith("Renamed database shop to storefront");
      expect(useAdminStore.getState().request).toBe(active);
      if (replacement === "Running Queries") {
        expect(screen.getByRole("dialog", { name: "Running Queries" })).toBeVisible();
      } else {
        expect(native.mock.calls[1]?.[0].fields?.[0]?.value).toBe("shop");
        expect(native.mock.calls[1]?.[1]?.aborted).toBe(false);
      }
    },
  );

  it("closes when its connection goes away", async () => {
    setup();
    act(() => openRenameDatabase("c1", "shop"));
    await screen.findByRole("dialog");
    act(() => useConnectionsStore.getState().remove("c1"));
    await waitFor(() => expect(useAdminStore.getState().request).toBeNull());
  });
});

describe("Admin request lifetime", () => {
  const dialogs: {
    title: string;
    open: () => void;
    response: nativePrompt.NativePromptResult;
    success: string;
  }[] = [
    {
      title: "New Schema",
      open: () => openCreateSchema("c1"),
      response: { buttonId: "create", values: { name: "sales" } },
      success: "Created schema sales",
    },
    {
      title: "Drop Schema",
      open: () => openDropSchema("c1", "sales"),
      response: { buttonId: "drop", values: { confirm: "sales" } },
      success: "Dropped schema sales",
    },
    {
      title: "Drop Database",
      open: () => openDropDatabase("c1", "shop"),
      response: { buttonId: "drop", values: { confirm: "shop" } },
      success: "Dropped database shop",
    },
  ];

  function nativeDialog() {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let submit!: (result: nativePrompt.NativePromptResult) => void;
    const first = new Promise<nativePrompt.NativePromptResult>((resolve) => (submit = resolve));
    const prompt = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockReturnValueOnce(first)
      .mockReturnValue(new Promise(() => undefined));
    return { prompt, submit };
  }

  it.each(dialogs)("keeps Running Queries open after native $title finishes", async (dialog) => {
    const { prompt, submit } = nativeDialog();
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([]);
    let finish!: (result: AdminResult) => void;
    const writing = new Promise<AdminResult>((resolve) => (finish = resolve));
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockReturnValueOnce(writing);
    setup();
    act(dialog.open);
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    await act(async () => submit(dialog.response));
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());

    act(() => openProcessList("c1"));
    const processList = await screen.findByRole("dialog", { name: "Running Queries" });
    const replacement = useAdminStore.getState().request;
    await act(async () => finish(ok([])));

    expect(toast.success.mock.lastCall?.[0]).toBe(dialog.success);
    expect(useAdminStore.getState().request).toBe(replacement);
    expect(processList).toBeVisible();
  });

  it.each([
    ...dialogs,
    {
      title: "New Database",
      open: () => openCreateDatabase("c1"),
      response: { buttonId: "create", values: { name: "reports" } },
    },
    {
      title: "Rename Database",
      open: () => openRenameDatabase("c1", "shop"),
      response: { buttonId: "rename", values: { name: "storefront" } },
    },
  ])("discards stale Safe Mode approval when $title is reopened", async (dialog) => {
    const { prompt, submit } = nativeDialog();
    vi.spyOn(ipc.admin, "databaseOptions").mockResolvedValue(options);
    let approve!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (approve = resolve));
    const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(pending);
    const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(ok([]));
    setup();
    act(dialog.open);
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    await act(async () => submit(dialog.response));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

    const signal = confirm.mock.calls[0]?.[2];
    act(() => {
      openProcessList("c1");
      expect(signal?.aborted).toBe(true);
      dialog.open();
    });
    const replacement = useAdminStore.getState().request;
    await act(async () => approve(true));

    expect(apply).not.toHaveBeenCalled();
    expect(useAdminStore.getState().request).toBe(replacement);
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(prompt.mock.calls[1]?.[1]?.aborted).toBe(false);
  });
});

function proc(id: number, patch: Partial<ProcessRow> = {}): ProcessRow {
  return {
    id: String(id),
    user: "app",
    database: "shop",
    application: "psql",
    client: "10.0.0.5:5000",
    state: "active",
    command: null,
    startedAt: null,
    durationMs: 4000,
    waitEvent: null,
    query: `select ${id}`,
    current: false,
    own: false,
    ...patch,
  };
}

describe("process list", () => {
  it("updates the process confirmation language while preserving the selected session", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "en-US" });
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([proc(11, { own: true })]);
    const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const row = () => dialog.querySelector<HTMLElement>('[data-process="11"]');
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(row()!);
    fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
    const confirm = await screen.findByRole("alertdialog");
    act(() => setPref("uiLanguage", "id"));
    expect(within(confirm).getByRole("button", { name: "Hentikan Kueri" })).toBeInTheDocument();
    expect(within(confirm).getByRole("alert")).toHaveTextContent("Sesi Tabler terpilih: 1");
    expect(row()).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(confirm).getByRole("button", { name: "Batal" }));
    expect(kill).not.toHaveBeenCalled();
  });
  it("disables Process List actions while a failed refresh hides the selected process", async () => {
    vi.spyOn(ipc.admin, "processes")
      .mockResolvedValueOnce([proc(11)])
      .mockRejectedValueOnce(new Error("Process list unavailable"))
      .mockResolvedValue([proc(11)]);
    const kill = vi
      .spyOn(ipc.admin, "kill")
      .mockResolvedValue([{ id: "11", ok: true, message: null }]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const grid = within(dialog).getByRole("grid", { name: "Processes" });
    const row = () => grid.querySelector<HTMLElement>('[data-process="11"]');
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(row()!);
    const killQuery = within(dialog).getByRole("button", { name: "Kill Query" });
    expect(killQuery).toBeEnabled();

    fireEvent.click(killQuery);
    const oldConfirm = await screen.findByRole("alertdialog");
    await act(() => qc.invalidateQueries({ queryKey: adminKeys.processes("c1") }));
    await within(dialog).findByText("Process list unavailable");
    expect(row()).toBeNull();
    expect(killQuery).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Kill Connection" })).toBeDisabled();
    expect(within(dialog).queryByText("select 11")).not.toBeInTheDocument();
    fireEvent.keyDown(grid, { key: "Delete" });
    expect(oldConfirm).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(kill).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Try Again" }));
    await waitFor(() => expect(row()).toHaveAttribute("aria-selected", "true"));
    expect(killQuery).toBeEnabled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    fireEvent.click(killQuery);
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
    await waitFor(() => expect(kill).toHaveBeenCalledExactlyOnceWith("c1", ["11"], "query"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
  });

  it.each([false, true])(
    "discards pending Kill Query approval after refresh fails (recovered: %s)",
    async (recovered) => {
      vi.spyOn(ipc.admin, "processes")
        .mockResolvedValueOnce([proc(11)])
        .mockRejectedValueOnce(new Error("Process list unavailable"))
        .mockResolvedValue([proc(11)]);
      const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([]);
      let answer!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (answer = resolve));
      const confirmGuard = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
      setup();
      act(() => openProcessList("c1"));
      const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
      const row = () => dialog.querySelector<HTMLElement>('[data-process="11"]');
      await waitFor(() => expect(row()).not.toBeNull());
      fireEvent.click(row()!);
      fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
      const confirm = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
      await waitFor(() => expect(confirmGuard).toHaveBeenCalledOnce());

      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
      await within(dialog).findByText("Process list unavailable");
      if (recovered) {
        fireEvent.click(within(dialog).getByRole("button", { name: "Try Again" }));
        await waitFor(() => expect(row()).toHaveAttribute("aria-selected", "true"));
      }
      await act(async () => answer(true));

      expect(kill).not.toHaveBeenCalled();
    },
  );

  it.each([
    "different query",
    "same SQL restarted",
    "process ended",
    "same query growing",
  ] as const)(
    "validates pending Kill Query approval after a successful refresh: %s",
    async (change) => {
      const original = proc(11, { startedAt: "2026-12-06T12:00:00Z" });
      const updated =
        change === "process ended"
          ? []
          : [
              {
                ...original,
                ...(change === "different query" && { query: "select 22" }),
                ...(change === "same SQL restarted" && { startedAt: "2026-12-06T12:00:03Z" }),
                durationMs: 5200,
                waitEvent: "Lock: transactionid",
              },
            ];
      vi.spyOn(ipc.admin, "processes").mockResolvedValueOnce([original]).mockResolvedValue(updated);
      const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([]);
      let answer!: (allowed: boolean) => void;
      const pending = new Promise<boolean>((resolve) => (answer = resolve));
      const approval = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(pending);
      setup();
      act(() => openProcessList("c1"));
      const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
      const row = () => dialog.querySelector<HTMLElement>('[data-process="11"]');
      await waitFor(() => expect(row()).not.toBeNull());
      fireEvent.click(row()!);
      const askToKill = async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
        const confirm = await screen.findByRole("alertdialog");
        fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
      };
      await askToKill();
      await waitFor(() => expect(approval).toHaveBeenCalledOnce());

      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(qc.getQueryData(adminKeys.processes("c1"))).toEqual(updated));
      await act(async () => answer(true));

      if (change === "same query growing") {
        expect(kill).toHaveBeenCalledExactlyOnceWith("c1", ["11"], "query");
        return;
      }
      expect(kill).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Could not kill", {
        description: "The selected processes changed. Review the list and try again.",
      });
      if (change === "different query") {
        await askToKill();
        await waitFor(() => expect(kill).toHaveBeenCalledExactlyOnceWith("c1", ["11"], "query"));
        expect(approval).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("rejects a native Kill Query confirmation for the statement shown before refresh", async () => {
    vi.spyOn(ipc.admin, "processes")
      .mockResolvedValueOnce([proc(11)])
      .mockResolvedValue([proc(11, { query: "select 22" })]);
    const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([]);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let answer!: (result: nativePrompt.NativePromptResult) => void;
    const pending = new Promise<nativePrompt.NativePromptResult>((resolve) => (answer = resolve));
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockReturnValueOnce(pending);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const row = () => dialog.querySelector<HTMLElement>('[data-process="11"]');
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(row()!);
    fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
    await waitFor(() => expect(prompt).toHaveBeenCalledOnce());

    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(row()).toHaveTextContent("select 22"));
    await act(async () => answer({ buttonId: "confirm", values: {} }));

    expect(guard.calls).toHaveLength(0);
    expect(kill).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Could not kill", {
      description: "The selected processes changed. Review the list and try again.",
    });
  });

  it("discards Safe Mode approval from a closed Process List when it is reopened", async () => {
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([proc(11), proc(12)]);
    const kill = vi
      .spyOn(ipc.admin, "kill")
      .mockResolvedValue([{ id: "12", ok: true, message: null }]);
    let answer!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (answer = resolve));
    const guardCall = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(pending);
    setup();

    const open = async () => {
      act(() => openProcessList("c1"));
      return screen.findByRole("dialog", { name: "Running Queries" });
    };
    const requestKill = async (dialog: HTMLElement, id: string) => {
      const row = () => dialog.querySelector(`[data-process="${id}"]`) as HTMLElement;
      await waitFor(() => expect(row()).not.toBeNull());
      fireEvent.click(row());
      fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
      const confirm = await screen.findByRole("alertdialog");
      fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
    };

    const first = await open();
    try {
      await requestKill(first, "11");
      await waitFor(() => expect(guardCall).toHaveBeenCalledOnce());
      fireEvent.click(within(first).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(first).not.toBeInTheDocument());
      const second = await open();
      await act(async () => answer(true));

      expect(kill).not.toHaveBeenCalled();
      expect(guardCall.mock.calls[0]?.[2]?.aborted).toBe(true);
      await requestKill(second, "12");
      await waitFor(() => expect(kill).toHaveBeenCalledExactlyOnceWith("c1", ["12"], "query"));
    } finally {
      await act(async () => answer(false));
    }
  });

  it.each([false, true])(
    "refreshes a reopened Process List after its previous Kill Query finishes (first read pending: %s)",
    async (firstReadPending) => {
      const running = [proc(11), proc(12)];
      const refreshed = [proc(11, { query: null, state: "idle" }), proc(12)];
      let returnOldRead!: (value: ProcessRow[]) => void;
      const oldRead = new Promise<ProcessRow[]>((resolve) => (returnOldRead = resolve));
      const read = vi
        .spyOn(ipc.admin, "processes")
        .mockResolvedValueOnce(running)
        .mockReturnValueOnce(firstReadPending ? oldRead : Promise.resolve(running))
        .mockResolvedValue(refreshed);
      const result = [{ id: "11", ok: true, message: null }];
      let finishKill!: (value: typeof result) => void;
      const killing = new Promise<typeof result>((resolve) => (finishKill = resolve));
      const kill = vi.spyOn(ipc.admin, "kill").mockReturnValue(killing);
      setup();
      const otherList = adminKeys.processes("c2");
      qc.setQueryData(otherList, [proc(21)]);

      try {
        act(() => openProcessList("c1"));
        const first = await screen.findByRole("dialog", { name: "Running Queries" });
        fireEvent.click(await within(first).findByText("select 11"));
        fireEvent.click(within(first).getByRole("button", { name: "Kill Query" }));
        const confirm = await screen.findByRole("alertdialog");
        fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
        await waitFor(() => expect(kill).toHaveBeenCalledExactlyOnceWith("c1", ["11"], "query"));

        fireEvent.click(within(first).getByRole("button", { name: "Close" }));
        await waitFor(() => expect(qc.getQueryState(adminKeys.processes("c1"))).toBeUndefined());
        act(() => openProcessList("c1"));
        const second = await screen.findByRole("dialog", { name: "Running Queries" });
        await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        expect(
          within(second).getByRole("checkbox", { name: "Auto-refresh (2 s)" }),
        ).not.toBeChecked();
        if (!firstReadPending) expect(await within(second).findByText("select 11")).toBeVisible();

        await act(async () => finishKill(result));
        await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
        expect(await within(second).findByText("select 12")).toBeVisible();
        expect(within(second).queryByText("select 11")).not.toBeInTheDocument();
        await act(async () => returnOldRead(running));
        expect(within(second).queryByText("select 11")).not.toBeInTheDocument();
        expect(read.mock.calls).toEqual([["c1"], ["c1"], ["c1"]]);
        expect(qc.getQueryState(otherList)?.isInvalidated).toBe(false);
        expect(second).toBeVisible();
        expect(kill).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          finishKill(result);
          returnOldRead(running);
        });
      }
    },
  );

  it("lists sessions and kills the selected queries, warning about Tabler's own", async () => {
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([
      proc(10, { application: "tabler", own: true, state: "idle" }),
      proc(11),
      proc(12, { database: "app" }),
    ]);
    const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([
      { id: "10", ok: true, message: null },
      { id: "11", ok: true, message: null },
    ]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const rowOf = (id: number) => dialog.querySelector(`[data-process="${id}"]`) as HTMLElement;
    await waitFor(() => expect(rowOf(11)).not.toBeNull());
    expect(within(rowOf(10)).getByText("Tabler")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Hide idle" }));
    expect(rowOf(10)).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Hide idle" }));

    fireEvent.click(rowOf(10));
    fireEvent.click(rowOf(11), { shiftKey: true });
    expect(within(dialog).getByText(/2 selected/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Kill the queries of 2 processes?");
    expect(within(confirm).getByRole("alert")).toHaveTextContent("Tabler's own session");
    fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
    await waitFor(() => expect(kill).toHaveBeenCalledWith("c1", ["10", "11"], "query"));
    expect(guard.calls).toEqual([
      ["c1", { kind: "operation", label: "Kill the query of 2 processes", write: true }],
    ]);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Canceled the query of 2 processes"),
    );
  });

  it("keeps string ids exact and sorts them as numbers", async () => {
    // A MySQL thread id past 2^53, which a JS number would round.
    const big = "18446744073709551615";
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([
      proc(100),
      proc(9),
      { ...proc(1), id: big, query: "select sleep(60)" },
    ]);
    const kill = vi
      .spyOn(ipc.admin, "kill")
      .mockResolvedValue([{ id: big, ok: true, message: null }]);
    setup("mysql");
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const ids = () =>
      [...dialog.querySelectorAll<HTMLElement>("[data-process]")].map((r) => r.dataset.process);
    await waitFor(() => expect(ids()).toEqual(["9", "100", big]));
    fireEvent.click(within(dialog).getByRole("button", { name: "Id" }));
    expect(ids()).toEqual([big, "100", "9"]);

    fireEvent.click(dialog.querySelector(`[data-process="${big}"]`) as HTMLElement);
    fireEvent.click(within(dialog).getByRole("button", { name: "Kill Query" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Kill Query" }));
    await waitFor(() => expect(kill).toHaveBeenCalledWith("c1", [big], "query"));
    expect(guard.calls).toEqual([
      ["c1", { kind: "operation", label: `Kill the query of process ${big}`, write: true }],
    ]);
  });

  it("filters by database and sorts by a column", async () => {
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([
      proc(1, { durationMs: 10 }),
      proc(2, { durationMs: 900, database: "app" }),
    ]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    await waitFor(() => expect(dialog.querySelectorAll("[data-process]")).toHaveLength(2));
    const ids = () =>
      [...dialog.querySelectorAll<HTMLElement>("[data-process]")].map((r) => r.dataset.process);
    fireEvent.click(within(dialog).getByRole("button", { name: "Started" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Started" }));
    expect(ids()).toEqual(["2", "1"]);
    fireEvent.change(within(dialog).getByLabelText("Database filter"), {
      target: { value: "shop" },
    });
    expect(ids()).toEqual(["1"]);
  });

  it("retains visible selections and drops rows hidden by a process filter", async () => {
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([proc(10, { state: "idle" }), proc(11)]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const row = (id: number) => dialog.querySelector<HTMLElement>(`[data-process="${id}"]`);
    await waitFor(() => expect(row(11)).not.toBeNull());
    fireEvent.click(row(10)!);
    fireEvent.click(row(11)!, { shiftKey: true });
    expect(within(dialog).getByText(/2 selected/)).toBeInTheDocument();

    const hideIdle = within(dialog).getByRole("checkbox", { name: "Hide idle" });
    fireEvent.click(hideIdle);
    expect(row(10)).toBeNull();
    expect(row(11)).toHaveAttribute("aria-selected", "true");
    fireEvent.click(hideIdle);

    expect(row(10)).toHaveAttribute("aria-selected", "false");
    expect(row(11)).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByText(/1 selected/)).toBeInTheDocument();
  });

  it("requires a new selection when a removed process ID later appears again", async () => {
    vi.spyOn(ipc.admin, "processes")
      .mockResolvedValueOnce([proc(11)])
      .mockResolvedValueOnce([])
      .mockResolvedValue([proc(11, { user: "another user" })]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const row = () => dialog.querySelector<HTMLElement>('[data-process="11"]');
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(row()!);
    const refresh = () => fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
    refresh();
    await within(dialog).findByText("No sessions");
    refresh();
    await within(dialog).findByText("another user");

    expect(row()).toHaveAttribute("aria-selected", "false");
    expect(within(dialog).getByRole("button", { name: "Kill Query" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Kill Connection" })).toBeDisabled();
  });

  it("drops the replaced session from the selection and preview when a refresh reuses its process ID", async () => {
    const stable = proc(10, { application: "QA control" });
    const original = proc(11, { application: "QA original", query: "select 'original'" });
    const replacement = proc(11, {
      application: "QA replacement",
      client: "127.0.0.1:15002",
      user: "qa_replacement",
      query: "select 'replacement'",
    });
    vi.spyOn(ipc.admin, "processes")
      .mockResolvedValueOnce([stable, original])
      .mockResolvedValue([{ ...stable, durationMs: 6500, waitEvent: "ClientRead" }, replacement]);
    const kill = vi.spyOn(ipc.admin, "kill").mockResolvedValue([]);
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const grid = within(dialog).getByRole("grid", { name: "Processes" });
    const row = (id: number) => grid.querySelector<HTMLElement>(`[data-process="${id}"]`);
    const preview = () => dialog.querySelector("pre");
    await within(grid).findByText("QA original");
    const toggleSelection = { ctrlKey: true, metaKey: true };
    fireEvent.click(row(10)!);
    fireEvent.click(row(11)!, toggleSelection);
    expect(within(dialog).getByText(/2 selected/)).toBeVisible();
    expect(preview()).toHaveTextContent("select 'original'");

    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
    await within(grid).findByText("QA replacement");
    expect(row(10)).toHaveAttribute("aria-selected", "true");
    expect(row(11)).toHaveAttribute("aria-selected", "false");
    expect(within(dialog).getByText(/1 selected/)).toBeVisible();
    expect(preview()).not.toBeInTheDocument();

    const killConnection = within(dialog).getByRole("button", { name: "Kill Connection" });
    fireEvent.click(row(10)!, toggleSelection);
    expect(killConnection).toBeDisabled();
    fireEvent.click(row(11)!);
    expect(preview()).toHaveTextContent("select 'replacement'");
    expect(killConnection).toBeEnabled();
    fireEvent.click(killConnection);
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Kill the connection of process 11?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(kill).not.toHaveBeenCalled();
  });

  it("offers the row actions on right-click, and Delete asks to kill the query", async () => {
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([proc(10), proc(11)]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setup();
    act(() => openProcessList("c1"));
    const dialog = await screen.findByRole("dialog", { name: "Running Queries" });
    const rowOf = (id: number) => dialog.querySelector(`[data-process="${id}"]`) as HTMLElement;
    await waitFor(() => expect(rowOf(11)).not.toBeNull());

    // A right-click selects the row it lands on.
    fireEvent.click(rowOf(10));
    fireEvent.contextMenu(rowOf(11));
    expect(rowOf(11)).toHaveAttribute("aria-selected", "true");
    expect(rowOf(10)).toHaveAttribute("aria-selected", "false");
    const menu = await screen.findByRole("menu");
    // Arrows that move in the menu leave the selection it acts on alone.
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "ArrowUp" });
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Delete" });
    expect(rowOf(11)).toHaveAttribute("aria-selected", "true");
    expect(rowOf(10)).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy Query" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("select 11"));

    fireEvent.contextMenu(rowOf(11));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Kill Connection/ }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "Kill the connection of process 11?",
    );
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    fireEvent.keyDown(within(dialog).getByRole("grid", { name: "Processes" }), { key: "Delete" });
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "Kill the query of process 11?",
    );
  });

  it("is not available for SQLite", async () => {
    const list = vi.spyOn(ipc.admin, "processes");
    setup("sqlite");
    act(() => openProcessList("c1"));
    expect(await screen.findByText("Process list is not available")).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});

describe("user management", () => {
  const app: UserState = {
    ...newUserState("mysql"),
    name: "app",
    host: "%",
    globalPrivileges: ["SELECT"],
  };
  const role: UserState = {
    ...newUserState("postgres"),
    name: "reporting",
    schemaPrivileges: [{ object: "public", privileges: ["USAGE"] }],
    tablePrivileges: [{ object: "public", privileges: ["SELECT"] }],
  };

  const openReportingSummary = async () => {
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^reporting/ }));
    return dialog;
  };

  const openReportingRole = async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: role, schemas: ["public"] });
    const dialog = await openReportingSummary();
    await within(dialog).findByLabelText("Role name");
    return dialog;
  };

  const showDatabasePrivileges = (dialog: HTMLElement) =>
    fireEvent.keyDown(within(dialog).getByRole("tab", { name: "Database Privileges" }), {
      key: "Enter",
    });

  const confirmReportingDrop = async (dialog: HTMLElement) => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Drop role" }));
    const prompt = await screen.findByRole("alertdialog");
    fireEvent.change(within(prompt).getByLabelText("Type reporting to confirm"), {
      target: { value: "reporting" },
    });
    fireEvent.click(within(prompt).getByRole("button", { name: "Drop" }));
  };

  const replacedRoleError = {
    code: "ROLE_REPLACED",
    message: "This PostgreSQL role has changed since it was loaded.",
    detail: null,
    hint: null,
    sqlstate: null,
    vendorCode: null,
    position: null,
    statementIndex: null,
    data: null,
  };

  it("revalidates a reopened SQL preview and reloads a replaced role only after discarding the draft", async () => {
    const original = { ...role, roleOid: "41001" };
    const replacement = { ...role, roleOid: "41002", schemaPrivileges: [] };
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockResolvedValueOnce({ state: original, schemas: ["public"] })
      .mockResolvedValue({ state: replacement, schemas: ["public"] });
    let failPreview!: (error: typeof replacedRoleError) => void;
    const pendingPreview = new Promise<string[]>((_, reject) => (failPreview = reject));
    const preview = vi
      .spyOn(ipc.admin, "previewUser")
      .mockResolvedValueOnce(['ALTER ROLE "reporting" RENAME TO "reporting draft"'])
      .mockReturnValueOnce(pendingPreview);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    setup();
    const dialog = await openReportingSummary();
    const roleName = await within(dialog).findByLabelText("Role name");
    const previewButton = within(dialog).getByRole("button", { name: "Preview SQL" });
    const applyButton = within(dialog).getByRole("button", { name: /^Apply/ });
    fireEvent.change(roleName, { target: { value: "reporting draft" } });
    fireEvent.click(previewButton);
    await waitFor(() => expect(dialog).toHaveTextContent("ALTER ROLE"));
    fireEvent.click(previewButton);
    fireEvent.click(previewButton);
    try {
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
      expect(dialog).not.toHaveTextContent("ALTER ROLE");
      expect(preview).toHaveBeenLastCalledWith(
        "c1",
        {
          original,
          edited: { ...original, name: "reporting draft" },
          password: null,
        },
        { database: "app" },
      );
    } finally {
      await act(async () => failPreview(replacedRoleError));
    }

    const reload = await within(dialog).findByRole("button", { name: "Reload role" });
    expect(roleName).toHaveValue("reporting draft");
    expect(applyButton).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Drop role" })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "s", ctrlKey: true });
    expect(apply).not.toHaveBeenCalled();

    fireEvent.click(reload);
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep Editing" }),
    );
    expect(roleName).toHaveValue("reporting draft");
    expect(detail).toHaveBeenCalledTimes(1);
    fireEvent.click(reload);
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Discard and Reload",
      }),
    );

    await waitFor(() =>
      expect(within(dialog).getByLabelText("Role name")).toHaveValue("reporting"),
    );
    expect(within(dialog).queryByRole("button", { name: "Reload role" })).not.toBeInTheDocument();
    showDatabasePrivileges(dialog);
    const usage = await within(dialog).findByRole("checkbox", { name: "USAGE on schema public" });
    expect(usage).not.toBeChecked();
    fireEvent.click(usage);
    fireEvent.click(applyButton);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith(
        "c1",
        {
          original: replacement,
          edited: { ...replacement, schemaPrivileges: role.schemaPrivileges },
          password: null,
        },
        { database: "app" },
      ),
    );
  });

  it("keeps an unsaved role edit when Apply returns the typed replacement error", async () => {
    const original = { ...role, roleOid: "41001" };
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: original, schemas: ["public"] });
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue({
      ...ok([]),
      error: replacedRoleError,
    });
    setup();
    const dialog = await openReportingSummary();
    const roleName = await within(dialog).findByLabelText("Role name");
    const applyButton = within(dialog).getByRole("button", { name: /^Apply/ });
    fireEvent.change(roleName, { target: { value: "reporting draft" } });
    fireEvent.click(applyButton);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(replacedRoleError.message);
    expect(roleName).toHaveValue("reporting draft");
    expect(applyButton).toBeDisabled();
    expect(apply).toHaveBeenCalledWith(
      "c1",
      { original, edited: { ...original, name: "reporting draft" }, password: null },
      { database: "app" },
    );
  });

  it("blocks another stale Drop and clears a missing role when its list is reloaded", async () => {
    const original = { ...role, roleOid: "41001" };
    const users = vi
      .spyOn(ipc.admin, "users")
      .mockResolvedValue([{ name: role.name, host: null, canLogin: true, superuser: false }]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: original, schemas: ["public"] });
    const drop = vi.spyOn(ipc.admin, "applyUser").mockRejectedValue(replacedRoleError);
    setup();
    const dialog = await openReportingSummary();
    await within(dialog).findByLabelText("Role name");
    await confirmReportingDrop(dialog);
    const reload = await within(dialog).findByRole("button", { name: "Reload role" });
    expect(within(dialog).getByRole("button", { name: "Drop role" })).toBeDisabled();
    expect(drop).toHaveBeenCalledExactlyOnceWith(
      "c1",
      { original, edited: null, password: null },
      { database: "app" },
    );
    users.mockResolvedValue([]);
    fireEvent.click(reload);
    expect(await within(dialog).findByText("Select a role")).toBeInTheDocument();
    expect(within(dialog).queryByRole("option", { name: /^reporting/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Loading the account")).not.toBeInTheDocument();
  });

  it("removes the empty users listbox while the account list loads", async () => {
    type Accounts = Awaited<ReturnType<typeof ipc.admin.users>>;
    let finish!: (accounts: Accounts) => void;
    const pending = new Promise<Accounts>((resolve) => (finish = resolve));
    vi.spyOn(ipc.admin, "users").mockReturnValue(pending);
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    try {
      const status = await dialog.findByRole("status");
      expect(status).toHaveTextContent("Loading users");
      expect(dialog.queryByRole("listbox", { name: "Users" })).not.toBeInTheDocument();
    } finally {
      await act(async () => finish([]));
    }
  });

  it("announces an empty account list outside the users listbox", async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([]);
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    expect(await dialog.findByText("No roles to show")).toHaveAttribute("role", "status");
    expect(dialog.queryByRole("listbox", { name: "Users" })).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "New role" })).toBeInTheDocument();
  });

  it("selects roles by keyboard and keeps a dirty draft until Discard is confirmed", async () => {
    const writer = { ...role, name: "writer" };
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    vi.spyOn(ipc.admin, "users").mockResolvedValue(
      [role, writer].map(({ name }) => ({ name, host: null, canLogin: true, superuser: false })),
    );
    const details = vi.spyOn(ipc.admin, "user").mockImplementation(async (_id, account) => ({
      state: account.name === role.name ? role : writer,
      schemas: ["public"],
    }));
    const apply = vi.spyOn(ipc.admin, "applyUser");
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    const list = await dialog.findByRole("listbox", { name: "Users" });
    const first = await dialog.findByRole("option", { name: role.name });
    const last = dialog.getByRole("option", { name: writer.name });
    list.focus();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(list).toHaveAttribute("aria-activedescendant", first.id);
    const name = await dialog.findByLabelText("Role name");
    expect(name).toHaveValue(role.name);
    fireEvent.change(name, { target: { value: "unsaved_role" } });
    list.focus();

    fireEvent.keyDown(list, { key: "ArrowDown", isComposing: true });
    fireEvent.keyDown(list, { key: "Home" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    fireEvent.keyDown(list, { key: "End" });
    const prompt = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    expect(first).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(prompt).getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(list).toHaveFocus());
    expect(name).toHaveValue("unsaved_role");
    expect(details).toHaveBeenCalledOnce();

    fireEvent.keyDown(list, { key: "ArrowDown" });
    const nextPrompt = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    fireEvent.click(within(nextPrompt).getByRole("button", { name: "Discard" }));
    expect(last).toHaveAttribute("aria-selected", "true");
    expect(list).toHaveAttribute("aria-activedescendant", last.id);
    expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(last);
    expect(await dialog.findByLabelText("Role name")).toHaveValue(writer.name);
    await waitFor(() => expect(list).toHaveFocus());
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(first).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "End" });
    expect(last).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "Home" });
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(apply).not.toHaveBeenCalled();
  });

  it("asks before hiding a selected NOLOGIN role and leaves no hidden Apply or Drop target", async () => {
    const group: UserState = {
      ...role,
      name: "reporting_group",
      attributes: { ...role.attributes!, login: false },
    };
    const loginAccount = { name: role.name, host: null, canLogin: true, superuser: false };
    const groupAccount = { name: group.name, host: null, canLogin: false, superuser: false };
    const load = vi
      .spyOn(ipc.admin, "users")
      .mockImplementation(async (_id, showAllRoles) =>
        showAllRoles ? [loginAccount, groupAccount] : [loginAccount],
      );
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: group, schemas: ["public"] });
    const apply = vi.spyOn(ipc.admin, "applyUser");
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    const filter = dialog.getByRole("checkbox", { name: "Show roles that cannot log in" });
    const list = await dialog.findByRole("listbox", { name: "Users" });
    fireEvent.click(filter);
    fireEvent.click(await dialog.findByRole("option", { name: /^reporting_group/ }));
    const name = await dialog.findByLabelText("Role name");
    fireEvent.change(name, { target: { value: "unsaved_group" } });
    filter.focus();
    fireEvent.click(filter);

    expect(filter).toBeChecked();
    const first = within(await screen.findByRole("alertdialog", { name: "Discard changes?" }));
    fireEvent.click(first.getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(filter).toHaveFocus());
    expect(name).toHaveValue("unsaved_group");
    expect(dialog.getByRole("option", { name: /^reporting_group/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(filter);
    const second = within(await screen.findByRole("alertdialog", { name: "Discard changes?" }));
    let finishFiltered!: (accounts: (typeof loginAccount)[]) => void;
    const filtered = new Promise<(typeof loginAccount)[]>((resolve) => (finishFiltered = resolve));
    // Force a fresh read, so the previous unfiltered result is a placeholder during the change.
    qc.removeQueries({ queryKey: adminKeys.userList("c1", false) });
    load.mockReturnValueOnce(filtered);
    try {
      fireEvent.click(second.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(filter).toHaveFocus());
      expect(load).toHaveBeenLastCalledWith("c1", false);
      expect(filter).not.toBeChecked();
      expect(dialog.queryByRole("option", { name: /^reporting_group/ })).not.toBeInTheDocument();
      expect(dialog.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
      expect(dialog.getByRole("button", { name: "Drop role" })).toBeDisabled();
      expect(list).not.toHaveAttribute("aria-activedescendant");
    } finally {
      await act(async () => finishFiltered([loginAccount]));
    }

    fireEvent.click(filter);
    fireEvent.click(await dialog.findByRole("option", { name: /^reporting_group/ }));
    expect(await dialog.findByLabelText("Role name")).toHaveValue(group.name);
    fireEvent.click(filter);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(dialog.queryByLabelText("Role name")).not.toBeInTheDocument();
    expect(apply).not.toHaveBeenCalled();
  });

  it("retries a failed account list in place and returns focus to the recovered list", async () => {
    const accounts = [{ name: role.name, host: null, canLogin: true, superuser: false }];
    let finishRetry!: (value: typeof accounts) => void;
    const retrying = new Promise<typeof accounts>((resolve) => (finishRetry = resolve));
    const load = vi
      .spyOn(ipc.admin, "users")
      .mockRejectedValueOnce(new Error("Account list temporarily unavailable"))
      .mockRejectedValueOnce(new Error("Account list still unavailable"))
      .mockReturnValueOnce(retrying);
    const details = vi.spyOn(ipc.admin, "user");
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    try {
      expect(await dialog.findByText("Account list temporarily unavailable")).toBeVisible();
      const retry = dialog.getByRole("button", { name: "Retry account list" });
      expect(dialog.queryByRole("listbox", { name: "Users" })).not.toBeInTheDocument();
      retry.focus();
      fireEvent.click(retry);
      expect(await dialog.findByText("Account list still unavailable")).toBeVisible();
      expect(retry).toHaveFocus();
      fireEvent.click(retry);
      expect(await dialog.findByText("Retrying account list")).toBeVisible();
      fireEvent.click(retry);

      await act(async () => finishRetry(accounts));
      expect(await dialog.findByRole("option", { name: role.name })).toBeVisible();
      expect(dialog.getByRole("listbox", { name: "Users" })).toHaveFocus();
      expect(dialog.queryByRole("button", { name: "Retry account list" })).not.toBeInTheDocument();
      expect(load.mock.calls).toEqual([
        ["c1", false],
        ["c1", false],
        ["c1", false],
      ]);
      expect(details).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishRetry(accounts));
    }
  });

  it("returns focus to New role when retry recovers to an empty account list", async () => {
    let finishRetry!: (value: Awaited<ReturnType<typeof ipc.admin.users>>) => void;
    const retrying = new Promise<Awaited<ReturnType<typeof ipc.admin.users>>>(
      (resolve) => (finishRetry = resolve),
    );
    const load = vi
      .spyOn(ipc.admin, "users")
      .mockRejectedValueOnce(new Error("Account list temporarily unavailable"))
      .mockReturnValueOnce(retrying);
    setup();
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    const retry = await dialog.findByRole("button", { name: "Retry account list" });
    retry.focus();
    fireEvent.click(retry);
    expect(await dialog.findByText("Retrying account list")).toBeInTheDocument();
    await act(async () => finishRetry([]));
    expect(await dialog.findByRole("status")).toHaveTextContent("No roles to show");
    expect(dialog.queryByRole("listbox", { name: "Users" })).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "New role" })).toHaveFocus();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each(["replace", "close"] as const)(
    "discards User Management approval after %s and accepts a fresh request",
    async (action) => {
      let answer!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (answer = resolve));
      const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
      const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
      if (action === "replace") vi.spyOn(ipc.admin, "processes").mockResolvedValue([]);
      setup();
      const edit = async (dialog: HTMLElement) => {
        showDatabasePrivileges(dialog);
        const usage = await within(dialog).findByRole("checkbox", {
          name: "USAGE on schema public",
        });
        fireEvent.click(usage);
        return { usage, submit: within(dialog).getByRole("button", { name: /^Apply/ }) };
      };
      const dialog = await openReportingRole();
      const { usage, submit } = await edit(dialog);
      act(() => openUserManagement("c1"));
      expect(usage).not.toBeChecked();
      fireEvent.click(submit);
      await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      const signal = confirm.mock.calls[0]?.[2];

      await act(async () => {
        if (action === "replace") openProcessList("c1");
        else closeAdmin();
        answer(true);
      });
      expect(signal?.aborted).toBe(true);
      expect(apply).not.toHaveBeenCalled();

      const reopened = await openReportingRole();
      const fresh = await edit(reopened);
      fireEvent.click(fresh.submit);
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      expect(confirm).toHaveBeenCalledTimes(2);
    },
  );

  it("retries a failed account detail read without changing the selected role", async () => {
    const result = { state: role, schemas: ["public"] };
    let finishRetry!: (detail: typeof result) => void;
    const retrying = new Promise<typeof result>((resolve) => (finishRetry = resolve));
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockRejectedValueOnce(new Error("Account details temporarily unavailable"))
      .mockReturnValueOnce(retrying);
    const apply = vi.spyOn(ipc.admin, "applyUser");
    setup();

    try {
      const dialog = await openReportingSummary();
      const selected = within(dialog).getByRole("option", { name: /^reporting/ });
      expect(
        await within(dialog).findByText("Account details temporarily unavailable"),
      ).toBeVisible();
      expect(selected).toHaveAttribute("aria-selected", "true");
      fireEvent.click(selected);
      expect(detail).toHaveBeenCalledOnce();

      fireEvent.click(within(dialog).getByRole("button", { name: "Retry account details" }));
      await waitFor(() =>
        expect(detail.mock.calls).toEqual([
          ["c1", { name: "reporting", host: null }, { database: "app" }],
          ["c1", { name: "reporting", host: null }, { database: "app" }],
        ]),
      );
      expect(within(dialog).queryByLabelText("Role name")).not.toBeInTheDocument();

      await act(async () => finishRetry(result));
      expect(await within(dialog).findByLabelText("Role name")).toHaveValue("reporting");
      expect(selected).toHaveAttribute("aria-selected", "true");
      expect(within(dialog).queryByText("Could not load the account")).not.toBeInTheDocument();
      expect(apply).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishRetry(result));
    }
  });

  it.each(["reopen", "reselect"] as const)(
    "waits for current grants before editing a MySQL account on %s",
    async (action) => {
      const auditor = { ...app, name: "auditor" };
      const updated = { ...app, globalPrivileges: ["PROCESS"] };
      const fresh = { state: updated, schemas: [] };
      let finishRead!: (value: typeof fresh) => void;
      const loading = new Promise<typeof fresh>((resolve) => (finishRead = resolve));
      vi.spyOn(ipc.admin, "users").mockResolvedValue(
        [app, auditor].map(({ name, host }) => ({ name, host, canLogin: true, superuser: false })),
      );
      let appReads = 0;
      const detail = vi.spyOn(ipc.admin, "user").mockImplementation(async (_id, account) => {
        if (account.name === auditor.name) return { state: auditor, schemas: [] };
        if (++appReads === 1) return { state: app, schemas: [] };
        return loading;
      });
      const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
      setup("mysql");
      qc.setDefaultOptions({ queries: { staleTime: 30_000, retry: false } });
      const open = async () => {
        act(() => openUserManagement("c1"));
        return await screen.findByRole("dialog", { name: "User Management" });
      };
      const select = async (dialog: HTMLElement, account: RegExp) =>
        fireEvent.click(await within(dialog).findByRole("option", { name: account }));

      try {
        let dialog = await open();
        await select(dialog, /^app/);
        expect(await within(dialog).findByRole("checkbox", { name: "SELECT" })).toBeChecked();
        if (action === "reopen") {
          fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
          await waitFor(() => expect(dialog).not.toBeInTheDocument());
          dialog = await open();
        } else {
          await select(dialog, /^auditor/);
          expect(await within(dialog).findByLabelText("User name")).toHaveValue(auditor.name);
        }

        await select(dialog, /^app/);
        expect(within(dialog).queryByLabelText("User name")).not.toBeInTheDocument();
        expect(within(dialog).queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
        expect(detail.mock.calls.filter(([, account]) => account.name === app.name)).toHaveLength(
          2,
        );
        await act(async () => finishRead(fresh));
        const selectGrant = await within(dialog).findByRole("checkbox", { name: "SELECT" });
        expect(selectGrant).not.toBeChecked();
        expect(within(dialog).getByRole("checkbox", { name: "PROCESS" })).toBeChecked();

        fireEvent.click(selectGrant);
        fireEvent.click(within(dialog).getByRole("button", { name: /^Apply/ }));
        await waitFor(() =>
          expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
            original: updated,
            edited: { ...updated, globalPrivileges: ["SELECT", "PROCESS"] },
            password: null,
          }),
        );
      } finally {
        await act(async () => finishRead(fresh));
      }
    },
  );

  it("ignores an earlier grant read still pending when User Management reopens", async () => {
    const previous = { state: app, schemas: [] };
    const updated = { ...app, globalPrivileges: ["PROCESS"] };
    let finishOld!: (value: typeof previous) => void;
    const oldRead = new Promise<typeof previous>((resolve) => (finishOld = resolve));
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: app.name, host: app.host, canLogin: true, superuser: false },
    ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockReturnValueOnce(oldRead)
      .mockResolvedValue({ state: updated, schemas: [] });
    setup("mysql");
    const openAndSelect = async () => {
      act(() => openUserManagement("c1"));
      const dialog = await screen.findByRole("dialog", { name: "User Management" });
      fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
      return dialog;
    };

    try {
      const first = await openAndSelect();
      await waitFor(() => expect(detail).toHaveBeenCalledOnce());
      fireEvent.click(within(first).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(first).not.toBeInTheDocument());

      const reopened = within(await openAndSelect());
      expect(await reopened.findByRole("checkbox", { name: "PROCESS" })).toBeChecked();
      expect(detail).toHaveBeenCalledTimes(2);
      await act(async () => finishOld(previous));
      expect(reopened.getByRole("checkbox", { name: "SELECT" })).not.toBeChecked();
      expect(reopened.getByRole("checkbox", { name: "PROCESS" })).toBeChecked();
    } finally {
      await act(async () => finishOld(previous));
    }
  });

  it("keeps staged PostgreSQL grant changes on the database named before approval", async () => {
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    const preview = vi
      .spyOn(ipc.admin, "previewUser")
      .mockResolvedValue(['REVOKE USAGE ON SCHEMA "public" FROM "reporting"']);
    setup();
    const dialog = await openReportingRole();
    showDatabasePrivileges(dialog);
    const usage = await within(dialog).findByRole("checkbox", { name: "USAGE on schema public" });
    expect(usage).toBeChecked();
    fireEvent.click(usage);
    fireEvent.click(within(dialog).getByRole("button", { name: "Preview SQL" }));
    await waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const save = within(dialog).getByRole("button", { name: /^Apply/ });
    fireEvent.click(save);
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

    await act(async () => {
      useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" });
      answer(true);
    });

    expect(apply).not.toHaveBeenCalled();
    expect(dialog).toHaveAccessibleDescription("Local · Database app");
    expect(dialog).not.toHaveTextContent("REVOKE USAGE ON SCHEMA");
    expect(usage).not.toBeChecked();
    expect(save).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "s", ctrlKey: true });
    expect(confirm).toHaveBeenCalledOnce();
    expect(preview).toHaveBeenCalledExactlyOnceWith("c1", expect.anything(), { database: "app" });
  });

  it.each([
    {
      button: "Drop role",
      title: "Drop role reporting?",
      field: "Type reporting to confirm",
      key: "s",
      cancel: "Cancel",
    },
    {
      button: "New role",
      title: "Discard changes?",
      field: "Keep Editing",
      key: "Enter",
      cancel: "Keep Editing",
    },
  ])("keeps the grant draft behind $title until its confirmation closes", async (test) => {
    const confirm = vi.spyOn(safety, "guardExecution");
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    setup();
    const dialog = await openReportingRole();
    showDatabasePrivileges(dialog);
    const usage = await within(dialog).findByRole("checkbox", { name: "USAGE on schema public" });
    fireEvent.click(usage);
    expect(usage).not.toBeChecked();

    fireEvent.click(within(dialog).getByRole("button", { name: test.button }));
    const prompt = within(await screen.findByRole("alertdialog", { name: test.title }));
    const focused =
      prompt.queryByLabelText(test.field) ?? prompt.getByRole("button", { name: test.field });
    expect(focused).toHaveFocus();
    await act(async () => fireEvent.keyDown(focused, { key: test.key, ctrlKey: true }));
    expect(confirm).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    fireEvent.click(prompt.getByRole("button", { name: test.cancel }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(usage).not.toBeChecked();
    usage.focus();
    fireEvent.keyDown(usage, { key: "s", ctrlKey: true });
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith(
        "c1",
        { original: role, edited: { ...role, schemaPrivileges: [] }, password: null },
        { database: "app" },
      ),
    );
  });

  it("blocks Drop Role's local privilege revokes while a database switch is pending", async () => {
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    setup();
    const dialog = await openReportingRole();
    await confirmReportingDrop(dialog);
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await act(async () => {
      useDatabaseSwitchStore.setState({ pending: { c1: "shop" } });
      answer(true);
    });

    expect(apply).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Drop role" })).toBeDisabled();
    act(() => useDatabaseSwitchStore.setState({ pending: {} }));
    await confirmReportingDrop(dialog);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith(
        "c1",
        { original: role, edited: null, password: null },
        { database: "app" },
      ),
    );
  });

  it("loads separate PostgreSQL grant details and previews after reopening on another database", async () => {
    const shopDetail = { state: role, schemas: ["public", "shop_only"] };
    let finishDetail!: (result: typeof shopDetail) => void;
    let finishOldPreview!: (sql: string[]) => void;
    const shop = new Promise<typeof shopDetail>((resolve) => (finishDetail = resolve));
    const appPreview = new Promise<string[]>((resolve) => (finishOldPreview = resolve));
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockResolvedValueOnce({ state: role, schemas: ["public", "app_only"] })
      .mockReturnValueOnce(shop);
    const preview = vi
      .spyOn(ipc.admin, "previewUser")
      .mockReturnValueOnce(appPreview)
      .mockResolvedValueOnce(["SELECT 'shop preview'"]);
    const previewRevoke = async (dialog: HTMLElement) => {
      await within(dialog).findByLabelText("Role name");
      showDatabasePrivileges(dialog);
      fireEvent.click(
        await within(dialog).findByRole("checkbox", { name: "USAGE on schema public" }),
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Preview SQL" }));
    };

    setup();
    const original = await openReportingSummary();
    await previewRevoke(original);
    await waitFor(() => expect(preview).toHaveBeenCalledOnce());
    expect(
      within(original).getByRole("checkbox", { name: "USAGE on schema app_only" }),
    ).toBeVisible();
    fireEvent.click(within(original).getByRole("button", { name: "Close" }));
    const discard = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    fireEvent.click(within(discard).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(useAdminStore.getState().request).toBeNull());

    act(() =>
      useConnectionsStore.getState().setInfo({ ...info("postgres"), currentDatabase: "shop" }),
    );
    const reopened = await openReportingSummary();
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(detail.mock.calls.map((call) => call[2])).toEqual([
      { database: "app" },
      { database: "shop" },
    ]);
    expect(within(reopened).queryByLabelText("Role name")).not.toBeInTheDocument();
    await act(async () => finishDetail(shopDetail));
    await previewRevoke(reopened);
    expect(
      within(reopened).getByRole("checkbox", { name: "USAGE on schema shop_only" }),
    ).toBeVisible();
    expect(
      within(reopened).queryByRole("checkbox", { name: "USAGE on schema app_only" }),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    expect(preview.mock.calls.map((call) => call[2])).toEqual([
      { database: "app" },
      { database: "shop" },
    ]);
    await act(async () => finishOldPreview(["SELECT 'old preview'"]));
    expect(reopened).toHaveTextContent("shop preview");
    expect(reopened).not.toHaveTextContent("old preview");
  });

  it("retries resolving the physical PostgreSQL maintenance database before using the role", async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: role.name, host: null, canLogin: true, superuser: false },
    ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockResolvedValue({ state: role, schemas: ["public"] });
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    const physical = { ...info("postgres"), currentDatabase: "postgres" };
    const lookup = vi
      .spyOn(ipc.connections, "list")
      .mockResolvedValueOnce([{ ...physical, profileId: "wrong-profile" }])
      .mockResolvedValueOnce([{ ...physical, connectionId: "other-connection" }, physical]);
    setup();
    act(() => useConnectionsStore.getState().setInfo({ ...physical, currentDatabase: null }));
    const dialog = await openReportingSummary();
    const retry = await within(dialog).findByRole("button", { name: "Retry" });
    expect(detail).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await within(dialog).findByLabelText("Role name");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(detail).toHaveBeenCalledExactlyOnceWith(
      "c1",
      { name: role.name, host: null },
      { database: "postgres" },
    );
    showDatabasePrivileges(dialog);
    expect(
      within(dialog).getByText(/Choose a database to edit its schema and table privileges/),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("checkbox", { name: "USAGE on schema public" }),
    ).not.toBeInTheDocument();

    await confirmReportingDrop(dialog);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith(
        "c1",
        { original: role, edited: null, password: null },
        { database: "postgres" },
      ),
    );
  });

  it("edits an account and applies the diff through the admin command", async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: "app", host: "%", canLogin: true, superuser: false },
      { name: "root", host: "localhost", canLogin: true, superuser: true },
    ]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: app, schemas: [] });
    const preview = vi
      .spyOn(ipc.admin, "previewUser")
      .mockResolvedValue(["ALTER USER 'app'@'%' IDENTIFIED BY '********'"]);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok(["GRANT …"]));
    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
    const grid = await within(dialog).findByRole("group", { name: "Global privileges" });
    expect(within(grid).getByRole("checkbox", { name: "SELECT" })).toBeChecked();
    const apply_ = within(dialog).getByRole("button", { name: /^Apply/ });
    expect(apply_).toBeDisabled();
    fireEvent.click(within(grid).getByRole("checkbox", { name: "PROCESS" }));
    fireEvent.change(within(dialog).getByLabelText("Password"), { target: { value: "s3cret!" } });

    fireEvent.click(within(dialog).getByRole("button", { name: "Preview SQL" }));
    await waitFor(() => expect(preview).toHaveBeenCalled());
    // The preview never carries the password itself.
    expect(preview.mock.calls.every(([, change]) => change.password === "********")).toBe(true);

    fireEvent.click(apply_);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith("c1", {
        original: app,
        edited: { ...app, globalPrivileges: ["SELECT", "PROCESS"] },
        password: "s3cret!",
      }),
    );
    expect(guard.calls).toEqual([
      ["c1", { kind: "operation", label: "Apply changes to user 'app'@'%'", write: true }],
    ]);
  });

  it("keeps the visible database selected when revoking its last grant outside the catalog", async () => {
    const grantOnlyDatabase = "removed_database";
    const existing = {
      ...app,
      databasePrivileges: [{ object: grantOnlyDatabase, privileges: ["SELECT"] }],
    };
    const saved = { ...existing, databasePrivileges: [] };
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: app.name, host: app.host, canLogin: true, superuser: false },
    ]);
    const details = vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: existing, schemas: [] });
    const apply = vi.spyOn(ipc.admin, "applyUser").mockImplementation(async () => {
      details.mockResolvedValue({ state: saved, schemas: [] });
      return ok(["REVOKE SELECT"]);
    });
    setup("mysql");
    qc.setDefaultOptions({ queries: { staleTime: 30_000, retry: false } });
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
    await within(dialog).findByLabelText("User name");
    showDatabasePrivileges(dialog);
    const database = await within(dialog).findByRole("combobox", { name: "Database" });
    fireEvent.change(database, { target: { value: grantOnlyDatabase } });
    const privileges = within(dialog).getByRole("group", {
      name: `Privileges on ${grantOnlyDatabase}`,
    });
    const select = within(privileges).getByRole("checkbox", { name: "SELECT" });
    expect(database).toHaveValue(grantOnlyDatabase);
    expect(select).toBeChecked();

    fireEvent.click(select);
    expect(select).not.toBeChecked();
    expect(database).toHaveValue(grantOnlyDatabase);
    fireEvent.click(within(dialog).getByRole("button", { name: /^Apply/ }));
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
        original: existing,
        edited: saved,
        password: null,
      }),
    );

    await within(dialog).findByLabelText("User name");
    showDatabasePrivileges(dialog);
    expect(await within(dialog).findByRole("combobox", { name: "Database" })).toHaveValue("app");
    expect(within(dialog).getByRole("group", { name: "Privileges on app" })).toBeVisible();
    expect(within(dialog).queryByRole("option", { name: grantOnlyDatabase })).toBeNull();
  });

  async function editMysqlGrant() {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: app.name, host: app.host, canLogin: true, superuser: false },
    ]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: app, schemas: [] });
    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    fireEvent.click(await dialog.findByRole("option", { name: /^app/ }));
    const privilege = await dialog.findByRole("checkbox", { name: "PROCESS" });
    fireEvent.click(privilege);
    return { dialog, privilege, submit: dialog.getByRole("button", { name: /^Apply/ }) };
  }

  it("keeps the MySQL grant draft unavailable for Apply until the connection recovers", async () => {
    const confirm = vi.spyOn(safety, "guardExecution");
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    const { dialog, privilege, submit } = await editMysqlGrant();
    expect(submit).toBeEnabled();

    act(() => useConnectionsStore.getState().setStatus("c1", "lost"));
    expect(submit).toBeDisabled();
    expect(dialog.getByRole("alert")).toHaveTextContent("Reconnect to continue managing accounts");
    expect(privilege).toBeChecked();
    fireEvent.keyDown(submit, { key: "s", ctrlKey: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    act(() => useConnectionsStore.getState().setStatus("c1", "reconnecting"));
    expect(submit).toBeDisabled();
    act(() => useConnectionsStore.getState().setStatus("c1", "connected"));
    expect(privilege).toBeChecked();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  });

  it("does not dispatch an approved MySQL grant after the connection drops", async () => {
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const confirm = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok([]));
    const { privilege, submit } = await editMysqlGrant();
    fireEvent.click(submit);
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());

    await act(async () => {
      useConnectionsStore.getState().setStatus("c1", "lost");
      answer(true);
    });

    expect(apply).not.toHaveBeenCalled();
    expect(privilege).toBeChecked();
    act(() => useConnectionsStore.getState().setStatus("c1", "connected"));
    fireEvent.click(submit);
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("keeps the failed draft and prevents edits while retrying Apply or refreshing accounts", async () => {
    const accounts = [{ name: "app", host: "%", canLogin: true, superuser: false }];
    let finishSave!: (result: AdminResult) => void;
    let finishRefresh!: (value: typeof accounts) => void;
    const saving = new Promise<AdminResult>((resolve) => (finishSave = resolve));
    const refreshing = new Promise<typeof accounts>((resolve) => (finishRefresh = resolve));
    const users = vi
      .spyOn(ipc.admin, "users")
      .mockResolvedValueOnce(accounts)
      .mockReturnValueOnce(refreshing);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: app, schemas: [] });
    const apply = vi
      .spyOn(ipc.admin, "applyUser")
      .mockRejectedValueOnce(new Error("Account update was rejected"))
      .mockReturnValueOnce(saving);

    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
    const name = await within(dialog).findByLabelText("User name");
    const privilege = within(dialog).getByRole("checkbox", { name: "PROCESS" });
    const submit = within(dialog).getByRole("button", { name: /^Apply/ });
    fireEvent.click(privilege);
    fireEvent.click(submit);
    expect(await within(dialog).findByText("Account update was rejected")).toBeVisible();
    expect(name).toBeEnabled();
    expect(privilege).toBeChecked();

    try {
      fireEvent.click(submit);
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      expect(apply.mock.calls[1]).toEqual(apply.mock.calls[0]);
      expect(name).toBeDisabled();
      expect(privilege).toBeDisabled();

      await act(async () => finishSave(ok(["GRANT PROCESS …"])));
      await waitFor(() => expect(users).toHaveBeenCalledTimes(2));
      expect(name).toBeDisabled();
      expect(submit).toBeDisabled();
      await act(async () => finishRefresh(accounts));
      await waitFor(() => expect(within(dialog).getByLabelText("User name")).toBeEnabled());
    } finally {
      await act(async () => {
        finishSave(ok([]));
        finishRefresh(accounts);
      });
    }
  });

  it.each(["create", "rename"] as const)(
    "retries only remaining MySQL edits after a partial account %s",
    async (operation) => {
      const creating = operation === "create";
      const name = creating ? "qa_new" : "qa_renamed";
      const target = { name, host: "%" };
      const actual: UserState = {
        ...(creating ? newUserState("mysql") : app),
        ...target,
        globalPrivileges: creating ? ["PROCESS"] : [...app.globalPrivileges, "PROCESS"],
      };
      const statements = creating
        ? [
            "CREATE USER 'qa_new'@'%' IDENTIFIED BY '********'",
            "GRANT PROCESS ON *.* TO 'qa_new'@'%'",
          ]
        : ["RENAME USER 'app'@'%' TO 'qa_renamed'@'%'"];
      vi.spyOn(ipc.admin, "users")
        .mockResolvedValueOnce(
          creating ? [] : [{ name: app.name, host: app.host, canLogin: true, superuser: false }],
        )
        .mockResolvedValue([{ ...target, canLogin: true, superuser: false }]);
      const detail = vi.spyOn(ipc.admin, "user").mockImplementation(async (_id, account) => ({
        state: account.name === app.name ? app : actual,
        schemas: [],
      }));
      const apply = vi
        .spyOn(ipc.admin, "applyUser")
        .mockResolvedValueOnce(partialUserApply(statements, "Database privilege was denied"))
        .mockResolvedValue(ok(["GRANT SELECT ON `app`.*"]));
      setup("mysql");
      act(() => openUserManagement("c1"));
      const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
      if (creating) fireEvent.click(dialog.getByRole("button", { name: "New user" }));
      else fireEvent.click(await dialog.findByRole("option", { name: /^app/ }));
      fireEvent.change(await dialog.findByLabelText("User name"), { target: { value: name } });
      if (creating) {
        fireEvent.click(dialog.getByRole("checkbox", { name: "PROCESS" }));
        fireEvent.change(dialog.getByLabelText("Password"), {
          target: { value: "fixture-password" },
        });
      }
      fireEvent.keyDown(dialog.getByRole("tab", { name: "Database Privileges" }), { key: "Enter" });
      const database = await dialog.findByRole("group", { name: "Privileges on app" });
      fireEvent.click(within(database).getByRole("checkbox", { name: "SELECT" }));
      fireEvent.click(dialog.getByRole("button", { name: creating ? /^Create/ : /^Apply/ }));
      expect(await dialog.findByText("Database privilege was denied")).toBeVisible();
      const submit = () => dialog.getByRole("button", { name: /^(Apply|Create)/ });
      await waitFor(() => expect(submit()).toBeEnabled());
      fireEvent.click(submit());

      await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      expect(apply.mock.calls[1]).toEqual([
        "c1",
        {
          original: actual,
          edited: { ...actual, databasePrivileges: [{ object: "app", privileges: ["SELECT"] }] },
          password: null,
        },
      ]);
      expect(detail).toHaveBeenCalledWith("c1", target);
    },
  );

  it("blocks MySQL Apply until account details can be reloaded after a partial update", async () => {
    const renamed = { ...app, name: "qa_renamed" };
    vi.spyOn(ipc.admin, "users")
      .mockResolvedValueOnce([{ name: app.name, host: app.host, canLogin: true, superuser: false }])
      .mockResolvedValue([
        { name: renamed.name, host: renamed.host, canLogin: true, superuser: false },
      ]);
    const detail = vi
      .spyOn(ipc.admin, "user")
      .mockResolvedValueOnce({ state: app, schemas: [] })
      .mockRejectedValueOnce(new Error("Account reload unavailable"))
      .mockResolvedValue({ state: renamed, schemas: [] });
    const apply = vi
      .spyOn(ipc.admin, "applyUser")
      .mockResolvedValue(
        partialUserApply(["RENAME USER 'app'@'%' TO 'qa_renamed'@'%'"], "Privilege update denied"),
      );
    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    fireEvent.click(await dialog.findByRole("option", { name: /^app/ }));
    fireEvent.change(await dialog.findByLabelText("User name"), {
      target: { value: renamed.name },
    });
    fireEvent.click(dialog.getByRole("checkbox", { name: "PROCESS" }));
    fireEvent.click(dialog.getByRole("button", { name: /^Apply/ }));
    expect(await dialog.findByText("Privilege update denied")).toBeVisible();

    await act(async () =>
      fireEvent.keyDown(dialog.getByRole("listbox", { name: "Users" }), {
        key: "s",
        ctrlKey: true,
      }),
    );
    expect(apply).toHaveBeenCalledOnce();
    expect(await dialog.findByText("Account reload unavailable")).toBeVisible();
    expect(dialog.getByRole("button", { name: /^Apply/ })).toBeDisabled();
    const retry = dialog.getByRole("button", { name: "Retry account details" });
    act(() => useConnectionsStore.getState().setStatus("c1", "lost"));
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(detail).toHaveBeenCalledTimes(2);
    act(() => useConnectionsStore.getState().setStatus("c1", "connected"));
    expect(retry).toBeEnabled();
    fireEvent.click(retry);

    await waitFor(() => expect(dialog.getByRole("button", { name: /^Apply/ })).toBeEnabled());
    expect(detail.mock.calls).toEqual([
      ["c1", { name: app.name, host: app.host }],
      ["c1", { name: renamed.name, host: renamed.host }],
      ["c1", { name: renamed.name, host: renamed.host }],
    ]);
    expect(dialog.getByRole("checkbox", { name: "PROCESS" })).toBeChecked();
    expect(apply).toHaveBeenCalledOnce();
  });

  it("waits for the account list to refresh after Drop before accepting a new draft", async () => {
    const accounts = [{ name: "app", host: "%", canLogin: true, superuser: false }];
    let finishRefresh!: (value: typeof accounts) => void;
    const refreshing = new Promise<typeof accounts>((resolve) => (finishRefresh = resolve));
    const users = vi
      .spyOn(ipc.admin, "users")
      .mockResolvedValueOnce(accounts)
      .mockReturnValueOnce(refreshing);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: app, schemas: [] });
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok(["DROP USER"]));

    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
    const oldName = await within(dialog).findByLabelText("User name");
    const newUser = within(dialog).getByRole("button", { name: "New user" });
    const dropUser = within(dialog).getByRole("button", { name: "Drop user" });
    fireEvent.click(dropUser);
    const confirmation = await screen.findByRole("alertdialog");
    fireEvent.change(within(confirmation).getByLabelText("Type app to confirm"), {
      target: { value: "app" },
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Drop" }));

    try {
      await waitFor(() => expect(users).toHaveBeenCalledTimes(2));
      expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
        original: app,
        edited: null,
        password: null,
      });
      expect(newUser).toBeDisabled();
      expect(dropUser).toBeDisabled();
      expect(oldName).toBeDisabled();

      await act(async () => finishRefresh([]));
      await waitFor(() => expect(newUser).toBeEnabled());
      expect(within(dialog).queryByRole("option", { name: /^app/ })).not.toBeInTheDocument();
      fireEvent.click(newUser);
      const nextName = await within(dialog).findByLabelText("User name");
      fireEvent.change(nextName, { target: { value: "replacement" } });
      expect(nextName).toHaveValue("replacement");
      expect(within(dialog).getByRole("button", { name: /^Create/ })).toBeEnabled();
    } finally {
      await act(async () => finishRefresh([]));
    }
  });

  it("asks before dropping unapplied edits, and drops accounts after a confirm", async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([
      { name: "app", host: "%", canLogin: true, superuser: false },
      { name: "root", host: "localhost", canLogin: true, superuser: true },
    ]);
    vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: app, schemas: [] });
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok(["DROP USER 'app'@'%'"]));
    setup("mysql");
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /^app/ }));
    const name = await within(dialog).findByLabelText("User name");
    fireEvent.change(name, { target: { value: "app2" } });
    fireEvent.click(within(dialog).getByRole("option", { name: /root/ }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("Discard changes?");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(within(dialog).getByLabelText("User name")).toHaveValue("app2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(within(dialog).getByLabelText("User name")).toHaveValue("app");

    fireEvent.click(within(dialog).getByRole("button", { name: "Drop user" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Drop user 'app'@'%'?");
    const dropBtn = within(confirm).getByRole("button", { name: "Drop" });
    expect(dropBtn).toBeDisabled();
    fireEvent.click(dropBtn);
    expect(apply).not.toHaveBeenCalled();
    fireEvent.change(within(confirm).getByLabelText("Type app to confirm"), {
      target: { value: "app" },
    });
    expect(dropBtn).toBeEnabled();
    fireEvent.click(dropBtn);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith("c1", { original: app, edited: null, password: null }),
    );
  });

  it("creates a PostgreSQL role", async () => {
    vi.spyOn(ipc.admin, "users").mockResolvedValue([]);
    const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue(ok(["CREATE ROLE"]));
    setup("postgres");
    act(() => openUserManagement("c1"));
    const dialog = await screen.findByRole("dialog", { name: "User Management" });
    fireEvent.click(within(dialog).getByRole("button", { name: "New role" }));
    fireEvent.change(await within(dialog).findByLabelText("Role name"), {
      target: { value: "reader" },
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Create databases/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^Create/ }));
    await waitFor(() => expect(apply).toHaveBeenCalled());
    const change = apply.mock.calls[0]![1];
    expect(change.original).toBeNull();
    expect(change.edited).toMatchObject({
      name: "reader",
      host: null,
      attributes: { login: true, createDb: true },
    });
  });

  it.each([
    { action: "creating a role", editing: false },
    { action: "removing login from an existing role", editing: true },
  ])("keeps a NOLOGIN PostgreSQL role selected after $action", async ({ editing }) => {
    let savedRole: UserState | null = editing ? role : null;
    vi.spyOn(ipc.admin, "users").mockImplementation(async (_connectionId, includeNologin) => {
      if (!savedRole || (!includeNologin && !savedRole.attributes?.login)) return [];
      return [
        {
          name: savedRole.name,
          host: null,
          canLogin: savedRole.attributes?.login ?? false,
          superuser: false,
        },
      ];
    });
    vi.spyOn(ipc.admin, "user").mockImplementation(async () => {
      if (!savedRole) throw new Error("Role is missing");
      return { state: savedRole, schemas: ["public"] };
    });
    const apply = vi
      .spyOn(ipc.admin, "applyUser")
      .mockImplementation(async (_connectionId, change) => {
        savedRole = change.edited;
        return ok([editing ? "ALTER ROLE" : "CREATE ROLE"]);
      });
    setup("postgres");
    act(() => openUserManagement("c1"));
    const dialog = within(await screen.findByRole("dialog", { name: "User Management" }));
    const showNologin = dialog.getByRole("checkbox", { name: "Show roles that cannot log in" });
    if (editing) {
      fireEvent.click(await dialog.findByRole("option", { name: /^reporting/ }));
    } else {
      fireEvent.click(dialog.getByRole("button", { name: "New role" }));
      fireEvent.change(await dialog.findByLabelText("Role name"), {
        target: { value: "reporting" },
      });
    }
    await dialog.findByLabelText("Role name");
    const login = dialog.getByRole("checkbox", { name: /Can log in/ });
    expect(login).toBeChecked();
    expect(showNologin).not.toBeChecked();
    fireEvent.click(login);
    fireEvent.click(dialog.getByRole("button", { name: editing ? /^Apply/ : /^Create/ }));
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(apply.mock.calls[0]?.[1].edited?.attributes?.login).toBe(false);

    await waitFor(() => expect(showNologin).toBeChecked());
    const selected = await dialog.findByRole("option", { name: /^reporting/ });
    expect(selected).toHaveAttribute("aria-selected", "true");
    const name = await dialog.findByLabelText("Role name");
    expect(name).toBeEnabled();
    expect(name).toHaveValue("reporting");
    expect(dialog.getByRole("checkbox", { name: /Can log in/ })).not.toBeChecked();
    expect(dialog.getByRole("button", { name: /^Apply/ })).toBeDisabled();
    fireEvent.change(name, { target: { value: "reporting_next" } });
    expect(dialog.getByRole("button", { name: /^Apply/ })).toBeEnabled();
  });
});

describe("actions", () => {
  it("registers the Connection menu actions for the active connection", async () => {
    setup("mysql");
    expect(actions.has("admin.process-list")).toBe(true);
    expect(actions.has("admin.users")).toBe(true);
    expect(actions.has("admin.new-database")).toBe(true);
    // Schemas are PostgreSQL's.
    expect(actions.has("admin.new-schema")).toBe(false);
    expect(actions.has("connection.disconnect")).toBe(true);
    vi.spyOn(ipc.admin, "processes").mockResolvedValue([]);
    await act(() => actions.run("admin.process-list"));
    expect(useAdminStore.getState().request).toEqual({ panel: "processList", connectionId: "c1" });
  });

  it("binds ⌘. to the process list outside the SQL editor, where it stays Cancel", () => {
    expect(findShortcut("Mod+.", "global")?.id).toBe("admin.process-list");
    expect(findShortcut("Mod+.", "grid")?.id).toBe("admin.process-list");
    expect(findShortcut("Mod+.", "editor")?.id).toBe("query.cancel");
    expect(findShortcut("Mod+.", "dialog")).toBeUndefined();
  });

  it("lets the Connection menu items run from the editor, not from dialogs", () => {
    for (const id of ["admin.process-list", "admin.users", "connection.disconnect"] as const) {
      expect(menuActionAllowed(id, "editor")).toBe(true);
      expect(menuActionAllowed(id, "grid-edit")).toBe(true);
      expect(menuActionAllowed(id, "dialog")).toBe(false);
    }
  });
});
