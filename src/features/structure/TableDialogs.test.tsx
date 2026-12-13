import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { NativePromptResult, NativePromptSpec } from "@/features/dialogs/nativePrompt";
import { requireCoreDialect } from "@/features/drivers/catalog";
import { ObjectsHost } from "@/features/objects/ObjectsHost";
import { closeObjectDialog, openObjectDialog } from "@/features/objects/store";
import * as safety from "@/features/safety/guard";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import {
  filterMemoryKey,
  recallFilters,
  rememberFilters,
  resetFilterMemoryForTests,
} from "@/features/table-tab/filterMemory";
import {
  recallColumnLayout,
  recallDefaultOrder,
  rememberColumnLayout,
  rememberDefaultOrder,
  resetTableViewMemoryForTests,
} from "@/features/table-tab/tableViewMemory";
import { ipc, type Dialect, type TableSummary } from "@/lib/ipc";
import { OBJECT_PLAN_CHANGED } from "@/lib/ipc/ddlPlan";
import { resetMockDdl } from "@/lib/ipc/mock/ddl";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { newFilterRow } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { useStructureStore } from "./store";
import { TableDialogs, type TableDialogState } from "./TableDialogs";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const native = vi.hoisted(() => ({
  supported: false,
  open: vi.fn<typeof import("@/features/dialogs/nativePrompt").openNativePrompt>(),
}));
vi.mock("@/features/dialogs/nativePrompt", () => ({
  supportsNativePromptWindows: () => native.supported,
  openNativePrompt: native.open,
}));

function nativePrompts() {
  native.supported = true;
  const prompts: { spec: NativePromptSpec; answer: (result: NativePromptResult | null) => void }[] =
    [];
  native.open.mockImplementation(
    (spec, _signal, handlers) =>
      new Promise((resolve) => {
        let closed = false;
        prompts.push({
          spec,
          answer: (result) => {
            closed = true;
            resolve(result);
          },
        });
        handlers?.onSession?.({
          update: () => {
            if (closed) throw new Error("Prompt channel closed");
          },
        });
      }),
  );
  return prompts;
}

function Harness({
  connectionId,
  dialect,
  initial,
}: {
  connectionId: string;
  dialect: Dialect;
  initial: TableDialogState;
}) {
  const [state, setState] = useState<TableDialogState | null>(initial);
  return (
    <TableDialogs
      connectionId={connectionId}
      dialect={dialect}
      state={state}
      onClose={() => setState(null)}
    />
  );
}

async function setup(
  initial: (tables: TableSummary[]) => TableDialogState,
  profile = "p-local-pg",
) {
  const info = await ipc.connections.connect(profile);
  useConnectionsStore.getState().add(info);
  const schema = profile === "p-local-pg" ? "public" : "main";
  const tables = await ipc.schema.tables(info.connectionId, schema);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Harness
          connectionId={info.connectionId}
          dialect={requireCoreDialect(info.driver)}
          initial={initial(tables)}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const names = async () => (await ipc.schema.tables(info.connectionId, schema)).map((t) => t.name);
  return { connectionId: info.connectionId, names, tables, qc };
}

const byName = (tables: TableSummary[], name: string) => tables.find((t) => t.name === name)!;

beforeEach(() => {
  resetPrefsForTests(DEFAULT_PREFS);
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useStructureStore.setState({ byTab: {} });
  resetFilterMemoryForTests();
  resetTableViewMemoryForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeObjectDialog();
  resetMockDdl();
  native.supported = false;
  native.open.mockReset();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

describe("sidebar table dialogs", () => {
  it("Drop requires typing the table name and closes the table's tabs", async () => {
    const { names, connectionId } = await setup((t) => ({
      kind: "drop",
      table: byName(t, "audit_log"),
    }));
    useTabsStore.getState().openTable(connectionId, { schema: "public", name: "audit_log" });
    const drop = screen.getByRole("button", { name: "Drop Table" });
    expect(drop).toBeDisabled();
    expect(screen.getByText(/CASCADE/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Type audit_log to confirm"), {
      target: { value: "audit_lo" },
    });
    expect(drop).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Type audit_log to confirm"), {
      target: { value: "audit_log" },
    });
    fireEvent.click(drop);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Dropped table audit_log"));
    expect(await names()).not.toContain("audit_log");
    expect(useTabsStore.getState().tabs).toEqual([]);
  });

  it("Drop view runs DROP VIEW", async () => {
    const apply = vi.spyOn(ipc.ddl, "apply");
    const { names } = await setup((t) => ({ kind: "drop", table: byName(t, "active_users") }));
    fireEvent.change(screen.getByLabelText("Type active_users to confirm"), {
      target: { value: "active_users" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Drop View" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(apply.mock.calls[0]?.[2]).toEqual([
      { op: "rawSql", sql: 'DROP VIEW "public"."active_users"' },
    ]);
    expect(await names()).not.toContain("active_users");
    apply.mockRestore();
  });

  it("Rename renames the table and retargets open tabs", async () => {
    const { names, connectionId } = await setup((t) => ({
      kind: "rename",
      table: byName(t, "tags"),
    }));
    const original = { schema: "public", name: "tags" };
    const renamed = { schema: "public", name: "labels" };
    const info = useConnectionsStore.getState().byId[connectionId]!.info;
    const oldKey = filterMemoryKey(info.profileId, info.currentDatabase, original);
    const newKey = filterMemoryKey(info.profileId, info.currentDatabase, renamed);
    const layout = { widths: { name: 230 }, order: ["name", "id"], hidden: [] };
    const filter = {
      filters: [newFilterRow("id", "eq", "2")],
      draft: { rows: [newFilterRow("name", "contains", "ops")], conjunction: "and" as const },
      conjunction: "and" as const,
      visible: true,
    };
    rememberColumnLayout(oldKey, layout);
    rememberDefaultOrder(oldKey, "pkDesc");
    rememberFilters(oldKey, filter);
    const id = useTabsStore.getState().openTable(connectionId, original);
    const input = screen.getByLabelText("New name");
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "labels" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(await names()).toContain("labels");
    const tab = useTabsStore.getState().tabs.find((t) => t.id === id);
    expect(tab).toMatchObject({ title: "labels", table: renamed });
    expect(recallColumnLayout(newKey)).toEqual(layout);
    expect(recallDefaultOrder(newKey)).toBe("pkDesc");
    expect(recallFilters(newKey)).toMatchObject(filter);
  });

  it("Rename keeps the staged structure edits of the table's tabs, pointed at the new name", async () => {
    const { connectionId } = await setup((t) => ({ kind: "rename", table: byName(t, "tags") }));
    const tags = { schema: "public", name: "tags" };
    const id = useTabsStore.getState().openTable(connectionId, tags, "structure");
    const { stage } = useStructureStore.getState();
    stage(id, (ops) => [
      ...ops,
      { op: "alterColumnNullable", table: tags, name: "name", nullable: true },
    ]);
    stage(id, (ops) => [...ops, { op: "setTableComment", table: tags, comment: "labels" }]);
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "labels" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const labels = { schema: "public", name: "labels" };
    const slice = useStructureStore.getState().byTab[id];
    expect(slice?.ops.map((o) => (o.op === "rawSql" ? null : o.table))).toEqual([labels, labels]);
    expect(slice?.past.at(-1)?.[0]).toMatchObject({ table: labels });
  });

  it("Truncate offers restart identity on PostgreSQL", async () => {
    const apply = vi.spyOn(ipc.ddl, "apply");
    await setup((t) => ({ kind: "truncate", table: byName(t, "posts") }));
    fireEvent.click(screen.getByRole("checkbox"));
    const go = screen.getByRole("button", { name: "Truncate" });
    expect(go).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Type posts to confirm"), {
      target: { value: "posts" },
    });
    fireEvent.click(go);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Truncated posts"));
    expect(apply.mock.calls[0]?.[2]).toEqual([
      {
        op: "truncateTable",
        table: { schema: "public", name: "posts" },
        restartIdentity: true,
        cascade: false,
      },
    ]);
    apply.mockRestore();
  });

  it("reopens native Truncate with its values after declining Safe Mode", async () => {
    const prompts = nativePrompts();
    const guard = vi.spyOn(safety, "guardExecution").mockResolvedValueOnce(false);
    const apply = vi.spyOn(ipc.ddl, "apply");
    try {
      await setup((t) => ({ kind: "truncate", table: byName(t, "posts") }));
      const values = { confirm: "posts", "restart-identity": true };
      await act(async () => prompts[0]!.answer({ buttonId: "truncate", values }));
      await waitFor(() => expect(prompts).toHaveLength(2));
      expect(apply).not.toHaveBeenCalled();
      expect(prompts[1]!.spec.fields).toEqual([
        expect.objectContaining({ id: "confirm", value: "posts" }),
        expect.objectContaining({ id: "restart-identity", value: true }),
      ]);

      await act(async () => prompts[1]!.answer({ buttonId: "truncate", values }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Truncated posts"));
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply.mock.calls[0]?.[2]).toEqual([
        expect.objectContaining({ restartIdentity: true }),
      ]);
      expect(prompts).toHaveLength(2);
    } finally {
      guard.mockRestore();
      apply.mockRestore();
    }
  });

  it("shows a native Drop error and preserves confirmation for retry or Cancel", async () => {
    const prompts = nativePrompts();
    const apply = vi
      .spyOn(ipc.ddl, "apply")
      .mockRejectedValueOnce(new Error("Blocked by a dependency"));
    try {
      const { names } = await setup((t) => ({ kind: "drop", table: byName(t, "audit_log") }));
      const values = { confirm: "audit_log", cascade: true };
      await act(async () => prompts[0]!.answer({ buttonId: "drop", values }));
      await waitFor(() => expect(prompts).toHaveLength(2));
      expect(prompts[1]!.spec.message).toContain("Blocked by a dependency");
      expect(prompts[1]!.spec.fields).toEqual([
        expect.objectContaining({ id: "confirm", value: "audit_log" }),
        expect.objectContaining({ id: "cascade", value: true }),
      ]);

      await act(async () => prompts[1]!.answer({ buttonId: "cancel", values }));
      expect(await names()).toContain("audit_log");
      expect(apply).toHaveBeenCalledTimes(1);
      expect(prompts).toHaveLength(2);
    } finally {
      apply.mockRestore();
    }
  });

  it.each([
    { operation: "drop", nativeWindow: true },
    { operation: "truncate", nativeWindow: true },
    { operation: "drop", nativeWindow: false },
    { operation: "truncate", nativeWindow: false },
  ] as const)(
    "shows and rechecks the replacement $operation plan (native: $nativeWindow)",
    async ({ operation, nativeWindow }) => {
      const prompts = nativeWindow ? nativePrompts() : [];
      const label = operation === "drop" ? "Drop Table" : "Truncate";
      const option = operation === "drop" ? "cascade" : "restart-identity";
      const values = { confirm: "posts", [option]: true };
      const plan = (revision: number) => ({
        statements: [`SELECT ${revision};`],
        warnings: [`Catalog revision ${revision}`],
        transactional: true,
      });
      const preview = vi
        .spyOn(ipc.ddl, "preview")
        .mockResolvedValueOnce(plan(1))
        .mockResolvedValueOnce(plan(2))
        .mockResolvedValue(plan(3));
      const guard = vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
      const apply = vi
        .spyOn(ipc.ddl, "apply")
        .mockRejectedValueOnce(OBJECT_PLAN_CHANGED)
        .mockResolvedValue({ executed: [], failedIndex: null, error: null, durationMs: 1 });
      await setup((tables) => ({ kind: operation, table: byName(tables, "posts") }));

      async function submit(attempt: number) {
        if (nativeWindow) {
          await waitFor(() => expect(prompts).toHaveLength(attempt + 1));
          await act(async () => prompts[attempt]!.answer({ buttonId: operation, values }));
        } else {
          fireEvent.click(screen.getByRole("button", { name: label }));
        }
      }

      async function expectReview(attempt: number, revision: number) {
        if (nativeWindow) {
          await waitFor(() => expect(prompts).toHaveLength(attempt + 1));
          const spec = prompts[attempt]!.spec;
          expect(spec.message).toContain(OBJECT_PLAN_CHANGED.message);
          expect(spec.fields).toEqual([
            expect.objectContaining({ id: "confirm", value: "posts" }),
            expect.objectContaining({ id: option, value: true }),
          ]);
          expect(spec.details?.map((item) => item.text)).toEqual([
            `SELECT ${revision};`,
            `Catalog revision ${revision}`,
          ]);
        } else {
          const dialog = screen.getByRole("alertdialog");
          expect(await within(dialog).findByText(`Catalog revision ${revision}`)).toBeVisible();
          expect(within(dialog).getByRole("alert")).toHaveTextContent(OBJECT_PLAN_CHANGED.message);
          expect(dialog.querySelector("pre")).toHaveTextContent(`SELECT ${revision};`);
          expect(within(dialog).getByLabelText("Type posts to confirm")).toHaveValue("posts");
          expect(within(dialog).getByRole("checkbox")).toBeChecked();
        }
      }

      if (!nativeWindow) {
        fireEvent.change(screen.getByLabelText("Type posts to confirm"), {
          target: { value: "posts" },
        });
        fireEvent.click(screen.getByRole("checkbox"));
      }
      await submit(0);
      await expectReview(1, 2);
      expect(guard).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledOnce();

      await submit(1);
      await expectReview(2, 3);
      expect(guard).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledOnce();

      if (nativeWindow) {
        await act(async () => prompts[2]!.answer({ buttonId: "cancel", values }));
        expect(apply).toHaveBeenCalledOnce();
      } else {
        await submit(2);
        await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply.mock.lastCall?.[4]).toEqual(plan(3));
      }
      expect(preview).toHaveBeenCalledTimes(nativeWindow ? 3 : 4);
    },
  );

  it("reviews the new Drop option before applying it after a plan rejection", async () => {
    const previous = { statements: ["SELECT 1;"], warnings: [], transactional: true };
    const replacement = { statements: ["SELECT 2;"], warnings: [], transactional: true };
    const preview = vi
      .spyOn(ipc.ddl, "preview")
      .mockResolvedValueOnce(previous)
      .mockResolvedValueOnce(previous)
      .mockResolvedValue(replacement);
    const guard = vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
    const apply = vi.spyOn(ipc.ddl, "apply").mockRejectedValueOnce(OBJECT_PLAN_CHANGED);
    await setup((tables) => ({ kind: "drop", table: byName(tables, "posts") }));
    const dialog = screen.getByRole("alertdialog");
    fireEvent.change(within(dialog).getByLabelText("Type posts to confirm"), {
      target: { value: "posts" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Drop Table" }));
    await waitFor(() => expect(dialog.querySelector("pre")).toHaveTextContent("SELECT 1;"));

    fireEvent.click(within(dialog).getByRole("checkbox"));
    expect(dialog.querySelector("pre")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Review SQL" }));
    await waitFor(() => expect(dialog.querySelector("pre")).toHaveTextContent("SELECT 2;"));
    expect(within(dialog).getByRole("button", { name: "Drop Table" })).toBeEnabled();
    expect(preview.mock.lastCall?.[2]).toEqual([expect.objectContaining({ cascade: true })]);
    expect(guard).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(apply).toHaveBeenCalledOnce();
  });

  it("New table: Preview SQL lists the problems before Create is pressed", async () => {
    await setup(() => ({ kind: "create", schema: "public" }));
    fireEvent.click(screen.getByRole("button", { name: /Preview SQL/ }));
    expect(screen.getByText("Fix these problems to see the SQL:")).toBeInTheDocument();
    expect(screen.getByText("Table name is required")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "notes" } });
    expect(screen.queryByText("Table name is required")).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelector("pre")).toHaveTextContent(/CREATE TABLE/));
  });

  it("New table: hides the previous CREATE SQL while replanning an edited draft", async () => {
    await setup(() => ({ kind: "create", schema: "public" }));
    const name = screen.getByLabelText("Table name");
    fireEvent.change(name, { target: { value: "draft_notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Preview SQL/ }));
    await waitFor(() => expect(document.querySelector("pre")).toHaveTextContent('"draft_notes"'));

    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => (resume = resolve));
    const realPreview = ipc.ddl.preview;
    const preview = vi.spyOn(ipc.ddl, "preview").mockImplementationOnce(async (...args) => {
      await waiting;
      return realPreview(...args);
    });
    try {
      fireEvent.change(name, { target: { value: "reviewed_notes" } });
      await waitFor(() => expect(preview).toHaveBeenCalledOnce());
      expect(document.querySelector("pre")).not.toBeInTheDocument();
      await act(async () => resume());
      await waitFor(() =>
        expect(document.querySelector("pre")).toHaveTextContent('"reviewed_notes"'),
      );
    } finally {
      await act(async () => resume());
      preview.mockRestore();
    }
  });

  it("New table closes at once on Escape while untouched", async () => {
    await setup(() => ({ kind: "create", schema: "public" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("New table with typed work asks Discard / Keep Editing on Escape and Cancel", async () => {
    await setup(() => ({ kind: "create", schema: "public" }));
    fireEvent.click(screen.getByRole("button", { name: /Add Column/ }));
    fireEvent.change(screen.getByLabelText("Column 2 name"), { target: { value: "body" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const ask = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    expect(ask).toHaveTextContent("the new table");
    fireEvent.click(screen.getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Column 2 name")).toHaveValue("body");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("New table cannot be dismissed while CREATE runs", async () => {
    let finish!: (r: Awaited<ReturnType<typeof ipc.ddl.apply>>) => void;
    const apply = vi
      .spyOn(ipc.ddl, "apply")
      .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await setup(() => ({ kind: "create", schema: "public" }));
    fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
    await waitFor(() => expect(apply).toHaveBeenCalled());
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => finish({ executed: [], failedIndex: null, error: null, durationMs: 1 }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Created table notes"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    apply.mockRestore();
  });

  it("New table locks the submitted design during Safe Mode and unlocks it on cancel", async () => {
    let confirm!: (allowed: boolean) => void;
    const guard = vi
      .spyOn(safety, "guardExecution")
      .mockImplementationOnce(() => new Promise((resolve) => (confirm = resolve)))
      .mockResolvedValue(true);
    try {
      const { names } = await setup(() => ({ kind: "create", schema: "public" }));
      const name = screen.getByLabelText("Table name");
      fireEvent.change(name, { target: { value: "pending_notes" } });
      fireEvent.click(screen.getByRole("button", { name: /Add Column/ }));
      const secondColumn = screen.getByLabelText("Column 2 name");
      fireEvent.change(secondColumn, { target: { value: "body" } });
      fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());

      expect(name).toBeDisabled();
      expect(secondColumn).toBeDisabled();
      expect(screen.getByLabelText("Column 2 type")).toBeDisabled();
      expect(screen.getByLabelText("Column 2 nullable")).toBeDisabled();
      expect(screen.getByLabelText("Column 2 default")).toBeDisabled();
      expect(screen.getByLabelText("Column 2 primary key")).toBeDisabled();
      expect(screen.getByLabelText("Column 2 auto increment")).toBeDisabled();
      expect(screen.getByLabelText("Column 2 comment")).toBeDisabled();
      expect(screen.getAllByRole("button", { name: "Remove column" })[1]).toBeDisabled();
      expect(screen.getAllByRole("button", { name: "Move up" })[1]).toBeDisabled();
      expect(screen.getByRole("button", { name: /Add Column/ })).toBeDisabled();
      expect(screen.getByRole("button", { name: /Preview SQL/ })).toBeEnabled();
      await act(async () => confirm(false));
      expect(name).toBeEnabled();
      expect(secondColumn).toHaveValue("body");
      expect(secondColumn).toBeEnabled();
      expect(await names()).not.toContain("pending_notes");

      fireEvent.change(name, { target: { value: "revised_notes" } });
      fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Created table revised_notes"),
      );
      expect(await names()).toContain("revised_notes");
    } finally {
      await act(async () => confirm?.(false));
      guard.mockRestore();
    }
  });

  it("New table updates a changed SQL preview before requesting Safe Mode approval", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    const { names } = await setup(() => ({ kind: "create", schema: "public" }));
    const realPreview = ipc.ddl.preview;
    const preview = vi.spyOn(ipc.ddl, "preview").mockImplementationOnce(async (...args) => {
      const shown = await realPreview(...args);
      return { ...shown, warnings: ["A warning from the previous plan"] };
    });
    const guard = vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
    const apply = vi.spyOn(ipc.ddl, "apply");
    const name = screen.getByLabelText("Table name");
    const create = screen.getByRole("button", { name: /Create Table/ });
    fireEvent.change(name, { target: { value: "reviewed_notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Preview SQL/ }));
    expect(await screen.findByText("A warning from the previous plan")).toBeVisible();

    fireEvent.click(create);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Pratinjau SQL berubah. Periksa pratinjau baru, lalu konfirmasi lagi.",
    );
    expect(screen.queryByText("A warning from the previous plan")).not.toBeInTheDocument();
    expect(name).toHaveValue("reviewed_notes");
    expect(guard).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(await names()).not.toContain("reviewed_notes");
    expect(fireEvent.keyDown(create, { key: "Enter", repeat: true })).toBe(false);

    fireEvent.click(create);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Created table reviewed_notes"));
    expect(preview).toHaveBeenCalledTimes(3);
    expect(apply.mock.calls[0]?.[4]).toMatchObject({ warnings: [] });
    expect(await names()).toContain("reviewed_notes");
  });

  it.each(["create", "rename"] as const)(
    "%s keeps the form and replaces its SQL when the backend refuses the approved plan",
    async (mode) => {
      const creating = mode === "create";
      const { names } = await setup((tables) =>
        creating
          ? { kind: "create", schema: "public" }
          : { kind: "rename", table: byName(tables, "tags") },
      );
      let approve!: (allowed: boolean) => void;
      const guard = vi
        .spyOn(safety, "guardExecution")
        .mockImplementationOnce(() => new Promise((resolve) => (approve = resolve)))
        .mockResolvedValue(true);
      const realPreview = ipc.ddl.preview;
      const preview = vi.spyOn(ipc.ddl, "preview").mockImplementationOnce(async (...args) => {
        const plan = await realPreview(...args);
        return { ...plan, statements: plan.statements.map((sql) => `/* Previous plan */ ${sql}`) };
      });
      const apply = vi.spyOn(ipc.ddl, "apply");
      const name = screen.getByLabelText(creating ? "Table name" : "New name");
      const submit = screen.getByRole("button", { name: creating ? /^Create Table/ : "Rename" });
      const draft = creating ? "new_notes" : "new_tags";

      try {
        fireEvent.change(name, { target: { value: draft } });
        fireEvent.click(submit);
        await waitFor(() => expect(guard).toHaveBeenCalledOnce());
        expect(name).toBeDisabled();
        expect(apply).not.toHaveBeenCalled();
        await act(async () => approve(true));

        expect(await screen.findByRole("alert")).toHaveTextContent(OBJECT_PLAN_CHANGED.message);
        expect(document.querySelector("pre")).toHaveTextContent(draft);
        expect(document.querySelector("pre")).not.toHaveTextContent("Previous plan");
        expect(name).toHaveValue(draft);
        expect(name).toBeEnabled();
        expect(apply.mock.calls[0]?.[4]?.statements[0]).toContain("Previous plan");
        expect(preview).toHaveBeenCalledTimes(2);
        expect(await names()).not.toContain(draft);
        if (!creating) expect(await names()).toContain("tags");

        fireEvent.click(submit);
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply.mock.calls[1]?.[4]?.statements[0]).not.toContain("Previous plan");
        expect(await names()).toContain(draft);
      } finally {
        await act(async () => approve?.(false));
      }
    },
  );

  it("New table ignores held and composing submit shortcuts and starts one fresh attempt", async () => {
    const preview = vi.spyOn(ipc.ddl, "preview");
    try {
      await setup(() => ({ kind: "create", schema: "public" }));
      const name = screen.getByLabelText("Table name");
      fireEvent.change(name, { target: { value: "keyboard_notes" } });
      const shortcut = { key: "Enter", ctrlKey: true };
      fireEvent.keyDown(name, { ...shortcut, repeat: true });
      fireEvent.keyDown(name, { ...shortcut, isComposing: true });
      expect(preview).not.toHaveBeenCalled();

      act(() => {
        fireEvent.keyDown(name, shortcut);
        fireEvent.keyDown(name, shortcut);
      });
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Created table keyboard_notes"),
      );
      expect(preview).toHaveBeenCalledOnce();
    } finally {
      preview.mockRestore();
    }
  });

  it("Rename locks the submitted name until Safe Mode is cancelled", async () => {
    let confirm!: (allowed: boolean) => void;
    const guard = vi
      .spyOn(safety, "guardExecution")
      .mockImplementationOnce(() => new Promise((resolve) => (confirm = resolve)))
      .mockResolvedValue(true);
    try {
      const { names } = await setup((tables) => ({
        kind: "rename",
        table: byName(tables, "tags"),
      }));
      const name = screen.getByLabelText("New name");
      fireEvent.change(name, { target: { value: "pending_tags" } });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());
      expect(name).toBeDisabled();

      await act(async () => confirm(false));
      expect(name).toBeEnabled();
      expect(name).toHaveValue("pending_tags");
      expect(await names()).toContain("tags");
      expect(await names()).not.toContain("pending_tags");

      fireEvent.change(name, { target: { value: "revised_tags" } });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Renamed tags to revised_tags"),
      );
      expect(await names()).toContain("revised_tags");
    } finally {
      await act(async () => confirm?.(false));
      guard.mockRestore();
    }
  });

  it.each(["before submit", "during preview"])(
    "New table keeps its draft when the database changes %s",
    async (when) => {
      const { connectionId, qc } = await setup(() => ({ kind: "create", schema: "public" }));
      const info = useConnectionsStore.getState().byId[connectionId]!.info;
      const changeDatabase = vi.spyOn(ipc.connections, "switchDatabase").mockResolvedValue({
        ...info,
        currentDatabase: "analytics",
      });
      const tableName = screen.getByLabelText("Table name");
      fireEvent.change(tableName, { target: { value: "notes" } });
      const create = screen.getByRole("button", { name: /Create Table/ });

      let resume!: () => void;
      const waiting = new Promise<void>((resolve) => (resume = resolve));
      const realPreview = ipc.ddl.preview;
      const preview = vi.spyOn(ipc.ddl, "preview").mockImplementationOnce(async (...args) => {
        const plan = await realPreview(...args);
        await waiting;
        return plan;
      });
      const apply = vi.spyOn(ipc.ddl, "apply").mockResolvedValue({
        executed: [],
        failedIndex: null,
        error: null,
        durationMs: 1,
      });

      try {
        if (when === "during preview") {
          fireEvent.click(create);
          await waitFor(() => expect(preview).toHaveBeenCalledOnce());
        }
        await act(async () => {
          expect(await switchDatabase(qc, connectionId, "analytics")).toBe(true);
        });
        if (when === "before submit") fireEvent.click(create);
        await act(async () => resume());

        expect(apply).not.toHaveBeenCalled();
        expect(preview).toHaveBeenCalledTimes(when === "during preview" ? 1 : 0);
        expect(await screen.findByRole("alert")).toHaveTextContent("The database changed");
        expect(tableName).toHaveValue("notes");
      } finally {
        await act(async () => resume());
        preview.mockRestore();
        apply.mockRestore();
        changeDatabase.mockRestore();
      }
    },
  );

  it("New table reports CREATE success without opening its tab in a later database", async () => {
    const { connectionId, qc } = await setup(() => ({ kind: "create", schema: "public" }));
    const info = useConnectionsStore.getState().byId[connectionId]!.info;
    const changeDatabase = vi.spyOn(ipc.connections, "switchDatabase").mockResolvedValue({
      ...info,
      currentDatabase: "analytics",
    });
    let finish!: (result: Awaited<ReturnType<typeof ipc.ddl.apply>>) => void;
    const preview = vi.spyOn(ipc.ddl, "preview");
    const apply = vi
      .spyOn(ipc.ddl, "apply")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const success = { executed: [], failedIndex: null, error: null, durationMs: 1 };
    try {
      fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "notes" } });
      fireEvent.click(screen.getByRole("button", { name: /Preview SQL/ }));
      await waitFor(() => expect(document.querySelector("pre")).toHaveTextContent(/CREATE TABLE/));
      fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
      const args = [
        connectionId,
        { schema: "public", name: "notes" },
        [expect.objectContaining({ op: "createTable" })],
        { database: info.currentDatabase },
      ];
      await waitFor(() =>
        expect(apply).toHaveBeenCalledWith(
          ...args,
          expect.objectContaining({ statements: [expect.stringContaining("CREATE TABLE")] }),
        ),
      );
      expect(preview).toHaveBeenCalledTimes(2);
      expect(preview).toHaveBeenNthCalledWith(1, ...args);
      expect(preview).toHaveBeenNthCalledWith(2, ...args);

      await act(async () => {
        expect(await switchDatabase(qc, connectionId, "analytics")).toBe(true);
        finish(success);
      });
      expect(toast.success).toHaveBeenCalledWith("Created table notes");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(useTabsStore.getState().tabs).toEqual([]);
    } finally {
      await act(async () => finish?.(success));
      preview.mockRestore();
      apply.mockRestore();
      changeDatabase.mockRestore();
    }
  });

  it("leaves a replacement New Table dialog open after an older CREATE finishes", async () => {
    const original = await ipc.connections.connect("p-local-pg");
    const replacement = await ipc.connections.connect("p-local-pg");
    for (const info of [original, replacement]) useConnectionsStore.getState().add(info);
    openObjectDialog({
      connectionId: original.connectionId,
      dialect: "postgres",
      dialog: { kind: "createTable", schema: "public" },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ObjectsHost />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    let finish!: (result: Awaited<ReturnType<typeof ipc.ddl.apply>>) => void;
    const apply = vi
      .spyOn(ipc.ddl, "apply")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const success = { executed: [], failedIndex: null, error: null, durationMs: 1 };
    try {
      fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "old_notes" } });
      fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      await act(async () => {
        openObjectDialog({
          connectionId: replacement.connectionId,
          dialect: "postgres",
          dialog: { kind: "createTable", schema: "inventory" },
        });
      });
      fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "new_notes" } });
      await act(async () => finish(success));

      expect(toast.success).toHaveBeenCalledWith("Created table old_notes");
      expect(screen.getByRole("dialog", { name: "New Table" })).toHaveTextContent("inventory");
      expect(screen.getByLabelText("Table name")).toHaveValue("new_notes");
    } finally {
      await act(async () => {
        finish?.(success);
        closeObjectDialog();
      });
      apply.mockRestore();
    }
  });

  it("New table validates, previews the SQL and creates the table", async () => {
    const { names } = await setup(() => ({ kind: "create", schema: "public" }));
    fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
    expect(await screen.findByText("Table name is required")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Table name"), { target: { value: "notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Column/ }));
    fireEvent.change(screen.getByLabelText("Column 2 name"), { target: { value: "body" } });
    fireEvent.click(screen.getByRole("button", { name: /Preview SQL/ }));
    await waitFor(() =>
      expect(document.querySelector("pre")).toHaveTextContent(
        'CREATE TABLE "public"."notes" ( "id" serial NOT NULL, "body" text, PRIMARY KEY ("id") )',
        { normalizeWhitespace: true },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Create Table/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Created table notes"));
    expect(await names()).toContain("notes");
    expect(useTabsStore.getState().tabs[0]).toMatchObject({
      kind: "structure",
      table: { schema: "public", name: "notes" },
    });
  });
});
