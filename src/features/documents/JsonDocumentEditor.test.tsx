import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CellDraftTabContext, CellDraftTableContext } from "@/features/datagrid/useDraftWork";
import { actions } from "@/features/palette/actions";
import type { Value } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { stageInspectorDrafts, stageTabDrafts, useTabsStore, windowWork } from "@/stores/tabs";
import {
  DYNAMODB_JSON,
  DYNAMODB_PLAIN_JSON,
  EXTENDED_JSON,
  MISSING,
  type DocumentFields,
} from "./formats";
import { JsonDocumentEditor } from "./JsonDocumentEditor";

const text = (v: string): Value => ({ t: "text", v });

const doc: DocumentFields = {
  _id: { t: "other", v: { ty: "objectId", text: "65f1a2b3c4d5e6f708192a3b" } },
  name: text("Ada"),
  age: { t: "int", v: 36 },
  city: MISSING,
};

const editor = () => screen.getByRole("textbox", { name: "Document" }) as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(editor(), { target: { value } });
const ownerTab = "document-draft-tab";
const ownerTarget = {
  connectionId: "document-connection",
  database: "shop",
  table: { schema: "shop", name: "orders" },
};

function ownedDocument(document: DocumentFields, onSave: (changes: DocumentFields) => void) {
  return (
    <KeyboardProvider>
      <CellDraftTabContext.Provider value={ownerTab}>
        <CellDraftTableContext.Provider value={ownerTarget}>
          <JsonDocumentEditor
            document={document}
            formats={[EXTENDED_JSON]}
            onSave={onSave}
            saveLabel="Stage"
          />
        </CellDraftTableContext.Provider>
      </CellDraftTabContext.Provider>
    </KeyboardProvider>
  );
}

const currentDraft = () => windowWork().find((work) => work.tabId === ownerTab);

describe("JsonDocumentEditor", () => {
  it("reports the owning tab's draft and stages a valid navigation once", () => {
    const stage = vi.fn();
    const previous = useTabsStore.getState();
    useTabsStore.setState({
      tabs: [
        {
          id: ownerTab,
          kind: "table",
          title: "orders",
          connectionId: ownerTarget.connectionId,
          table: ownerTarget.table,
        },
      ],
      activeId: ownerTab,
      closeRequest: null,
    });
    try {
      render(ownedDocument(doc, stage));
      type(JSON.stringify({ ...JSON.parse(editor().value), name: "Grace" }));
      expect(currentDraft()).toMatchObject({ title: "Edit of document", count: 1 });
      act(() => expect(useTabsStore.getState().requestClose([ownerTab])).toBe(false));
      expect(useTabsStore.getState().closeRequest?.dirty).toContainEqual(
        expect.objectContaining({ title: "Edit of document", count: 1, tabId: ownerTab }),
      );
      act(() => useTabsStore.getState().cancelClose());
      expect(editor().value).toContain('"Grace"');
      expect(stage).not.toHaveBeenCalled();

      act(() => {
        expect(stageInspectorDrafts()).toBe(true);
        expect(stageTabDrafts([ownerTab])).toBe(true);
      });
      expect(stage).toHaveBeenCalledExactlyOnceWith({ name: text("Grace") });
      expect(currentDraft()).toBeUndefined();
      expect(editor().value).toContain('"Grace"');
    } finally {
      useTabsStore.setState(previous);
    }
  });

  it("keeps invalid or rejected text, focuses its editor, and clears the draft on Escape", () => {
    const stage = vi.fn(() => false);
    const { rerender } = render(ownedDocument(doc, stage));
    const original = JSON.parse(editor().value);
    type('{"name": ');
    rerender(ownedDocument({ ...doc }, stage));
    expect(editor()).toHaveValue('{"name": ');
    act(() => expect(stageInspectorDrafts()).toBe(false));
    expect(editor()).toHaveFocus();
    expect(stage).not.toHaveBeenCalled();

    type(JSON.stringify({ ...original, name: "Grace" }));
    act(() => expect(stageTabDrafts([ownerTab])).toBe(false));
    expect(stage).toHaveBeenCalledExactlyOnceWith({ name: text("Grace") });
    expect(currentDraft()).toBeDefined();
    expect(editor()).toHaveFocus();
    fireEvent.keyDown(editor(), { key: "Escape", code: "Escape" });
    expect(currentDraft()).toBeUndefined();
    expect(JSON.parse(editor().value)).toEqual(original);
  });

  it("stages only fields touched against the original document after an unrelated update", () => {
    const stage = vi.fn();
    const { rerender } = render(ownedDocument(doc, stage));
    type(JSON.stringify({ ...JSON.parse(editor().value), name: "Grace" }));
    rerender(ownedDocument({ ...doc, age: { t: "int", v: 37 } }, stage));
    expect(editor().value).toContain('"Grace"');
    act(() => expect(stageInspectorDrafts()).toBe(true));
    expect(stage).toHaveBeenCalledExactlyOnceWith({ name: text("Grace") });
    expect(JSON.parse(editor().value)).toMatchObject({ name: "Grace", age: 37 });
  });

  it("keeps the draft when an updated source value conflicts with a touched field", () => {
    const stage = vi.fn();
    const { rerender } = render(ownedDocument(doc, stage));
    type(JSON.stringify({ ...JSON.parse(editor().value), name: "Grace" }));
    rerender(ownedDocument({ ...doc, name: text("Lin") }, stage));
    expect(editor().value).toContain('"Grace"');
    expect(screen.getByRole("alert")).toHaveTextContent(/name.*changed/i);
    act(() => expect(stageInspectorDrafts()).toBe(false));
    expect(stage).not.toHaveBeenCalled();
    fireEvent.keyDown(editor(), { key: "Escape", code: "Escape" });
    expect(JSON.parse(editor().value)).toMatchObject({ name: "Lin" });
  });

  it("keeps the Stage shortcut in the document editor with the global keymap active", () => {
    const openQuery = vi.fn();
    const stage = vi.fn();
    const off = actions.register("query.open-editor", openQuery);
    const shortcut = { key: "Enter", code: "Enter", ctrlKey: !isMac, metaKey: isMac };
    try {
      render(
        <KeyboardProvider>
          <JsonDocumentEditor document={doc} onSave={stage} saveLabel="Stage" />
          <button type="button">Outside editor</button>
        </KeyboardProvider>,
      );
      const original = JSON.parse(editor().value);
      type('{"name": ');
      fireEvent.keyDown(editor(), shortcut);
      expect(openQuery).not.toHaveBeenCalled();
      expect(stage).not.toHaveBeenCalled();

      type(JSON.stringify({ ...original, name: "Lin" }));
      fireEvent.keyDown(editor(), shortcut);
      fireEvent.keyDown(editor(), { ...shortcut, repeat: true });
      expect(stage).toHaveBeenCalledExactlyOnceWith({ name: text("Lin") });
      expect(openQuery).not.toHaveBeenCalled();

      fireEvent.keyDown(screen.getByRole("button", { name: "Outside editor" }), shortcut);
      expect(openQuery).toHaveBeenCalledOnce();
    } finally {
      off();
    }
  });

  it("stages a valid draft before keyboard Commit and keeps invalid drafts out of Commit", async () => {
    const stage = vi.fn();
    const commit = vi.fn();
    const off = actions.register("grid.commit", commit);
    const shortcut = { key: "s", code: "KeyS", ctrlKey: !isMac, metaKey: isMac };
    try {
      render(ownedDocument(doc, stage));
      const original = JSON.parse(editor().value);
      type('{"name": ');
      fireEvent.keyDown(editor(), shortcut);
      expect(stage).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(editor()).toHaveValue('{"name": ');

      type(JSON.stringify({ ...original, name: "Lin" }));
      fireEvent.keyDown(editor(), shortcut);
      fireEvent.keyDown(editor(), { ...shortcut, repeat: true });
      expect(stage).toHaveBeenCalledExactlyOnceWith({ name: text("Lin") });
      await waitFor(() => expect(commit).toHaveBeenCalledOnce());
      expect(stage.mock.invocationCallOrder[0]).toBeLessThan(commit.mock.invocationCallOrder[0]!);
    } finally {
      off();
    }
  });

  it("shows the document without its missing fields and saves only what changed", () => {
    const onSave = vi.fn();
    render(<JsonDocumentEditor document={doc} formats={[EXTENDED_JSON]} onSave={onSave} />);
    expect(editor().value).toContain('"$oid": "65f1a2b3c4d5e6f708192a3b"');
    expect(editor().value).not.toContain("city");
    const save = screen.getByRole("button", { name: /Save/ });
    expect(save).toBeDisabled();
    expect(screen.getByText("No changes")).toBeInTheDocument();

    type('{"_id": {"$oid": "65f1a2b3c4d5e6f708192a3b"}, "name": null, "age": 37, "city": "Oslo"}');
    expect(screen.getByText("3 changed fields")).toBeInTheDocument();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith({
      name: { t: "null" },
      age: { t: "int", v: 37 },
      city: text("Oslo"),
    });
  });

  it("refuses an invalid text, a changed read-only field and a removed field", () => {
    render(
      <JsonDocumentEditor
        document={doc}
        formats={[EXTENDED_JSON]}
        readOnlyFields={["_id"]}
        onSave={() => {}}
      />,
    );
    const save = screen.getByRole("button", { name: /Save/ });
    type('{"name": ');
    expect(screen.getByRole("alert")).toHaveTextContent(/Unexpected end/);
    expect(save).toBeDisabled();
    type('{"_id": {"$oid": "65f1a2b3c4d5e6f708192a3c"}, "name": "Ada", "age": 36}');
    expect(screen.getByRole("alert")).toHaveTextContent('"_id" cannot be changed');
    type('{"_id": {"$oid": "65f1a2b3c4d5e6f708192a3b"}, "name": "Ada"}');
    expect(screen.getByRole("alert")).toHaveTextContent('Removing a field ("age")');
    expect(save).toBeDisabled();
  });

  it("unsets a removed field where the lane can", () => {
    const onSave = vi.fn();
    render(
      <JsonDocumentEditor
        document={doc}
        formats={[EXTENDED_JSON]}
        canRemoveFields
        onSave={onSave}
      />,
    );
    type('{"_id": {"$oid": "65f1a2b3c4d5e6f708192a3b"}, "name": "Ada"}');
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ age: MISSING });
  });

  it("toggles between DynamoDB JSON and plain JSON, keeping the edit", () => {
    const onSave = vi.fn();
    const item: DocumentFields = {
      pk: text("user#1"),
      profile: { t: "json", v: '{"city":{"S":"Oslo"}}' },
      n: { t: "decimal", v: "1.50" },
    };
    render(
      <JsonDocumentEditor
        document={item}
        formats={[DYNAMODB_JSON, DYNAMODB_PLAIN_JSON]}
        onSave={onSave}
      />,
    );
    expect(JSON.parse(editor().value)).toEqual({
      pk: { S: "user#1" },
      profile: { M: { city: { S: "Oslo" } } },
      n: { N: "1.50" },
    });
    type('{"pk": {"S": "user#2"}, "profile": {"M": {"city": {"S": "Oslo"}}}, "n": {"N": "1.50"}}');
    fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
    expect(JSON.parse(editor().value)).toEqual({ pk: "user#2", profile: { city: "Oslo" }, n: 1.5 });
    expect(editor().value).toContain('"n": 1.50');
    fireEvent.click(screen.getByRole("radio", { name: "DynamoDB JSON" }));
    expect(JSON.parse(editor().value).pk).toEqual({ S: "user#2" });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({
      pk: { t: "other", v: { ty: "dynamodbAttribute", text: '{"S":"user#2"}' } },
    });
  });

  it("keeps a typed attribute change when saving from the plain JSON view", () => {
    const onSave = vi.fn();
    const item: DocumentFields = { n: { t: "int", v: 42 }, detail: text("before") };
    render(
      <JsonDocumentEditor
        document={item}
        formats={[DYNAMODB_JSON, DYNAMODB_PLAIN_JSON]}
        onSave={onSave}
      />,
    );
    type('{"n":{"S":"42"},"detail":{"S":"before"}}');
    fireEvent.click(screen.getByRole("radio", { name: "JSON" }));
    expect(JSON.parse(editor().value)).toEqual({ n: "42", detail: "before" });
    type('{"n":"42","detail":"after"}');
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({
      n: { t: "other", v: { ty: "dynamodbAttribute", text: '{"S":"42"}' } },
      detail: text("after"),
    });
  });

  it("shows a read-only document without its buttons, with the lane's slots", () => {
    render(
      <JsonDocumentEditor
        document={doc}
        formats={[EXTENDED_JSON]}
        toolbar={<button type="button">Copy as shell</button>}
        footer={<p>Loaded from the replica</p>}
      />,
    );
    expect(editor()).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: /Save/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy as shell" })).toBeInTheDocument();
    expect(screen.getByText("Loaded from the replica")).toBeInTheDocument();
  });
});
