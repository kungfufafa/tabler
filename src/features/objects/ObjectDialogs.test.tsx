import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { guardExecution } from "@/features/safety/guard";
import { invalidateConnectionSchema, invalidateSchema } from "@/features/structure/invalidate";
import { ipc, type ConnectionInfo, type DdlPlan, type ObjectOp, type RoutineRef } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { objectPreviewKey } from "./apply";
import { ObjectDialogView } from "./ObjectDialogs";
import { pendingObjectOps, resetPendingObjectOps } from "./pendingOps";
import type { ObjectDialog } from "./store";
import { toast } from "sonner";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/features/safety/guard", () => ({ guardExecution: vi.fn(async () => true) }));

// CodeMirror (the SQL block) measures text ranges, which jsdom does not lay out.
if (!Range.prototype.getClientRects) {
  const empty = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  Range.prototype.getClientRects = empty as unknown as Range["getClientRects"];
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}

const posts = { schema: "public", name: "posts" };

const connection: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PostgreSQL",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  useConnectionsStore.getState().add(connection);
});

function planOf(op: ObjectOp): DdlPlan {
  const cascade = op.op === "truncateTables" && op.cascade ? " CASCADE" : "";
  return { statements: [`TRUNCATE TABLE posts${cascade}`], warnings: [], transactional: true };
}

describe("staging Truncate…", () => {
  beforeEach(() => resetPendingObjectOps());
  afterEach(() => vi.restoreAllMocks());

  it("waits for the plan of the options just changed, and stages that plan", async () => {
    let release: () => void = () => undefined;
    vi.spyOn(ipc.objects, "preview").mockImplementation((_c, op) =>
      op.op === "truncateTables" && op.cascade
        ? new Promise((r) => (release = () => r(planOf(op))))
        : Promise.resolve(planOf(op)),
    );
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ObjectDialogView
          connectionId="c1"
          dialect="postgres"
          dialog={{ kind: "truncateTables", tables: [posts] }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );
    const confirm = () => screen.getByRole("button", { name: "Truncate" });
    await waitFor(() => expect(confirm()).toBeEnabled());

    fireEvent.click(screen.getByRole("checkbox", { name: /^CASCADE/ }));
    // The previous options' SQL still shows meanwhile: not what the button would stage.
    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(pendingObjectOps("c1")).toEqual([]);

    await act(async () => release());
    await waitFor(() => expect(confirm()).toBeEnabled());
    fireEvent.click(confirm());
    expect(pendingObjectOps("c1")).toMatchObject([
      {
        op: { op: "truncateTables", tables: [posts], cascade: true },
        statements: ["TRUNCATE TABLE posts CASCADE"],
      },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("staging Delete… of routines and sequences", () => {
  const slugify: RoutineRef = {
    schema: "public",
    name: "slugify",
    kind: "function",
    identityArguments: "value text",
  };
  const seq = { schema: "public", name: "posts_id_seq" };

  /** Plans like the backend's PostgreSQL ones; the CASCADE plan waits for `release`. */
  function mockPreview() {
    const gate: { release: () => void } = { release: () => undefined };
    vi.spyOn(ipc.objects, "preview").mockImplementation((_c, op) => {
      const cascade = "cascade" in op && op.cascade ? " CASCADE" : "";
      const statements =
        op.op === "dropRoutines"
          ? op.routines.map((r) => `DROP FUNCTION "public"."${r.name}"(${r.identityArguments})`)
          : op.op === "dropSequences"
            ? op.sequences.map((s) => `DROP SEQUENCE "public"."${s.name}"`)
            : [];
      const plan: DdlPlan = {
        statements: statements.map((s) => `${s}${cascade}`),
        warnings: [],
        transactional: true,
      };
      return cascade ? new Promise((r) => (gate.release = () => r(plan))) : Promise.resolve(plan);
    });
    return gate;
  }

  function renderDialog(dialog: ObjectDialog, onClose = vi.fn()) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ObjectDialogView connectionId="c1" dialect="postgres" dialog={dialog} onClose={onClose} />
      </QueryClientProvider>,
    );
    return onClose;
  }

  beforeEach(() => resetPendingObjectOps());
  afterEach(() => vi.restoreAllMocks());

  it("stages a routine drop with the plan of its CASCADE option, and runs nothing", async () => {
    const gate = mockPreview();
    const apply = vi.spyOn(ipc.objects, "apply");
    const onClose = renderDialog({
      kind: "dropRoutines",
      routines: [slugify],
      names: ["slugify(value text)"],
    });
    expect(screen.getByRole("dialog", { name: "Delete function slugify?" })).toHaveTextContent(
      "public.slugify(value text) is dropped when you commit.",
    );
    const confirm = () => screen.getByRole("button", { name: "Delete" });
    await waitFor(() => expect(confirm()).toBeEnabled());

    fireEvent.click(screen.getByRole("checkbox", { name: /^CASCADE/ }));
    // The previous options' SQL still shows meanwhile: not what the button would stage.
    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(pendingObjectOps("c1")).toEqual([]);

    await act(async () => gate.release());
    await waitFor(() => expect(confirm()).toBeEnabled());
    fireEvent.click(confirm());
    expect(pendingObjectOps("c1")).toMatchObject([
      {
        kind: "drop",
        op: { op: "dropRoutines", routines: [slugify], cascade: true },
        statements: ['DROP FUNCTION "public"."slugify"(value text) CASCADE'],
      },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("stages a sequence drop", async () => {
    mockPreview();
    const apply = vi.spyOn(ipc.objects, "apply");
    const onClose = renderDialog({ kind: "dropSequences", sequences: [seq] });
    screen.getByRole("dialog", { name: "Delete sequence posts_id_seq?" });
    const confirm = screen.getByRole("button", { name: "Delete" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    expect(pendingObjectOps("c1")).toMatchObject([
      {
        kind: "drop",
        op: { op: "dropSequences", sequences: [seq], cascade: false },
        statements: ['DROP SEQUENCE "public"."posts_id_seq"'],
      },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("keyboard and Undo", () => {
  function renderDialog(dialog: ObjectDialog, onClose = vi.fn()) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ObjectDialogView connectionId="c1" dialect="postgres" dialog={dialog} onClose={onClose} />
      </QueryClientProvider>,
    );
    return onClose;
  }

  beforeEach(() => {
    resetPendingObjectOps();
    vi.mocked(toast.message).mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it("focuses Truncate once its SQL is ready (never Cancel or an option), and Return stages it", async () => {
    vi.spyOn(ipc.objects, "preview").mockImplementation(async (_c, op) => planOf(op));
    const onClose = renderDialog({ kind: "truncateTables", tables: [posts] });
    const confirm = screen.getByRole("button", { name: "Truncate" });
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveFocus();
    await waitFor(() => expect(confirm).toHaveFocus());
    // Return on the focused default button submits the form.
    fireEvent.submit(confirm.closest("form")!);
    expect(pendingObjectOps("c1")).toHaveLength(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not submit on Return while the SQL of the options just changed is loading", async () => {
    let release: () => void = () => undefined;
    vi.spyOn(ipc.objects, "preview").mockImplementation((_c, op) =>
      op.op === "truncateTables" && op.cascade
        ? new Promise((r) => (release = () => r(planOf(op))))
        : Promise.resolve(planOf(op)),
    );
    renderDialog({ kind: "truncateTables", tables: [posts] });
    const confirm = screen.getByRole("button", { name: "Truncate" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(screen.getByRole("checkbox", { name: /^CASCADE/ }));
    fireEvent.submit(confirm.closest("form")!);
    expect(pendingObjectOps("c1")).toEqual([]);
    await act(async () => release());
  });

  it("the pending message's Undo takes back just that op", async () => {
    vi.spyOn(ipc.objects, "preview").mockImplementation(async (_c, op) => planOf(op));
    renderDialog({ kind: "truncateTables", tables: [posts] });
    const confirm = screen.getByRole("button", { name: "Truncate" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    expect(pendingObjectOps("c1")).toHaveLength(1);
    expect(toast.message).toHaveBeenCalledWith("Truncate posts is pending", expect.anything());
    const { action } = vi.mocked(toast.message).mock.calls[0]![1] as {
      action: { label: string; onClick: () => void };
    };
    expect(action.label).toBe("Undo");
    act(() => action.onClick());
    expect(pendingObjectOps("c1")).toEqual([]);
  });

  it("Return in Clone's name field clones", async () => {
    vi.spyOn(ipc.objects, "preview").mockResolvedValue({
      statements: ["CREATE TABLE posts_copy (LIKE posts)"],
      warnings: [],
      transactional: true,
    });
    const apply = vi.spyOn(ipc.objects, "apply").mockResolvedValue({ error: null } as never);
    const onClose = renderDialog({ kind: "clone", table: posts } as ObjectDialog);
    const input = screen.getByRole("textbox", { name: "New table name" });
    expect(input).toHaveFocus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Clone" })).toBeEnabled());
    // Focus stays in the field the user is typing in.
    expect(input).toHaveFocus();
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("disables Clone when its preview belongs to the database that was replaced", async () => {
    const preview = vi.spyOn(ipc.objects, "preview").mockResolvedValue({
      statements: ["CREATE TABLE posts_copy (LIKE posts)"],
      warnings: [],
      transactional: true,
    });
    const apply = vi.spyOn(ipc.objects, "apply");
    renderDialog({ kind: "clone", table: posts } as ObjectDialog);
    const confirm = screen.getByRole("button", { name: "Clone" });
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(preview).toHaveBeenCalledExactlyOnceWith("c1", expect.anything(), { database: "app" });

    act(() =>
      useConnectionsStore.getState().setInfo({ ...connection, currentDatabase: "reporting" }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("The database changed.");
    expect(confirm).toBeDisabled();
    fireEvent.submit(confirm.closest("form")!);
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("native Clone confirmation", () => {
  beforeEach(() => vi.mocked(guardExecution).mockClear());
  afterEach(() => vi.restoreAllMocks());

  it.each(["while loading", "after the owner has the new preview"])(
    "keeps the new draft after the old confirm is clicked %s",
    async (when) => {
      let resolvePreview!: (plan: DdlPlan) => void;
      let rejectPreview!: (error: Error) => void;
      const pending = new Promise<DdlPlan>((resolve, reject) => {
        resolvePreview = resolve;
        rejectPreview = reject;
      });
      const initialPlan = {
        statements: [
          "CREATE TABLE posts_copy (LIKE posts)",
          "INSERT INTO posts_copy SELECT * FROM posts",
        ],
        warnings: [],
        transactional: true,
      };
      const nextPlan = {
        ...initialPlan,
        statements: ["CREATE TABLE renamed_copy (LIKE posts)"],
      };
      const preview = vi
        .spyOn(ipc.objects, "preview")
        .mockResolvedValueOnce(initialPlan)
        .mockReturnValueOnce(pending)
        .mockResolvedValue(nextPlan);
      const apply = vi.spyOn(ipc.objects, "apply").mockResolvedValue({ error: null } as never);
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let spec!: nativePrompt.NativePromptSpec;
      let signals: nativePrompt.NativePromptHandlers | undefined;
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (initial, signal, handlers) =>
          new Promise((resolve) => {
            spec = initial;
            signals = handlers;
            finish = resolve;
            handlers?.onSession?.({ update: (next) => (spec = next) });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const clone = () => spec?.buttons.find((button) => button.label === "Clone");
      const draft = { newName: "renamed_copy", withData: "structure" };
      const submit = (buttonId = clone()!.id) =>
        act(async () => finish({ buttonId, values: draft }));
      const onClose = vi.fn();
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ObjectDialogView
            connectionId="c1"
            dialect="postgres"
            dialog={{ kind: "clone", table: posts } as ObjectDialog}
            onClose={onClose}
          />
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => expect(clone()?.disabled).toBe(false));
        const oldButton = clone()!.id;
        act(() => signals?.onValuesChange?.(draft));
        await waitFor(() => expect(clone()?.disabled).toBe(true));
        if (when !== "while loading") {
          await act(async () => resolvePreview(nextPlan));
          await waitFor(() => expect(clone()?.disabled).toBe(false));
        }

        await submit(oldButton);
        expect(guardExecution).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
        expect(spec.fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "newName", value: draft.newName }),
            expect.objectContaining({ id: "withData", value: draft.withData }),
          ]),
        );
        expect(spec.details?.some((detail) => detail.text.includes("INSERT INTO posts_copy"))).toBe(
          false,
        );

        if (when === "while loading") {
          expect(clone()?.disabled).toBe(true);
          await act(async () => rejectPreview(new Error("Could not read table metadata")));
          await waitFor(() => expect(spec.message).toContain("Could not read table metadata"));
          const retry = spec.buttons.find((button) => button.label === "Retry Preview");
          expect(retry?.stayOpen).toBe(true);
          act(() => signals?.onAction?.(retry!.id, draft));
          await waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
        }

        await waitFor(() => expect(clone()?.disabled).toBe(false));
        expect(
          spec.details?.some((detail) => detail.text === "CREATE TABLE renamed_copy (LIKE posts);"),
        ).toBe(true);
        await submit();
        expect(guardExecution).toHaveBeenCalledExactlyOnceWith(
          "c1",
          { kind: "commit", statements: nextPlan.statements },
          expect.any(AbortSignal),
        );
        expect(apply).toHaveBeenCalledExactlyOnceWith(
          "c1",
          { op: "cloneTable", source: posts, newName: draft.newName, withData: false },
          { database: "app" },
          nextPlan,
        );
        expect(onClose).toHaveBeenCalledOnce();
      } finally {
        resolvePreview(nextPlan);
      }
    },
  );
});

describe("Clone preview after DDL", () => {
  const database = { database: "app" };
  const plan = (sql: string): DdlPlan => ({
    statements: [sql],
    warnings: [],
    transactional: true,
  });
  const initial = plan("CREATE TABLE clone_copy (id bigint)");
  const revised = plan("CREATE TABLE clone_copy (id bigint, summary text)");
  const applied = { executed: [], failedIndex: null, error: null, durationMs: 1 };
  const sql = () => screen.getByLabelText("SQL preview");
  const name = () => screen.getByRole("textbox", { name: "New table name" });
  const options = () => screen.getByRole("radio", { name: "Structure only" });
  const confirm = () => screen.getByRole("button", { name: "Clone" });
  const operation = {
    op: "cloneTable",
    source: posts,
    newName: "clone_copy",
    withData: false,
  } satisfies ObjectOp;

  function mount(qc: QueryClient) {
    const onClose = vi.fn();
    const view = render(
      <QueryClientProvider client={qc}>
        <ObjectDialogView
          connectionId="c1"
          dialect="postgres"
          dialog={{
            kind: "clone",
            table: { ...posts, kind: "table", rowEstimate: null, sizeBytes: null, comment: null },
          }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );
    fireEvent.change(name(), { target: { value: operation.newName } });
    fireEvent.click(options());
    return { ...view, onClose };
  }

  beforeEach(() => vi.mocked(guardExecution).mockClear());
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["known table DDL", (qc: QueryClient) => invalidateSchema(qc, "c1", posts)],
    ["query editor DDL", (qc: QueryClient) => invalidateConnectionSchema(qc, "c1")],
  ] as const)("reloads the same Clone options after %s", async (_, invalidate) => {
    const qc = new QueryClient();
    const preview = vi.spyOn(ipc.objects, "preview").mockResolvedValue(initial);
    const first = mount(qc);
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(sql()).toHaveTextContent(initial.statements[0]!);
    first.unmount();

    preview.mockResolvedValue(revised);
    invalidate(qc);
    mount(qc);
    await waitFor(() => expect(sql()).toHaveTextContent(revised.statements[0]!));
    expect(preview.mock.calls.filter(([, op]) => op.op === "cloneTable" && !op.withData)).toEqual([
      ["c1", operation, database],
      ["c1", operation, database],
    ]);
    expect(confirm()).toBeEnabled();
  });

  it("shows the revised SQL and keeps Clone's choices after the backend detects a changed plan", async () => {
    const qc = new QueryClient();
    const preview = vi.spyOn(ipc.objects, "preview").mockResolvedValue(initial);
    const error = { code: "OBJECT_PLAN_CHANGED", message: "The SQL preview changed." };
    const apply = vi
      .spyOn(ipc.objects, "apply")
      .mockRejectedValueOnce(error)
      .mockResolvedValue(applied);
    const { onClose } = mount(qc);
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(sql()).toHaveTextContent(initial.statements[0]!);
    const unrelatedKey = objectPreviewKey("c1", { ...operation, newName: "other_copy" }, database);
    qc.setQueryData(unrelatedKey, initial);
    preview.mockResolvedValue(revised);

    fireEvent.click(confirm());
    expect(await screen.findByRole("alert")).toHaveTextContent(error.message);
    expect(name()).toHaveValue(operation.newName);
    expect(options()).toBeChecked();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(sql()).toHaveTextContent(revised.statements[0]!));
    expect(qc.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
    expect(apply).toHaveBeenCalledExactlyOnceWith("c1", operation, database, initial);

    fireEvent.click(confirm());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(apply).toHaveBeenNthCalledWith(2, "c1", operation, database, revised);
    expect(guardExecution).toHaveBeenNthCalledWith(
      2,
      "c1",
      { kind: "commit", statements: revised.statements },
      expect.any(AbortSignal),
    );
  });

  it("requires another confirmation when the cache changes before the preview updates", async () => {
    const qc = new QueryClient();
    const preview = vi.spyOn(ipc.objects, "preview").mockResolvedValue(initial);
    const apply = vi.spyOn(ipc.objects, "apply").mockResolvedValue(applied);
    const { onClose } = mount(qc);
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(sql()).toHaveTextContent(initial.statements[0]!);
    preview.mockResolvedValue(revised);

    await act(async () => {
      qc.setQueryData(objectPreviewKey("c1", operation, database), revised);
      expect(sql()).toHaveTextContent(initial.statements[0]!);
      fireEvent.submit(confirm().closest("form")!);
    });
    expect(guardExecution).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    await waitFor(() => expect(sql()).toHaveTextContent(revised.statements[0]!));
    fireEvent.click(confirm());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(apply).toHaveBeenCalledExactlyOnceWith("c1", operation, database, revised);
  });
});
