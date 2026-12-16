import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open } from "@tauri-apps/plugin-dialog";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionProfile } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { ConnectionDialog } from "./ConnectionDialog";
import { profileKeys } from "./useConnections";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  isMock: false,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const chooseFile = vi.mocked(open);
const pg = SEED_PROFILES[0]!;
const sqlite = SEED_PROFILES.find((profile) => profile.driver === "sqlite")!;

beforeEach(() => {
  chooseFile.mockReset();
  vi.mocked(toast.error).mockReset();
});

function deferredPicker() {
  let resolve!: (path: string | null) => void;
  const promise = new Promise<string | null>((done) => (resolve = done));
  return { promise, resolve };
}

function renderForm(profile: ConnectionProfile) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(profileKeys.all, SEED_PROFILES);
  const view = (selected: ConnectionProfile) => (
    <QueryClientProvider client={qc}>
      <ConnectionDialog open windowMode profile={selected} onOpenChange={vi.fn()} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(profile));
  return (selected: ConnectionProfile) => rerender(view(selected));
}

const sslButton = (label: string) =>
  within(screen.getByRole("group", { name: "SSL keys" })).getByRole("button", { name: label });

describe.each([
  { driver: "PostgreSQL", profile: pg },
  {
    driver: "Elasticsearch",
    profile: { ...pg, driver: "elasticsearch" as const, ssl: "verify-full" as const },
  },
])("$driver connection form SSL file picker", ({ profile }) => {
  it("does not attach a certificate chosen for an earlier profile", async () => {
    const oldPick = deferredPicker();
    chooseFile.mockReturnValueOnce(oldPick.promise).mockResolvedValueOnce("C:\\qa\\current-ca.pem");
    const show = renderForm(profile);
    fireEvent.click(await screen.findByRole("button", { name: "CA Cert…" }));
    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());

    show({ ...profile, id: "qa-next-ssl", name: "QA next profile" });
    expect(screen.getByLabelText("Name")).toHaveValue("QA next profile");
    await act(async () => oldPick.resolve("C:\\qa\\previous-ca.pem"));

    expect(sslButton("CA Cert…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /previous-ca/ })).not.toBeInTheDocument();
    fireEvent.click(sslButton("CA Cert…"));
    await waitFor(() => expect(sslButton("CA Cert… current-ca.pem")).toBeVisible());
  });

  it("allows one SSL picker at a time and returns focus for cancel and retry", async () => {
    const cancelled = deferredPicker();
    chooseFile
      .mockResolvedValue(null)
      .mockReturnValueOnce(cancelled.promise)
      .mockRejectedValueOnce(new Error("File dialog unavailable"))
      .mockResolvedValueOnce("C:\\qa\\retry-ca.pem");
    renderForm(profile);
    const ca = await screen.findByRole("button", { name: "CA Cert…" });
    ca.focus();
    await act(async () => {
      fireEvent.click(ca);
      fireEvent.click(sslButton("Cert…"));
    });
    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());
    expect(ca).toHaveAttribute("aria-disabled", "true");

    ca.blur();
    await act(async () => cancelled.resolve(null));
    expect(ca).toHaveAttribute("aria-disabled", "false");
    expect(ca).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();

    fireEvent.click(ca);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not open the SSL file picker", {
        description: "File dialog unavailable",
      }),
    );
    expect(ca).toHaveFocus();
    fireEvent.click(ca);
    await waitFor(() => expect(sslButton("CA Cert… retry-ca.pem")).toBeVisible());
    expect(chooseFile).toHaveBeenCalledTimes(3);
  });
});

const resourceInput = () => screen.getByLabelText("Resource file");
const resourcePicker = () => screen.getByRole("button", { name: "Choose the resource file" });
const openAdvanced = () => fireEvent.click(screen.getByRole("button", { name: "Advanced" }));

describe("Connection form SSH private key picker", () => {
  const openSsh = () => {
    fireEvent.click(screen.getByRole("button", { name: "Over SSH" }));
    return screen.getByRole("region", { name: "SSH tunnel" });
  };

  it("returns focus after cancel and failure and allows a retry", async () => {
    const cancelled = deferredPicker();
    chooseFile
      .mockReturnValueOnce(cancelled.promise)
      .mockRejectedValueOnce(new Error("Key picker unavailable"))
      .mockResolvedValueOnce("C:\\qa\\retry-key");
    renderForm(pg);
    const ssh = openSsh();
    const browse = within(ssh).getByRole("button", { name: "Browse…" });
    browse.focus();
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(browse).toHaveFocus();
    fireEvent.click(browse);
    fireEvent.click(browse);
    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());
    browse.blur();
    await act(async () => cancelled.resolve(null));
    expect(browse).toHaveFocus();
    fireEvent.click(browse);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not open the private key picker", {
        description: "Key picker unavailable",
      }),
    );
    expect(browse).toHaveFocus();
    fireEvent.click(browse);
    await waitFor(() =>
      expect(within(ssh).getByLabelText("Private key")).toHaveValue("C:\\qa\\retry-key"),
    );
  });

  it("keeps a path edited while the picker was open even if the original text is restored", async () => {
    const pending = deferredPicker();
    chooseFile.mockReturnValueOnce(pending.promise);
    renderForm(pg);
    const ssh = openSsh();
    const path = within(ssh).getByLabelText("Private key");
    fireEvent.click(within(ssh).getByRole("button", { name: "Browse…" }));
    fireEvent.change(path, { target: { value: "temporary" } });
    fireEvent.change(path, { target: { value: "" } });
    path.focus();
    await act(async () => pending.resolve("C:\\qa\\old-key"));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(path).toHaveValue("");
    expect(path).toHaveFocus();
  });

  it("associates SSH port and keep-alive errors with their own fields", async () => {
    renderForm(pg);
    const ssh = openSsh();
    fireEvent.change(within(ssh).getByLabelText("SSH host"), { target: { value: "bastion" } });
    const port = within(ssh).getByLabelText("Local port");
    const keepAlive = within(ssh).getByLabelText("Keep-alive interval (s)");
    fireEvent.change(port, { target: { value: "70000" } });
    fireEvent.change(keepAlive, { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(port).toHaveAttribute("aria-invalid", "true"));
    expect(port).toHaveAccessibleDescription("Port must be 1–65535");
    expect(keepAlive).toHaveAccessibleDescription("Must be a number");
  });
});

describe("Connection form SQLite resource file picker", () => {
  it("keeps a resource path cleared after a previously opened picker returns", async () => {
    const oldPick = deferredPicker();
    chooseFile.mockReturnValueOnce(oldPick.promise);
    renderForm(sqlite);
    openAdvanced();
    expect(resourceInput()).toHaveValue("");
    fireEvent.click(resourcePicker());
    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());

    fireEvent.change(resourceInput(), { target: { value: "C:\\qa\\typed.sqliterc" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear the resource file" }));
    expect(resourceInput()).toHaveValue("");
    await act(async () => oldPick.resolve("C:\\qa\\old.sqliterc"));

    expect(resourceInput()).toHaveValue("");
  });

  it("keeps the other profile's draft through a stale reply and can retry a failed picker", async () => {
    const oldPick = deferredPicker();
    chooseFile
      .mockReturnValueOnce(oldPick.promise)
      .mockRejectedValueOnce(new Error("Resource picker unavailable"))
      .mockResolvedValueOnce("C:\\qa\\fresh.sqliterc");
    const show = renderForm(sqlite);
    openAdvanced();
    fireEvent.click(resourcePicker());
    fireEvent.click(resourcePicker());
    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());

    show({ ...sqlite, id: "qa-next-sqlite", name: "QA next SQLite profile" });
    openAdvanced();
    expect(resourcePicker()).toHaveAttribute("aria-disabled", "false");
    fireEvent.change(resourceInput(), { target: { value: "C:\\qa\\new-profile.sqliterc" } });
    resourceInput().focus();
    await act(async () => oldPick.resolve("C:\\qa\\old-profile.sqliterc"));
    expect(resourceInput()).toHaveValue("C:\\qa\\new-profile.sqliterc");
    expect(resourceInput()).toHaveFocus();

    const button = resourcePicker();
    button.focus();
    fireEvent.click(button);
    button.blur();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not open the resource file picker", {
        description: "Resource picker unavailable",
      }),
    );
    expect(button).toHaveFocus();
    expect(resourceInput()).toHaveValue("C:\\qa\\new-profile.sqliterc");

    fireEvent.click(button);
    await waitFor(() => expect(resourceInput()).toHaveValue("C:\\qa\\fresh.sqliterc"));
    expect(chooseFile).toHaveBeenCalledTimes(3);
  });
});
