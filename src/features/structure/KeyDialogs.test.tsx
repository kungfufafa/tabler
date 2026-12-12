import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createContext, useContext, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { ipc, type TableMeta } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { AddForeignKeyDialog } from "./KeyDialogs";

// Radix Select needs pointer / layout APIs jsdom lacks: stand in a native <select>.
vi.mock("@/components/ui/select", () => {
  interface Ctx {
    value: string;
    onValueChange: (v: string) => void;
    label?: string;
  }
  const SelectCtx = createContext<Ctx>({ value: "", onValueChange: () => {} });
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value: string;
      onValueChange: (v: string) => void;
      children: ReactNode;
    }) => <SelectCtx.Provider value={{ value, onValueChange }}>{children}</SelectCtx.Provider>,
    SelectTrigger: (props: { "aria-label"?: string }) => {
      useContext(SelectCtx).label = props["aria-label"];
      return null;
    },
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => {
      const ctx = useContext(SelectCtx);
      return (
        <select
          aria-label={ctx.label}
          value={ctx.value}
          onChange={(e) => ctx.onValueChange(e.target.value)}
        >
          <option value="" />
          {children}
        </select>
      );
    },
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
      <option value={value}>{children}</option>
    ),
  };
});

const POSTS = { schema: "public", name: "posts" };

async function connect() {
  const info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  return info.connectionId;
}

function FkHarness({ connectionId }: { connectionId: string }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        reopen
      </button>
      {/* Stays mounted while closed, as in the structure tab. */}
      <AddForeignKeyDialog
        open={open}
        onOpenChange={setOpen}
        connectionId={connectionId}
        table={POSTS}
        columns={["id", "user_id", "title"]}
        onAdd={() => {}}
      />
    </>
  );
}

const pressed = (group: HTMLElement) =>
  within(group)
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => b.textContent);

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});
afterEach(() => vi.restoreAllMocks());

describe("AddForeignKeyDialog", () => {
  it("pre-selects the referenced primary key again after the dialog is reopened", async () => {
    const connectionId = await connect();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <FkHarness connectionId={connectionId} />
      </QueryClientProvider>,
    );
    const pickUsers = async () => {
      const select = screen.getByLabelText("Referenced table");
      const users = await within(select).findByRole<HTMLOptionElement>("option", { name: "users" });
      fireEvent.change(select, { target: { value: users.value } });
      const group = await screen.findByRole("group", { name: "Referenced columns" });
      await waitFor(() => expect(pressed(group)).toEqual(["1id"]));
    };

    await pickUsers();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "reopen" }));
    await screen.findByRole("dialog");
    await pickUsers();
  });

  it.each(["keep the original", "choose the local namesake"] as const)(
    "keeps references unambiguous in a native cross-schema edit when users %s",
    async (action) => {
      const connectionId = await connect();
      const local = { schema: "public", name: "users" };
      const referenced = { schema: "accounts", name: "users" };
      const read = ipc.schema.table;
      const metadata = vi
        .spyOn(ipc.schema, "table")
        .mockImplementation(async (id, table) =>
          table.schema === referenced.schema && table.name === referenced.name
            ? { ...(await read(id, local)), table: referenced }
            : read(id, table),
        );
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let spec!: nativePrompt.NativePromptSpec;
      let handlers: nativePrompt.NativePromptHandlers | undefined;
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
      const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (initial, signal, callbacks) =>
          new Promise((resolve) => {
            spec = initial;
            handlers = callbacks;
            finish = resolve;
            complete.mockImplementation(resolve);
            callbacks?.onSession?.({ update: (next) => (spec = next), complete });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const save = (values: Record<string, nativePrompt.NativePromptFieldValue>) => {
        if (spec.buttons.find((button) => button.id === "save")?.stayOpen)
          handlers?.onAction?.("save", values);
        else finish({ buttonId: "save", values });
      };
      const initial = {
        name: "posts_cross_schema_user",
        columns: ["user_id"],
        refTable: referenced,
        refColumns: ["id"],
        onUpdate: null,
        onDelete: null,
      };
      const onAdd = vi.fn();
      const onOpenChange = vi.fn();
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AddForeignKeyDialog
            open
            onOpenChange={onOpenChange}
            connectionId={connectionId}
            table={POSTS}
            columns={["user_id"]}
            onAdd={onAdd}
            initial={initial}
          />
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(spec?.buttons.find((button) => button.id === "save")?.disabled).toBe(false),
      );
      const tableField = () => spec.fields!.find((field) => field.id === "refTable")!;
      await waitFor(() =>
        expect(tableField().options?.some((option) => option.label === local.name)).toBe(true),
      );
      const table = tableField();
      const referencedLabel = table.options?.find((option) => option.value === table.value)?.label;
      const draftValues = () =>
        Object.fromEntries(spec.fields!.map((field) => [field.id, field.value ?? ""]));
      const retarget = action === "choose the local namesake";
      if (retarget) {
        const localChoice = table.options!.find((option) => option.label === local.name)!.value;
        const stale = { ...draftValues(), refTable: localChoice };
        act(() => handlers?.onValuesChange?.(stale));
        await waitFor(() => expect(metadata).toHaveBeenCalledWith(connectionId, local));
        await waitFor(() =>
          expect(spec.buttons.find((button) => button.id === "save")?.disabled).toBe(false),
        );
        await act(async () => save(stale));
        expect(onAdd).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
      }
      await act(async () => save({ ...draftValues(), onDelete: "SET NULL" }));

      expect(onAdd).toHaveBeenCalledExactlyOnceWith({
        ...initial,
        refTable: retarget ? local : referenced,
        onDelete: "SET NULL",
      });
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(referencedLabel).toBe("accounts.users");
      expect(metadata.mock.calls).toEqual(
        retarget
          ? [
              [connectionId, referenced],
              [connectionId, local],
            ]
          : [[connectionId, referenced]],
      );
    },
  );

  it.each(["before the live update", "after the new metadata is ready"] as const)(
    "does not stage another table with the previous native column selection %s",
    async (when) => {
      const connectionId = await connect();
      const users = { schema: "public", name: "users" };
      const tags = { schema: "public", name: "tags" };
      const metadata = await ipc.schema.table(connectionId, tags);
      const nextMetadata = {
        ...metadata,
        columns: metadata.columns.map((column) =>
          column.name === "id" ? { ...column, name: "tag_id" } : column,
        ),
        primaryKey: ["tag_id"],
      };
      let release!: (value: TableMeta) => void;
      let fail!: (error: Error) => void;
      const reading = new Promise<TableMeta>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
      const read = ipc.schema.table;
      let tagReads = 0;
      vi.spyOn(ipc.schema, "table").mockImplementation((id, target) => {
        if (target.name !== tags.name) return read(id, target);
        return tagReads++ === 0 ? reading : Promise.resolve(nextMetadata);
      });
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let spec!: nativePrompt.NativePromptSpec;
      let handlers: nativePrompt.NativePromptHandlers | undefined;
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
      const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (initial, signal, callbacks) =>
          new Promise((resolve) => {
            spec = initial;
            handlers = callbacks;
            finish = resolve;
            complete.mockImplementation(resolve);
            callbacks?.onSession?.({ update: (next) => (spec = next), complete });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const save = (values: Record<string, nativePrompt.NativePromptFieldValue>) => {
        if (spec.buttons.find((button) => button.id === "save")?.stayOpen)
          handlers?.onAction?.("save", values);
        else finish({ buttonId: "save", values });
      };
      const refField = () =>
        spec?.fields?.find((field) => field.label.startsWith("Referenced columns"));
      const onAdd = vi.fn();
      const onOpenChange = vi.fn();
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AddForeignKeyDialog
            open
            onOpenChange={onOpenChange}
            connectionId={connectionId}
            table={POSTS}
            columns={["user_id"]}
            onAdd={onAdd}
            initial={{ columns: ["user_id"], refTable: users, refColumns: ["id"] }}
          />
        </QueryClientProvider>,
      );

      try {
        await waitFor(() =>
          expect(refField()?.options).toContainEqual({ label: "id", value: "id" }),
        );
        const tableField = () => spec.fields?.find((field) => field.id === "refTable");
        await waitFor(() =>
          expect(tableField()?.options?.some((option) => option.label === tags.name)).toBe(true),
        );
        const tagChoice = tableField()!.options!.find(
          (option) => option.label === tags.name,
        )!.value;
        const firstColumnsId = refField()!.id;
        const draft = {
          name: "updated_reference",
          refTable: tagChoice,
          columns: '["user_id"]',
          [firstColumnsId]: '["id"]',
          onDelete: "CASCADE",
        };
        if (when === "after the new metadata is ready") {
          act(() => handlers?.onValuesChange?.(draft));
          await act(async () => release(nextMetadata));
          await waitFor(() => expect(refField()?.value).toBe('["tag_id"]'));
        }
        await act(async () => save(draft));
        expect(onAdd).not.toHaveBeenCalled();
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(spec.fields?.find((field) => field.id === "name")?.value).toBe(draft.name);
        expect(tableField()?.value).toBe(tagChoice);

        if (when === "before the live update") {
          expect(spec.buttons.find((button) => button.id === "save")?.disabled).toBe(true);
          await act(async () => fail(new Error("Could not read referenced columns")));
          await waitFor(() => expect(spec.message).toContain("Could not read referenced columns"));
          const retry = spec.buttons.find((button) => button.label === "Retry");
          expect(retry?.stayOpen).toBe(true);
          act(() => handlers?.onAction?.(retry!.id, { refTable: tagChoice }));
        }
        await waitFor(() => expect(refField()?.value).toBe('["tag_id"]'));
        expect(refField()?.id).not.toBe(firstColumnsId);

        const latest = { ...draft, [refField()!.id]: '["tag_id"]' };
        act(() => save({ ...latest, columns: "[]" }));
        expect(spec.message).toContain("Pick at least one column");
        expect(spec.fields?.find((field) => field.id === "name")?.value).toBe(draft.name);
        expect(complete).not.toHaveBeenCalled();
        expect(prompt).toHaveBeenCalledTimes(1);

        act(() => handlers?.onValuesChange?.(latest));
        await act(async () => {
          save(latest);
          save(latest);
        });
        expect(onAdd).toHaveBeenCalledExactlyOnceWith({
          name: draft.name,
          columns: ["user_id"],
          refTable: tags,
          refColumns: ["tag_id"],
          onUpdate: null,
          onDelete: "CASCADE",
        });
        expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
        expect(complete).toHaveBeenCalledTimes(1);
        expect(prompt).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => release(nextMetadata));
      }
    },
  );
});
