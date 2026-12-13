import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { applyToEditor } from "@/features/editor/editorStates";
import { openSqlInNewQueryTab } from "@/features/editor/openSql";
import {
  pendingObjectOps,
  resetPendingObjectOps,
  stageObjectOp,
} from "@/features/objects/pendingOps";
import { setResultEditability, setResultStaging, useResultsStore } from "@/features/results/store";
import * as safety from "@/features/safety/guard";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { abandonSafetyPrompts, requestSafetyPrompt } from "@/features/safety/store";
import { emptyStaging, pendingCount, setCell } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import {
  ipc,
  type ConnectionInfo,
  type DefinitionRestore,
  type Driver,
  type TableRef,
  type Value,
  type WorkspaceGroup,
  type WorkspacePlan,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { markDefinition, resetDefinitions } from "./definitions";
import { resetRowContexts, rowContextOf, setRowContext } from "./rowContext";
import { openWorkspaceSheet, resetCommitStore, setFailure, useCommitStore } from "./store";
import { commitWorkspace } from "./workspace";
import { WorkspaceSheet } from "./WorkspaceSheet";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// CodeMirror (the SQL blocks) measures text ranges, which jsdom does not lay out.
if (!Range.prototype.getClientRects) {
  const empty = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  Range.prototype.getClientRects = empty as unknown as Range["getClientRects"];
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}

const CONN = "c1";
const USERS: TableRef = { schema: "shop", name: "users" };
const int = (v: number): Value => ({ t: "int", v });
const text = (v: string): Value => ({ t: "text", v });

function useConnection(driver: Driver) {
  useConnectionsStore.setState({
    byId: {
      [CONN]: { info: { connectionId: CONN, driver, name: "Shop" } as ConnectionInfo },
    },
    order: [CONN],
    activeId: CONN,
  } as never);
}

/** A table tab with one staged edit (rows only). */
function rowsTab(table = USERS) {
  const tabId = useTabsStore.getState().openTable(CONN, table, "table");
  const original = [int(1), text("a")];
  useTableTabsStore.getState().ensure(tabId);
  useTableTabsStore.getState().update(tabId, {
    staging: setCell(emptyStaging(), "pk:1", 1, text("z"), original),
    stagedOn: "id\u0000name",
  });
  setRowContext(tabId, {
    table,
    columns: [
      { name: "id", isPk: true },
      { name: "name", isPk: false },
    ].map((c, i) => ({
      ...c,
      ordinal: i + 1,
      dataType: i === 0 ? "int4" : "text",
      kind: i === 0 ? "int" : "text",
      nullable: !c.isPk,
      defaultExpr: null,
      isAutoIncrement: c.isPk,
    })) as never,
    signature: "id\u0000name",
    identity: "pk",
    keys: new Map([["pk:1", { kind: "pk", value: { id: int(1) } }]]),
  });
  return tabId;
}

function previewStub(atomic: boolean) {
  return vi.spyOn(ipc.workspace, "preview").mockImplementation(async (_c, groups) => ({
    groups: groups.map((g: WorkspaceGroup) => ({
      statements: [
        g.kind === "rows"
          ? "UPDATE `users` SET `name` = 'z' WHERE `id` = 1"
          : g.kind === "definition"
            ? "CREATE VIEW v AS SELECT 1"
            : "ALTER TABLE `users` COMMENT = 'people'",
      ],
      warnings: [],
      transactional: true,
      error: null,
    })),
    atomic,
  }));
}

beforeEach(() => {
  resetPrefsForTests({ ...DEFAULT_PREFS, confirmCommit: false });
  resetCommitStore();
  resetRowContexts();
  resetDefinitions();
  resetPendingObjectOps();
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useStructureStore.setState({ byTab: {} });
  useResultsStore.setState({ edits: {}, editability: {}, pins: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

const sheet = () => screen.findByRole("dialog", { name: "Preview Changes" });

const STALE_PRIMARY_KEY =
  "The table's primary key changed. Refresh the data and stage the changes again.";

function failedPlan(message: string, code: string): WorkspacePlan {
  return {
    atomic: false,
    groups: [
      {
        statements: [],
        warnings: [],
        transactional: true,
        error: {
          code,
          message,
          detail: null,
          hint: null,
          sqlstate: null,
          vendorCode: null,
          position: null,
          statementIndex: null,
          data: null,
        },
      },
    ],
  };
}

it.each([false, true])(
  "localizes result metadata problems in the review (native: %s)",
  async (native) => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    useConnection("postgres");
    const tabId = useTabsStore.getState().newQuery(CONN);
    const resultId = "held-result";
    setResultStaging(tabId, resultId, () =>
      setCell(emptyStaging(), "r0", 1, text("z"), [int(1), text("a")]),
    );
    let latest: nativePrompt.NativePromptSpec | undefined;
    if (native) {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, _signal, handlers) => {
        latest = spec;
        handlers?.onSession?.({ update: (next) => (latest = next) });
        return new Promise(() => {});
      });
    }
    const shows = (...parts: string[]) =>
      waitFor(() => {
        const shown = native ? latest?.details?.[0]?.text : screen.getByRole("alert").textContent;
        for (const part of parts) expect(shown).toContain(part);
      });

    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => {
      if (native) expect(latest?.message).toBe("Shop: 1 pending change.");
      else
        expect(screen.getByRole("dialog", { name: "Preview Changes" })).toHaveAccessibleDescription(
          "Shop: 1 pending change.",
        );
    });
    const recovery = "Buka hasil yang berisi perubahan tertunda untuk memeriksa tabel sumbernya.";
    await shows("Tabel sumber hasil belum diverifikasi pada sesi ini", recovery);

    act(() => setResultEditability(tabId, resultId, CONN, { kind: "pending" }));
    await shows("Tabel sumber hasil masih dimuat");

    const reason = "SQLSTATE HY000 while opening inventory.items";
    act(() => setResultEditability(tabId, resultId, CONN, { kind: "readOnly", reason }));
    await shows("Perubahan ini tidak dapat disimpan", reason, recovery);
  },
);

it.each([false, true])(
  "recovers from a stale primary key without discarding staged work (native: %s)",
  async (native) => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    useConnection("postgres");
    const tabId = rowsTab();
    const staged = useTableTabsStore.getState().slices[tabId]!.staging;
    const raw = "could not read constraint metadata for shop.users";
    const preview = previewStub(true)
      .mockResolvedValueOnce(failedPlan(raw, "DB_ERROR"))
      .mockResolvedValue(failedPlan(STALE_PRIMARY_KEY, "INVALID_INPUT"));

    let latest: nativePrompt.NativePromptSpec | undefined;
    let action: nativePrompt.NativePromptHandlers["onAction"];
    let answer: (result: nativePrompt.NativePromptResult) => void;
    if (native) {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, _signal, handlers) => {
        latest = spec;
        action = handlers?.onAction;
        handlers?.onSession?.({ update: (next) => (latest = next) });
        return new Promise((resolve) => (answer = resolve));
      });
    }
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const localized = "Kunci primer tabel berubah. Muat ulang data, lalu ulangi perubahan Anda.";
    const recovery =
      "Perubahan tertunda tetap ada saat pratinjau ditutup. Urungkan atau buang edit lama di tab sumbernya, lalu muat ulang data dan ulangi edit.";
    const back = "Kembali ke ruang kerja";
    if (native) {
      await waitFor(() => expect(latest?.details?.[0]?.text).toContain(raw));
      expect(latest?.defaultButtonId).toBe("retryPreview");
      await act(async () => action!("retryPreview", {}));
      await waitFor(() => expect(latest?.details?.[0]?.text).toContain(localized));
      expect(latest?.message).toBe(`Shop: 1 pending change.\n${recovery}`);
      expect(latest?.buttons.find((button) => button.label === "Commit")?.disabled).toBe(true);
      expect(latest?.buttons.map((button) => button.id)).not.toContain("retryPreview");
      expect(latest?.defaultButtonId).toBe("cancel");
      expect(latest?.buttons.find((button) => button.id === "cancel")?.label).toBe(back);
      // An already delivered shortcut from the previous spec must not retry the stale key.
      await act(async () => action!("retryPreview", {}));
      await act(async () => answer({ buttonId: "cancel", values: {} }));
    } else {
      const dialog = await sheet();
      expect(await within(dialog).findByText(raw)).toBeInTheDocument();
      const retry = within(dialog).getByRole("button", { name: "Retry Preview" });
      act(() => retry.focus());
      fireEvent.click(retry);
      expect(await within(dialog).findByText(localized)).toBeInTheDocument();
      expect(dialog).toHaveAccessibleDescription(`Shop: 1 pending change. ${recovery}`);
      expect(within(dialog).getByRole("button", { name: /^Commit/ })).toBeDisabled();
      expect(
        within(dialog).queryByRole("button", { name: "Retry Preview" }),
      ).not.toBeInTheDocument();
      const backButton = within(dialog).getByRole("button", { name: back });
      expect(backButton).toHaveFocus();
      fireEvent.click(backButton);
    }
    expect(useCommitStore.getState().sheet).toBeNull();
    expect(useTableTabsStore.getState().slices[tabId]!.staging).toBe(staged);
    expect(preview).toHaveBeenCalledTimes(2);
  },
);

describe("the Preview SQL sheet's commit eligibility", () => {
  function appliedChanges() {
    vi.spyOn(safety, "guardExecution").mockResolvedValue(true);
    return vi.spyOn(ipc.workspace, "apply").mockImplementation(async (_connectionId, groups) => ({
      success: true,
      atomic: true,
      groups: groups.map(() => ({
        status: "applied",
        sql: [],
        executed: [],
        failedIndex: null,
        rows: [],
        routine: null,
        error: null,
      })),
      failedGroup: null,
      error: null,
      durationMs: 1,
    }));
  }

  function holdPreview(preview: ReturnType<typeof previewStub>, error?: Error) {
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    const answer = preview.getMockImplementation()!;
    preview.mockImplementationOnce(async (...args) => {
      await waiting;
      if (error) throw error;
      return answer(...args);
    });
    return finish;
  }

  it.each([false, true])(
    "keeps a transaction-level error in the reopened review until a successful retry (native: %s)",
    async (native) => {
      useConnection("postgres");
      const tabs = [rowsTab(), rowsTab({ schema: "shop", name: "orders" })];
      previewStub(true);
      const message = "The transaction could not commit because a deferred constraint failed";
      const detail = "The referenced record no longer exists.";
      const error = { ...failedPlan(message, "QUERY_FAILED").groups[0]!.error!, detail };
      const apply = appliedChanges().mockImplementationOnce(async (_connectionId, groups) => ({
        success: false,
        atomic: true,
        groups: groups.map(() => ({
          status: "rolledBack",
          sql: [],
          executed: [],
          failedIndex: null,
          rows: [],
          routine: null,
          error: null,
        })),
        failedGroup: null,
        error,
        durationMs: 1,
      }));
      let latest: nativePrompt.NativePromptSpec | undefined;
      let action: nativePrompt.NativePromptHandlers["onAction"];
      let answer: ((result: nativePrompt.NativePromptResult) => void) | undefined;
      if (native) {
        vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
        vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, signal, handlers) => {
          latest = spec;
          action = handlers?.onAction;
          handlers?.onSession?.({ update: (next) => (latest = next) });
          return new Promise((resolve) => {
            answer = resolve;
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          });
        });
      }
      const commit = async () => {
        if (native) {
          const button = () => latest?.buttons.find(({ label }) => label === "Commit");
          await waitFor(() => expect(button()?.disabled).toBe(false));
          await act(async () => action?.(button()!.id, {}));
        } else {
          const button = within(await sheet()).getByRole("button", { name: /^Commit/ });
          await waitFor(() => expect(button).toBeEnabled());
          await act(async () => fireEvent.click(button));
        }
      };
      const expectFailure = async () => {
        if (native) {
          expect(latest?.details).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                text: `${message}\n\n${detail}\n\nAll changes were reverted.`,
              }),
            ]),
          );
        } else {
          const alert = within(await sheet()).getByRole("alert");
          expect(alert).toHaveTextContent(message);
          expect(alert).toHaveTextContent(detail);
          expect(alert).toHaveTextContent("All changes were reverted.");
        }
      };

      render(<WorkspaceSheet />);
      act(() => openWorkspaceSheet(CONN));
      await commit();
      expect(apply).toHaveBeenCalledOnce();
      expect(useCommitStore.getState().failures[CONN]).toMatchObject({ key: null, message });
      for (const tabId of tabs)
        expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);
      await expectFailure();

      if (native) await act(async () => answer?.({ buttonId: "cancel", values: {} }));
      else fireEvent.click(within(await sheet()).getByRole("button", { name: "Cancel" }));
      expect(useCommitStore.getState().sheet).toBeNull();
      act(() => openWorkspaceSheet(CONN));
      await expectFailure();
      await commit();

      expect(apply.mock.calls).toEqual([apply.mock.calls[0], apply.mock.calls[0]]);
      expect(useCommitStore.getState().failures[CONN]).toBeUndefined();
      expect(useCommitStore.getState().sheet).toBeNull();
      for (const tabId of tabs)
        expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(0);
    },
  );

  it("shows a row commit error again only while its failed staging is unchanged", async () => {
    useConnection("mysql");
    const tabId = rowsTab();
    const originalSql = "UPDATE `users` SET `name` = 'z' WHERE `id` = 1";
    const correctedSql = "UPDATE `users` SET `name` = 'corrected' WHERE `id` = 1";
    vi.spyOn(ipc.workspace, "preview").mockImplementation(async (_connectionId, groups) => ({
      atomic: true,
      groups: groups.map((group) => {
        const change = group.kind === "rows" ? group.request.changes[0] : undefined;
        const name = change?.op === "update" ? change.changes.name : undefined;
        return {
          statements: [name?.t === "text" && name.v === "corrected" ? correctedSql : originalSql],
          warnings: [],
          transactional: true,
          error: null,
        };
      }),
    }));
    const message = "Duplicate entry 'z' for key 'users.name'";
    const error = failedPlan(message, "QUERY_FAILED").groups[0]!.error!;
    const apply = appliedChanges().mockResolvedValueOnce({
      success: false,
      atomic: true,
      groups: [
        {
          status: "failed",
          sql: [originalSql],
          executed: [],
          failedIndex: 0,
          rows: [{ rowId: "pk:1", op: "update", affected: 0, returned: null, error }],
          routine: null,
          error,
        },
      ],
      failedGroup: 0,
      error,
      durationMs: 1,
    });
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    let dialog = await sheet();
    const commit = () => within(dialog).getByRole("button", { name: /^Commit/ });
    const close = async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    };
    await waitFor(() => expect(commit()).toBeEnabled());
    fireEvent.click(commit());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
    await close();

    act(() => openWorkspaceSheet(CONN));
    dialog = await sheet();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(message);
    await close();

    act(() => {
      useTableTabsStore.getState().update(tabId, ({ staging }) => ({
        staging: setCell(staging, "pk:1", 1, text("corrected"), [int(1), text("a")]),
      }));
    });
    act(() => openWorkspaceSheet(CONN));
    dialog = await sheet();
    await waitFor(() => expect(dialog).toHaveTextContent(correctedSql));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);
    expect(apply).toHaveBeenCalledOnce();

    fireEvent.click(commit());
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(apply).toHaveBeenCalledTimes(2);
    const updated = apply.mock.calls[1]?.[1][0];
    expect(updated).toMatchObject({
      kind: "rows",
      request: { changes: [{ op: "update", changes: { name: text("corrected") } }] },
    });
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(0);
  });

  it("expires a SQLite rollback with no failing group after correcting one of its two staged rows", async () => {
    useConnection("sqlite");
    const tabId = rowsTab();
    const context = rowContextOf(tabId)!;
    setRowContext(tabId, {
      ...context,
      keys: new Map([...context.keys, ["pk:2", { kind: "pk", value: { id: int(2) } }]]),
    });
    const stageSecondRow = (value: string) =>
      useTableTabsStore.getState().update(tabId, ({ staging }) => ({
        staging: setCell(staging, "pk:2", 1, text(value), [int(2), text("b")]),
      }));
    stageSecondRow("z");
    vi.spyOn(ipc.workspace, "preview").mockImplementation(async (_connectionId, groups) => ({
      atomic: true,
      groups: groups.map((group) => ({
        statements:
          group.kind === "rows"
            ? group.request.changes.map((change) => {
                const name = change.op === "update" ? change.changes.name : undefined;
                const note = name?.t === "text" && name.v === "corrected" ? "corrected" : "z";
                return `UPDATE "users" SET "name" = '${note}' WHERE "id" = ${change.rowId.slice(3)}`;
              })
            : [],
        warnings: [],
        transactional: true,
        error: null,
      })),
    }));
    const message = "UNIQUE constraint failed: users.name";
    const error = failedPlan(message, "DB_ERROR").groups[0]!.error!;
    const apply = appliedChanges().mockImplementationOnce(async (_connectionId, _groups, plan) => ({
      success: false,
      atomic: true,
      groups: [
        {
          status: "rolledBack",
          sql: plan?.groups[0]?.statements ?? [],
          executed: [],
          failedIndex: null,
          rows: [],
          routine: null,
          error: null,
        },
      ],
      failedGroup: null,
      error,
      durationMs: 1,
    }));

    let latest: nativePrompt.NativePromptSpec | undefined;
    let action: nativePrompt.NativePromptHandlers["onAction"];
    let answer: ((result: nativePrompt.NativePromptResult) => void) | undefined;
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, signal, handlers) => {
      latest = spec;
      action = handlers?.onAction;
      handlers?.onSession?.({ update: (next) => (latest = next) });
      return new Promise((resolve) => {
        answer = resolve;
        signal?.addEventListener("abort", () => resolve(null), { once: true });
      });
    });
    const open = () => {
      latest = undefined;
      act(() => openWorkspaceSheet(CONN));
    };
    const cancel = () => act(async () => answer?.({ buttonId: "cancel", values: {} }));
    const commit = async () => {
      const button = () => latest?.buttons.find(({ label }) => label === "Commit");
      await waitFor(() => expect(button()?.disabled).toBe(false));
      await act(async () => action?.(button()!.id, {}));
    };
    const rollback = () => latest?.details?.find(({ label }) => label === "Commit failed")?.text;
    render(<WorkspaceSheet />);
    open();
    await commit();
    expect(rollback()).toContain(message);
    expect(rollback()).toContain("All changes were reverted.");
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(2);
    await cancel();
    open();
    await waitFor(() => expect(rollback()).toContain(message));
    await cancel();

    act(() => stageSecondRow("corrected"));
    open();
    await waitFor(() => {
      const rows = latest?.details?.find(({ label }) => label === "Rows · users")?.text;
      expect(rows).toContain("'z' WHERE \"id\" = 1");
      expect(rows).toContain("'corrected' WHERE \"id\" = 2");
    });
    expect(rollback()).toBeUndefined();
    await commit();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(useCommitStore.getState().sheet).toBeNull();
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(0);
  });

  it("requires a visible review before retrying a workspace commit whose reply was lost", async () => {
    useConnection("sqlite");
    const tabId = rowsTab();
    const original = useTableTabsStore.getState().slices[tabId]!.staging;
    previewStub(true).mockRejectedValueOnce(new Error("Preview unavailable"));
    const apply = appliedChanges().mockRejectedValueOnce(new Error("The reply was lost"));
    render(<WorkspaceSheet />);
    const quickCommit = () =>
      act(async () => {
        expect(await commitWorkspace(CONN)).toBe(false);
      });

    await quickCommit();
    expect(apply).not.toHaveBeenCalled();
    expect(useCommitStore.getState().failures[CONN]).toBeUndefined();
    expect(useCommitStore.getState().sheet).toBeNull();

    await quickCommit();
    expect(apply).toHaveBeenCalledOnce();
    expect(useTableTabsStore.getState().slices[tabId]!.staging).toBe(original);
    expect(useCommitStore.getState().failures[CONN]).toMatchObject({
      key: null,
      message: "The result could not be confirmed. Check the database before retrying it.",
      detail: "The reply was lost",
    });
    const expectWarning = async () => {
      const dialog = await sheet();
      const notice = within(dialog).getByRole("alert");
      expect(notice).toHaveTextContent("Check the database before retrying");
      expect(notice).toHaveTextContent("The reply was lost");
      expect(notice).not.toHaveTextContent(/reverted|stay committed/);
      return dialog;
    };
    const first = await expectWarning();
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(first).not.toBeInTheDocument());

    await quickCommit();
    expect(apply).toHaveBeenCalledOnce();
    const retry = await expectWarning();
    const commit = within(retry).getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(commit).toBeEnabled());
    fireEvent.click(commit);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(apply).toHaveBeenCalledTimes(2);
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(0);
    expect(useCommitStore.getState().failures[CONN]).toBeUndefined();
  });

  it.each([false, true])(
    "replaces reviewed SQL when Commit finds a changed primary key (top-level error: %s)",
    async (topLevel) => {
      useConnection("postgres");
      const tabId = rowsTab();
      const staged = useTableTabsStore.getState().slices[tabId]!.staging;
      const preview = previewStub(true);
      const apply = vi
        .spyOn(ipc.workspace, "apply")
        .mockRejectedValue(new Error("Unexpected apply"));
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let latest: nativePrompt.NativePromptSpec | undefined;
      let action: nativePrompt.NativePromptHandlers["onAction"];
      let answer: (result: nativePrompt.NativePromptResult) => void;
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, _signal, handlers) => {
        latest = spec;
        action = handlers?.onAction;
        handlers?.onSession?.({ update: (next) => (latest = next) });
        return new Promise((resolve) => (answer = resolve));
      });
      const commitButton = () => latest?.buttons.find(({ label }) => label === "Commit");

      render(<WorkspaceSheet />);
      act(() => openWorkspaceSheet(CONN));
      await waitFor(() => expect(commitButton()?.disabled).toBe(false));
      expect(latest?.details?.[0]?.text).toContain("UPDATE `users`");
      const reviewed = commitButton()!.id;
      if (topLevel) preview.mockRejectedValueOnce(new Error(STALE_PRIMARY_KEY));
      else preview.mockResolvedValueOnce(failedPlan(STALE_PRIMARY_KEY, "INVALID_INPUT"));

      await act(async () => action!(reviewed, {}));
      await waitFor(() => expect(latest?.details?.[0]?.text).toContain(STALE_PRIMARY_KEY));
      expect(latest?.details?.map(({ text: detail }) => detail).join("\n")).not.toContain(
        "UPDATE `users`",
      );
      expect(commitButton()?.id).not.toBe(reviewed);
      expect(commitButton()?.disabled).toBe(true);
      expect(latest?.defaultButtonId).toBe("cancel");
      expect(latest?.buttons.find(({ id }) => id === "cancel")?.label).toBe("Back to workspace");

      await act(async () => action!(reviewed, {}));
      await act(async () => answer({ buttonId: "cancel", values: {} }));
      expect(useCommitStore.getState().sheet).toBeNull();
      expect(useTableTabsStore.getState().slices[tabId]!.staging).toBe(staged);
      expect(preview).toHaveBeenCalledTimes(2);
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it("requires a fresh Enter after Commit displays replacement SQL", async () => {
    useConnection("mysql");
    rowsTab();
    const preview = previewStub(true);
    const apply = appliedChanges();
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    const commit = () => within(dialog).getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(commit()).toBeEnabled());
    preview.mockResolvedValue({
      atomic: true,
      groups: [{ statements: ["replacement SQL"], warnings: [], transactional: true, error: null }],
    });

    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    expect(
      await within(dialog).findByText(
        "The SQL preview changed. Review the new preview and confirm again.",
      ),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent("replacement SQL;");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true, repeat: true });
    });
    expect(apply).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(commit(), { key: "Enter", repeat: true })).toBe(false);

    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  });

  it("waits for visible SQL before the inline Commit shortcut can start an apply", async () => {
    useConnection("mysql");
    rowsTab();
    const preview = previewStub(true);
    const finishPreview = holdPreview(preview);
    const apply = appliedChanges();
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();

    try {
      fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
      await act(async () => {});
      expect(preview).toHaveBeenCalledOnce();
      expect(apply).not.toHaveBeenCalled();
      expect(within(dialog).getByRole("button", { name: /^Commit/ })).toBeDisabled();
    } finally {
      await act(async () => finishPreview());
    }

    await waitFor(() => expect(dialog).toHaveTextContent("UPDATE `users`"));
    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it("reports a rejected preview and rereads the same staged changes before enabling Commit", async () => {
    useConnection("mysql");
    const tabId = rowsTab();
    const preview = previewStub(true).mockRejectedValueOnce(
      new Error("Could not read table metadata"),
    );
    const apply = appliedChanges();
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not read table metadata",
    );
    expect(within(dialog).getByRole("button", { name: /^Commit/ })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    expect(preview).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Retry Preview" }));
    await waitFor(() => expect(dialog).toHaveTextContent("UPDATE `users`"));
    expect(preview.mock.calls).toEqual([preview.mock.calls[0], preview.mock.calls[0]]);
    expect(within(dialog).getByRole("button", { name: /^Commit/ })).toBeEnabled();
  });

  it("keeps keyboard focus in the preview footer across failed and successful retries", async () => {
    const user = userEvent.setup();
    useConnection("mysql");
    const tabId = rowsTab();
    const preview = previewStub(true).mockRejectedValueOnce(new Error("First preview failed"));
    const apply = appliedChanges();
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    const retry = () => within(dialog).getByRole("button", { name: "Retry Preview" });
    const commit = () => within(dialog).getByRole("button", { name: /^Commit/ });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("First preview failed");

    const finishFailure = holdPreview(preview, new Error("Second preview failed"));
    act(() => retry().focus());
    try {
      await user.keyboard("{Enter}");
      expect(preview).toHaveBeenCalledTimes(2);
      expect(commit()).toBeDisabled();
    } finally {
      await act(async () => finishFailure());
    }
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Second preview failed");
    expect(retry()).toHaveFocus();

    const finishSuccess = holdPreview(preview);
    try {
      await user.keyboard("{Enter}");
      expect(preview).toHaveBeenCalledTimes(3);
      expect(commit()).toBeDisabled();
    } finally {
      await act(async () => finishSuccess());
    }
    await waitFor(() => expect(dialog).toHaveTextContent("UPDATE `users`"));
    expect(commit()).toHaveFocus();
    expect(apply).not.toHaveBeenCalled();
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);

    expect(fireEvent.keyDown(commit(), { key: "Enter", repeat: true })).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  });

  it("does not move a user's focus back to Commit when a retry finishes", async () => {
    const user = userEvent.setup();
    useConnection("mysql");
    rowsTab();
    const preview = previewStub(true).mockRejectedValueOnce(new Error("First preview failed"));
    const apply = appliedChanges();
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    const retry = await within(dialog).findByRole("button", { name: "Retry Preview" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const finish = holdPreview(preview);

    act(() => retry.focus());
    try {
      await user.keyboard("{Enter}");
      expect(preview).toHaveBeenCalledTimes(2);
      act(() => cancel.focus());
      expect(cancel).toHaveFocus();
    } finally {
      await act(async () => finish());
    }

    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: /^Commit/ })).toBeEnabled(),
    );
    expect(cancel).toHaveFocus();
    expect(apply).not.toHaveBeenCalled();
  });

  it("ignores stale native Commit actions while the updated preview loads or fails", async () => {
    useConnection("mysql");
    const tabId = rowsTab();
    const preview = previewStub(true);
    const apply = appliedChanges();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let latest: nativePrompt.NativePromptSpec | undefined;
    let action:
      | ((buttonId: string, values: Record<string, nativePrompt.NativePromptFieldValue>) => void)
      | undefined;
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((spec, _signal, handlers) => {
      latest = spec;
      action = handlers?.onAction;
      handlers?.onSession?.({ update: (next) => (latest = next) });
      return new Promise(() => {});
    });
    const commitButton = () => latest?.buttons.find((button) => button.label === "Commit");
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => expect(commitButton()?.disabled).toBe(false));
    const originalCommit = commitButton()!.id;

    const finishPreview = holdPreview(preview, new Error("Could not read updated table metadata"));
    act(() => {
      useTableTabsStore.getState().update(tabId, {
        staging: setCell(emptyStaging(), "pk:1", 1, text("new draft"), [int(1), text("a")]),
      });
    });
    try {
      await waitFor(() => expect(commitButton()?.disabled).toBe(true));
      await act(async () => action?.(originalCommit, {}));
      expect(preview).toHaveBeenCalledTimes(2);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishPreview());
    }

    await waitFor(() =>
      expect(latest?.details).toContainEqual(
        expect.objectContaining({ text: "Could not read updated table metadata" }),
      ),
    );
    expect(commitButton()?.disabled).toBe(true);
    expect(latest?.buttons.find((button) => button.id === "retryPreview")?.stayOpen).toBe(true);
    await act(async () => action?.(originalCommit, {}));
    expect(preview).toHaveBeenCalledTimes(2);
    await act(async () => action?.("retryPreview", {}));
    await waitFor(() => expect(commitButton()?.disabled).toBe(false));
    expect(preview.mock.calls[2]).toEqual(preview.mock.calls[1]);
    expect(apply).not.toHaveBeenCalled();
  });

  it("requires Commit from the revised native preview after the displayed SQL changes", async () => {
    useConnection("mysql");
    const tabId = rowsTab();
    const apply = appliedChanges();
    const complete = vi.fn(() => expect(useCommitStore.getState().sheet).not.toBeNull());
    const preview = previewStub(true).mockImplementation(async (_connectionId, groups) => ({
      atomic: true,
      groups: groups.map((group) => {
        const change = group.kind === "rows" ? group.request.changes[0] : null;
        const name = change?.op === "update" ? change.changes.name : null;
        return {
          statements: [
            `UPDATE users SET name = '${name?.t === "text" ? name.v : ""}' WHERE id = 1`,
          ],
          warnings: [],
          transactional: true,
          error: null,
        };
      }),
    }));
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let latest: nativePrompt.NativePromptSpec | undefined;
    let action: nativePrompt.NativePromptHandlers["onAction"];
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation((spec, _signal, handlers) => {
        latest = spec;
        action = handlers?.onAction;
        handlers?.onSession?.({ update: (next) => (latest = next), complete });
        return new Promise(() => {});
      });
    const commitButton = () => latest?.buttons.find(({ label }) => label === "Commit");
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => expect(commitButton()?.disabled).toBe(false));
    expect(latest?.details?.[0]?.text).toContain("name = 'z'");
    const oldCommit = commitButton()!.id;

    await act(async () => {
      useTableTabsStore.getState().update(tabId, {
        staging: setCell(emptyStaging(), "pk:1", 1, text("new draft"), [int(1), text("a")]),
      });
      action!(oldCommit, {});
    });
    expect(apply).not.toHaveBeenCalled();
    await waitFor(() => expect(commitButton()?.disabled).toBe(false));
    expect(latest?.details?.[0]?.text).toContain("name = 'new draft'");
    expect(open).toHaveBeenCalledOnce();

    // The child can still send an action from the old details while its spec update is in transit.
    await act(async () => action!(oldCommit, {}));
    expect(apply).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(2);
    expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);

    const revisedCommit = commitButton()!.id;
    await act(async () => action!(revisedCommit, {}));
    expect(apply).toHaveBeenCalledExactlyOnceWith(
      CONN,
      preview.mock.calls[1]![1],
      await preview.mock.results[1]!.value,
    );
    expect(complete).toHaveBeenCalledExactlyOnceWith({ buttonId: revisedCommit, values: {} });
  });

  it("keeps a same-connection replacement open after the old native Cancel arrives", async () => {
    useConnection("mysql");
    rowsTab();
    previewStub(true);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const answers: ((result: nativePrompt.NativePromptResult | null) => void)[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      () => new Promise((answer) => answers.push(answer)),
    );
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => expect(answers).toHaveLength(1));

    const followUp = vi.fn();
    act(() => openWorkspaceSheet(CONN, followUp));
    const replacement = useCommitStore.getState().sheet;
    await act(async () => answers[0]!({ buttonId: "cancel", values: {} }));
    expect(useCommitStore.getState().sheet).toBe(replacement);
    expect(answers).toHaveLength(2);

    await act(async () => answers[1]!({ buttonId: "cancel", values: {} }));
    expect(useCommitStore.getState().sheet).toBeNull();
    expect(followUp).not.toHaveBeenCalled();
  });

  it("clears the native removal selection when reopening a cancelled preview", async () => {
    useConnection("postgres");
    const operation = stageObjectOp(
      CONN,
      {
        op: "truncateTables",
        tables: [USERS],
        cascade: false,
        restartIdentity: false,
        ignoreForeignKeys: false,
      },
      [],
      null,
    );
    previewStub(true);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let latest: nativePrompt.NativePromptSpec | undefined;
    let change: nativePrompt.NativePromptHandlers["onValuesChange"];
    let answer!: (result: nativePrompt.NativePromptResult) => void;
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation((spec, _, handlers) => {
        latest = spec;
        change = handlers?.onValuesChange;
        handlers?.onSession?.({ update: (next) => (latest = next) });
        return new Promise((resolve) => (answer = resolve));
      });
    const removeButton = () => latest?.buttons.find(({ id }) => id === "removeObjects");
    const removeField = () => latest?.fields?.find(({ id }) => id === "removeObjects");
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => expect(removeButton()?.disabled).toBe(true));

    const values = { removeObjects: JSON.stringify([operation.id]) };
    act(() => change?.(values));
    await waitFor(() => expect(removeButton()?.disabled).toBe(false));
    expect(removeField()?.value).toBe(values.removeObjects);
    await act(async () => answer({ buttonId: "cancel", values }));
    expect(useCommitStore.getState().sheet).toBeNull();
    expect(pendingObjectOps(CONN)).toEqual([operation]);

    act(() => openWorkspaceSheet(CONN));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(removeField()?.options).toEqual([{ value: operation.id, label: "Truncate users" }]);
    expect(removeField()?.value).toBe("[]");
    expect(removeButton()?.disabled).toBe(true);
  });

  it("releases the native review for Safe Mode, then restores it on Cancel or Apply failure", async () => {
    useConnection("sqlite");
    const tabId = rowsTab();
    previewStub(true);
    const apply = appliedChanges().mockRejectedValueOnce(new Error("Database is locked"));
    const guard = vi.mocked(safety.guardExecution).mockImplementation((_id, request) =>
      requestSafetyPrompt({
        kind: "alert",
        target: {
          profileId: "p1",
          name: "Shop",
          database: "shop.sqlite",
          driver: "sqlite",
          tag: null,
          level: "alertNonSelect",
        },
        title: safety.SEND_QUERIES_TITLE,
        description: null,
        statements: request.kind === "commit" ? request.statements : [],
        confirmLabel: "Commit",
      }),
    );
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    type Prompt = {
      spec: nativePrompt.NativePromptSpec;
      signal?: AbortSignal;
      action?: nativePrompt.NativePromptHandlers["onAction"];
      answer: (result: nativePrompt.NativePromptResult | null) => void;
    };
    const prompts: Prompt[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, signal, handlers) =>
        new Promise((answer) => {
          const prompt = { spec, signal, action: handlers?.onAction, answer };
          prompts.push(prompt);
          handlers?.onSession?.({ update: (next) => (prompt.spec = next) });
          signal?.addEventListener("abort", () => answer(null), { once: true });
        }),
    );
    const reviewAfter = (previous?: Prompt) =>
      waitFor(() => {
        const review = [...prompts].reverse().find(({ spec }) => spec.title === "Preview Changes");
        expect(review).toBeDefined();
        expect(review).not.toBe(previous);
        expect(review!.spec.buttons.find(({ label }) => label === "Commit")?.disabled).toBe(false);
        return review!;
      });
    const commitFrom = async (review: Prompt, attempt: number) => {
      await act(async () => {
        const commit = review.spec.buttons.find(({ label }) => label === "Commit")!;
        review.action!(commit.id, {});
        review.action!(commit.id, {});
      });
      return waitFor(() => {
        const alerts = prompts.filter(({ spec }) => spec.title === safety.SEND_QUERIES_TITLE);
        expect(alerts).toHaveLength(attempt);
        expect(review.signal?.aborted).toBe(true);
        expect(guard).toHaveBeenCalledTimes(attempt);
        return alerts[attempt - 1]!;
      });
    };

    render(
      <>
        <WorkspaceSheet />
        <SafetyHost />
      </>,
    );
    act(() => openWorkspaceSheet(CONN));
    try {
      const first = await reviewAfter();
      const cancelled = await commitFrom(first, 1);
      expect(apply).not.toHaveBeenCalled();
      await act(async () => cancelled.answer({ buttonId: "cancel", values: {} }));
      expect(apply).not.toHaveBeenCalled();
      expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);

      const retry = await reviewAfter(first);
      expect(retry.spec.details).toEqual(first.spec.details);
      const accepted = await commitFrom(retry, 2);
      await act(async () => accepted.answer({ buttonId: "confirm", values: {} }));
      expect(apply).toHaveBeenCalledOnce();
      expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);
      expect(toast.error).toHaveBeenCalledWith("Could not confirm the commit", {
        description: "The result could not be confirmed. Check the database before retrying it.",
      });

      const finalReview = await reviewAfter(retry);
      const notice = finalReview.spec.details?.find(
        ({ label }) => label === "Commit result unknown",
      );
      expect(notice?.text).toContain("Check the database before retrying");
      expect(notice?.text).toContain("Database is locked");
      expect(notice?.text).not.toMatch(/reverted|stay committed/);
      const approved = await commitFrom(finalReview, 3);
      expect(apply).toHaveBeenCalledOnce();
      await act(async () => approved.answer({ buttonId: "confirm", values: {} }));
      expect(apply).toHaveBeenCalledTimes(2);
      expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(0);
    } finally {
      await act(async () => abandonSafetyPrompts());
    }
  });
});

describe("the Preview SQL sheet's header", () => {
  it("names the connection and its database", async () => {
    useConnectionsStore.setState({
      byId: {
        [CONN]: {
          info: {
            connectionId: CONN,
            driver: "mysql",
            name: "Shop",
            currentDatabase: "shop_prod",
          } as ConnectionInfo,
        },
      },
      order: [CONN],
      activeId: CONN,
    } as never);
    rowsTab();
    previewStub(true);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    expect(dialog).toHaveTextContent("Shop : shop_prod: 1 pending change in 1 tab.");
  });
});

describe("the Preview SQL sheet's wording on MySQL", () => {
  it("rows only: one transaction, no DDL talk, and a failure says everything was reverted", async () => {
    useConnection("mysql");
    const tabId = rowsTab();
    // The backend says "atomic" for rows only (MySQL runs them in one transaction).
    previewStub(true);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    await waitFor(() => expect(dialog).toHaveTextContent("UPDATE `users`"));
    expect(dialog).toHaveTextContent("They run in a single transaction");
    expect(dialog).not.toHaveTextContent(/DDL/);

    act(() =>
      setFailure({
        connectionId: CONN,
        key: `rows:${tabId}`,
        message: "Duplicate entry 'x' for key 'users.email'",
        detail: null,
        statementIndex: 0,
        sql: ["UPDATE `users` SET `name` = 'z' WHERE `id` = 1"],
        atomic: true,
        restore: null,
      }),
    );
    expect(await within(dialog).findByText("All changes were reverted.")).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/stay committed/);
  });

  it("does not mention DDL for rows-only changes even when the plan is not atomic", async () => {
    useConnection("mysql");
    rowsTab();
    // An older backend (or a plan it could not make atomic): still no talk of DDL.
    previewStub(false);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    await waitFor(() => expect(dialog).toHaveTextContent("UPDATE `users`"));
    expect(dialog).not.toHaveTextContent(/DDL/);
    expect(dialog).not.toHaveTextContent(/item operations/);
  });

  it("with structure pending: explains that MySQL commits DDL on its own, and a failure says what stays", async () => {
    useConnection("mysql");
    const rows = rowsTab();
    useStructureStore
      .getState()
      .stage(rows, () => [{ op: "setTableComment", table: USERS, comment: "people" }]);
    previewStub(false);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    await waitFor(() => expect(dialog).toHaveTextContent("ALTER TABLE `users`"));
    expect(dialog).toHaveTextContent("MySQL commits every DDL statement on its own");

    act(() =>
      setFailure({
        connectionId: CONN,
        key: `ddl:${rows}`,
        message: "lock timeout",
        detail: null,
        statementIndex: 0,
        sql: ["ALTER TABLE `users` COMMENT = 'people'"],
        atomic: false,
        restore: null,
      }),
    );
    expect(
      await within(dialog).findByText(
        "Applied changes stay committed. Remaining changes stay pending.",
      ),
    ).toBeInTheDocument();
  });
});

describe("a definition in the Preview SQL sheet", () => {
  const VIEW = "CREATE VIEW v AS SELECT 1";

  /** A New ▸ View tab with its template edited: a pending definition. */
  function viewTab() {
    const id = openSqlInNewQueryTab(CONN, VIEW, "mysql", "New view");
    markDefinition(id, { drop: null });
    applyToEditor(id, (s) => ({ changes: { from: s.doc.length, insert: "\n-- edited" } }));
    return id;
  }

  it("is a section of its own with the statements the commit would run", async () => {
    useConnection("mysql");
    const id = viewTab();
    previewStub(false);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    const section = await within(dialog).findByRole("region", { name: "Definition New view" });
    await waitFor(() => expect(section).toHaveTextContent("CREATE VIEW v AS SELECT 1"));
    expect(section).toHaveTextContent("1 change");
    expect(dialog).toHaveTextContent("MySQL commits every DDL statement on its own");
    expect(id).toBeTruthy();
  });

  const restoreOf = (over: Partial<DefinitionRestore>): DefinitionRestore => ({
    previous: "CREATE FUNCTION `shop`.`add`(a INT) RETURNS int RETURN a",
    restored: true,
    withoutDefiner: false,
    error: null,
    ...over,
  });

  it("says that the previous version was put back when MySQL's CREATE failed after the DROP", async () => {
    useConnection("mysql");
    const id = viewTab();
    previewStub(false);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    await within(dialog).findByRole("region", { name: "Definition New view" });
    act(() =>
      setFailure({
        connectionId: CONN,
        key: `def:${id}`,
        message: "You have an error in your SQL syntax",
        detail: null,
        statementIndex: 1,
        sql: [],
        atomic: false,
        restore: restoreOf({}),
      }),
    );
    const outcome = await within(dialog).findByTestId("restore-outcome");
    expect(outcome).toHaveTextContent("The previous version was put back; nothing changed");
    expect(within(outcome).getByRole("status")).toBeInTheDocument();
  });

  it("hands the old text back when it could not be put back", async () => {
    useConnection("mysql");
    const id = viewTab();
    previewStub(false);
    render(<WorkspaceSheet />);
    act(() => openWorkspaceSheet(CONN));
    const dialog = await sheet();
    await within(dialog).findByRole("region", { name: "Definition New view" });
    act(() =>
      setFailure({
        connectionId: CONN,
        key: `def:${id}`,
        message: "You have an error in your SQL syntax",
        detail: null,
        statementIndex: 1,
        sql: [],
        atomic: false,
        restore: restoreOf({
          restored: false,
          error: {
            code: "DB_ERROR",
            message: "CREATE command denied to user 'ro'@'%'",
            detail: null,
            hint: null,
            sqlstate: null,
            vendorCode: 1044,
            position: null,
            statementIndex: null,
            data: null,
          },
        }),
      }),
    );
    const outcome = await within(dialog).findByTestId("restore-outcome");
    expect(outcome).toHaveTextContent("could not be put back");
    expect(outcome).toHaveTextContent("CREATE command denied");
    // The text of the old routine is shown so it can be created again.
    expect(outcome).toHaveTextContent("CREATE FUNCTION `shop`.`add`(a INT) RETURNS int RETURN a");
  });
});
