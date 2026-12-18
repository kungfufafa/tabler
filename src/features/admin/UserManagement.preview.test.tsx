import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { UserManagementDialog } from "./UserManagement";
import { newUserState } from "./users";

vi.mock("@/features/safety/guard", () => ({ guardExecution: vi.fn(async () => true) }));

afterEach(() => {
  useConnectionsStore.getState().remove("c1");
  vi.restoreAllMocks();
});

it("previews PostgreSQL table privileges from the schema grid", async () => {
  const account = { ...newUserState("postgres"), name: "reader" };
  useConnectionsStore.getState().add({
    connectionId: "c1",
    profileId: "p1",
    driver: "postgres",
    name: "Scratch PostgreSQL",
    color: null,
    serverVersion: "17",
    currentDatabase: "sandbox",
    currentUser: "qa",
    tunnel: null,
    readOnly: false,
  });
  vi.spyOn(ipc.admin, "users").mockResolvedValue([
    { name: account.name, host: account.host, canLogin: true, superuser: false },
  ]);
  vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: account, schemas: ["public"] });
  vi.spyOn(ipc.schema, "databases").mockResolvedValue([
    { name: "sandbox", owner: null, encoding: "UTF8", isCurrent: true },
  ]);
  const preview = vi
    .spyOn(ipc.admin, "previewUser")
    .mockResolvedValue([
      'GRANT TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA "public" TO "reader"',
    ]);
  const apply = vi.spyOn(ipc.admin, "applyUser");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <UserManagementDialog
        connectionId="c1"
        driver="postgres"
        connectionName="Scratch PostgreSQL"
        currentDatabase="sandbox"
        currentUser="qa"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole("dialog", { name: "User Management" });
  const editor = within(dialog);
  fireEvent.click(await editor.findByRole("option", { name: /^reader/ }));
  await editor.findByLabelText("Role name");
  fireEvent.keyDown(editor.getByRole("tab", { name: "Database Privileges" }), { key: "Enter" });
  for (const privilege of ["TRUNCATE", "REFERENCES", "TRIGGER"]) {
    fireEvent.click(
      await editor.findByRole("checkbox", { name: `${privilege} on all tables in public` }),
    );
  }
  fireEvent.click(editor.getByRole("button", { name: "Preview SQL" }));
  await waitFor(() =>
    expect(dialog.querySelector("pre")).toHaveTextContent("GRANT TRUNCATE, REFERENCES, TRIGGER"),
  );
  expect(preview).toHaveBeenCalledWith(
    "c1",
    expect.objectContaining({
      edited: expect.objectContaining({
        tablePrivileges: [{ object: "public", privileges: ["TRUNCATE", "REFERENCES", "TRIGGER"] }],
      }),
    }),
    { database: "sandbox" },
  );
  expect(apply).not.toHaveBeenCalled();
});

it("hides the previous MySQL SQL preview while the edited draft is loading or fails", async () => {
  const account = { ...newUserState("mysql"), name: "reader", host: "localhost" };
  useConnectionsStore.getState().add({
    connectionId: "c1",
    profileId: "p1",
    driver: "mysql",
    name: "Scratch MySQL",
    color: null,
    serverVersion: "x",
    currentDatabase: "sandbox",
    currentUser: "qa",
    tunnel: null,
    readOnly: false,
  });
  vi.spyOn(ipc.admin, "users").mockResolvedValue([
    { name: account.name, host: account.host, canLogin: true, superuser: false },
  ]);
  vi.spyOn(ipc.admin, "user").mockResolvedValue({ state: account, schemas: [] });
  vi.spyOn(ipc.schema, "databases").mockResolvedValue([
    { name: "sandbox", owner: null, encoding: "utf8mb4", isCurrent: true },
  ]);
  let failPreview!: () => void;
  const nextPreview = new Promise<string[]>((_resolve, reject) => {
    failPreview = () => reject(new Error("Preview unavailable"));
  });
  const preview = vi
    .spyOn(ipc.admin, "previewUser")
    .mockResolvedValueOnce(["GRANT SELECT ON `sandbox`.* TO 'reader'@'localhost'"])
    .mockReturnValueOnce(nextPreview);
  const apply = vi.spyOn(ipc.admin, "applyUser").mockResolvedValue({
    executed: [],
    failedIndex: null,
    error: null,
    durationMs: 1,
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <UserManagementDialog
        connectionId="c1"
        driver="mysql"
        connectionName="Scratch MySQL"
        currentDatabase="sandbox"
        currentUser="qa"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );

  const dialog = await screen.findByRole("dialog", { name: "User Management" });
  const editor = within(dialog);
  fireEvent.click(await editor.findByRole("option", { name: /^reader/ }));
  await editor.findByLabelText("User name");
  fireEvent.keyDown(editor.getByRole("tab", { name: "Database Privileges" }), { key: "Enter" });
  const grants = within(await editor.findByRole("group", { name: "Privileges on sandbox" }));
  fireEvent.click(grants.getByRole("checkbox", { name: "SELECT" }));
  fireEvent.click(editor.getByRole("button", { name: "Preview SQL" }));
  await waitFor(() => expect(dialog.querySelector("pre")).toHaveTextContent("GRANT SELECT"));

  try {
    fireEvent.click(grants.getByRole("checkbox", { name: "INSERT" }));
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    expect(dialog.querySelector("pre")).toBeNull();

    await act(async () => failPreview());
    expect(await editor.findByText("Preview unavailable")).toBeVisible();
    expect(dialog.querySelector("pre")).toBeNull();

    const applyButton = editor.getByRole("button", { name: /^Apply/ });
    expect(applyButton).toBeEnabled();
    fireEvent.click(applyButton);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledExactlyOnceWith("c1", {
        original: account,
        edited: {
          ...account,
          databasePrivileges: [{ object: "sandbox", privileges: ["SELECT", "INSERT"] }],
        },
        password: null,
      }),
    );
  } finally {
    await act(async () => failPreview());
  }
});
